# Execution targets

Every engine turn runs through one **execution target**. The engine contract is
unchanged — it receives a binary, a working directory, an MCP config path, and
attachments — but the target decides where that process runs and what it sees.

| Target | Process | Filesystem | Network |
| --- | --- | --- | --- |
| `local` | host | host | shared |
| `bubblewrap` | host, namespaced | tmpfs root + whitelist | shared, denied, or proxied allowlist |
| `docker` | container | workspace + engine state mounts | host, bridge, or none |
| `ssh` | remote host | staged workspace + synced engine state | remote, or reverse-tunnelled proxy |

`local` is the default. A target fails closed: a missing tool, image, remote host,
or required path settles the turn as an error instead of silently running
unsandboxed.

## Configuration

```yaml
execution:
  target: bubblewrap

  workspace:
    # Absolute. Defaults to JINN_HOME.
    root: /srv/jinn-workspaces/acme
    # in-place (default) or copy. copy requires docker/ssh and a root outside
    # JINN_HOME; staging the live instance home would copy SQLite/WAL and secrets.
    staging: copy

  network:
    # shared | deny | allowlist
    mode: allowlist
    allow:
      - api.anthropic.com
      - "*.openai.com"
```

### bubblewrap

```yaml
execution:
  target: bubblewrap
  bubblewrap:
    # Optional; resolved from PATH by default.
    bwrapPath: /usr/bin/bwrap
    writablePaths: [/srv/shared-cache]
    readOnlyPaths: [/srv/reference-data]
```

The engine gets a tmpfs root with only the loader, toolchain, CA store,
resolver/identity files, its workspace, and engine state directories bound in.
`$HOME` is not mounted wholesale: `.ssh`, `.aws`, `.gnupg`, cloud configs, and
the rest of the host stay absent. Linux only.

### docker

```yaml
execution:
  target: docker
  docker:
    image: ghcr.io/acme/jinn-runtime:2026-12
    engineBins:
      claude: /usr/local/bin/claude
      codex: /usr/local/bin/codex
    # Required when the built-in Jinn MCP server is attached. The image must
    # contain Node and the Jinn MCP entry at these target paths.
    jinnMcp:
      node: /usr/local/bin/node
      entry: /opt/jinn/dist/src/mcp/server-entry.js
    network: host
    extraArgs: ["--cpus", "4", "--memory", "8g"]
```

The image must contain the engine binaries **and** the Jinn MCP server entry
because the engine launches MCP from inside the container. The workspace is mounted at the same absolute path as on the host, so
argv paths, MCP config paths, and transcript locations keep their names. With
`staging: copy`, a per-session copy is mounted at that path and synced back after
each turn; the host workspace is untouched until the sync.

`network: host` is the default on Linux because the loopback gateway and the
allowlist proxy live on the host. On macOS, Docker Desktop cannot reach host
loopback; the wrapper uses the default bridge, adds `host.docker.internal`, and
rewrites loopback gateway/proxy/MCP URLs. `none` is an offline container; MCP and
model calls will fail.

### ssh

```yaml
execution:
  target: ssh
  workspace:
    root: /srv/projects/acme
    staging: copy
  ssh:
    host: build.example.com
    user: jinn
    identityFile: /home/jinn/.ssh/id_ed25519
    workspaceRoot: /home/jinn/workspaces/acme
    homeRoot: /home/jinn
    engineBins:
      claude: /usr/local/bin/claude
    # The remote host must have a Jinn install; its MCP server is what gives
    # the agent the company tools.
    jinnMcp:
      node: /usr/local/bin/node
      entry: /opt/jinn/dist/src/mcp/server-entry.js
```

The host runner syncs the workspace and engine state to the remote host, writes
a private env/script pair (0600/0700) there, runs the engine, then pulls the
workspace and state back. The gateway and allowlist-proxy ports are reverse
tunnelled, so remote MCP and model clients reach the host through loopback.

**Constraint:** SSH is for headless work. Interactive warm processes keep running
remotely; the host workspace converges at turn boundaries. Transcript paths are
synced back, but an engine that derives a local project slug from the *local*
cwd may not find a transcript produced under a different remote cwd. Keep
`workspaceRoot` path-compatible with the host workspace when resume/transcript
continuity matters.

The remote host receives only the provider environment allowlist, its engine
state directories, the session MCP config, and `gateway.json` (the gateway
bearer). It does not receive the rest of the gateway process environment.

## Workspace boundary

`execution.workspace.root` is the engine's `cwd`. It defaults to `JINN_HOME`, so
existing company docs and skills remain reachable, but that also makes the
instance home writable. A production deployment should set it to a project
directory outside `JINN_HOME`.

`staging: copy` is rejected when the root is `JINN_HOME`, an ancestor of it, or
inside it. Copying a live SQLite database and WAL while the gateway writes is a
data-loss bug, not a sandbox.

## Network

- `shared` — no isolation; the engine uses host networking.
- `deny` — bubblewrap adds `--unshare-net`; the container uses `--network none`.
  This is the enforceable offline boundary.
- `allowlist` — the target sets `HTTP_PROXY`/`HTTPS_PROXY` to a gateway-side
  proxy that permits only the listed hosts. **It is cooperative:** a process that
  ignores proxy environment variables can open a direct socket. Bubblewrap keeps
  host networking for the loopback gateway, so this is not a kernel firewall.
  Use `deny` when the agent must not reach the network at all.

## Failure behavior

- Non-Linux bubblewrap, missing `bwrap`, missing Docker, missing SSH/rsync, or a
  bad image/host fails the turn with the target's error. `docker` and `ssh`
  require a POSIX host (Linux, macOS, or WSL2): the engine contract has one
  executable path, and their wrappers are POSIX shell programs. Native Windows
  fails closed instead of handing the engine a `.sh` it cannot start.
- A staged sync failure is logged after the turn; the engine's answer is not
  discarded.
- Local and bubblewrap reject `staging: copy`; SSH requires it; Docker accepts
  both.

## Tests

`packages/jinn/src/shared/execution/__tests__/` covers the wrapper argv, real
bubblewrap isolation (workspace and engine state visible, `.ssh` absent),
allowlist forwarding/refusal, staged sync-back and deletion, Docker mounting, and
SSH path/environment mapping. The suite skips the real bubblewrap case when the
host cannot use it.
