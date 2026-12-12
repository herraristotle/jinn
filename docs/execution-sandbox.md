# Execution sandbox

Jinn can run each engine turn inside a local filesystem sandbox. The engine still
talks to the same gateway, MCP servers, model APIs, and transcript directories;
it just stops seeing the rest of the host as writable data.

This is a **local process sandbox**, not a virtual machine. It uses
[bubblewrap](https://github.com/containers/bubblewrap) and is Linux-only.

## Enable it

```yaml
sandbox:
  mode: bubblewrap
  # Optional. Engine state (.claude, .codex, .omp, .grok, .gemini, .pi,
  # .hermes, OpenCode data, npm/bun caches) is always writable when present.
  writablePaths:
    - /srv/shared-cache
  # Optional. Read-only references the agent may consult.
  readOnlyPaths:
    - /srv/reference-data
  # Default true. The engines need the network for model APIs and the
  # loopback gateway; false also removes the gateway's own loopback.
  network: true
```

Restart the gateway after changing the block. `mode` defaults to `off`.

## What the sandbox guarantees

For every engine turn Jinn writes a wrapper under
`JINN_HOME/tmp/sandbox-bin/<engine>.sh` and passes it to the engine as its
`bin`. The wrapper starts the real engine through `bwrap` with this view:

| Path | Access |
| --- | --- |
| `/` | tmpfs — empty except the paths below |
| `/usr`, loader paths, CA store, resolver files, identity files | read-only |
| `JINN_HOME` (workspace, DB, sessions, MCP config) | read-write |
| Engine state directories under `$HOME` | read-write |
| The engine binary, Node, and the Jinn package root | read-only |
| Rest of `$HOME`, including `.ssh`, `.aws`, `.gnupg` | absent |
| `/tmp` | private tmpfs |
| Other users' homes, `/root`, `/mnt`, `/media`, `/srv` | absent |
| PID, IPC, and UTS namespaces | private |
| Network | shared by default |

The workspace is **in place**, not staged: the agent edits `JINN_HOME`
directly, so there is no sync-back step or conflict window. That also means
`JINN_HOME/config.yaml`, connector credentials, and the company database are
inside the writable boundary. Move secrets out of `JINN_HOME` if they must not
be reachable by an agent.

## What it does not guarantee

- It is not a kernel boundary. A kernel or `bwrap` escape is out of scope.
- The root is a tmpfs whitelist, not a VM disk. System tools see only the
  mounted loader, CA, resolver, and identity files.
- It does not sandbox the gateway, the MCP server, plugins, or the adapter.
- It does not inspect network traffic or restrict destinations. A turn with
  `network: true` can reach anything the host can, including the loopback
  gateway.
- It does not protect credentials the engine legitimately owns: `.claude`,
  `.codex`, `.omp`, and similar state directories are mounted read-write so
  login and resume work.
- It is not available on macOS or Windows. Configuring `bubblewrap` there
  fails the turn instead of silently running unsandboxed.

## Failure behavior

The sandbox fails closed. A missing `bwrap`, a non-Linux host, or an unknown
engine binary produces an engine error for that turn; Jinn never falls back to
an unsandboxed process.

## Tests

`packages/jinn/src/shared/__tests__/execution-sandbox.test.ts` checks the
generated argument list and, when bubblewrap is usable, runs a real wrapper to
prove that the workspace and engine state are visible while `.ssh` is not.
