import * as pty from "node-pty";
import { killProcessTree } from "../shared/windows-spawn.js";
import type { PtyHandle } from "./pty-lifecycle.js";

export function createPtyHandle(proc: pty.IPty): PtyHandle {
  // node-pty tracks exit state on a private field IPty does not declare; this
  // views the same object through its runtime shape.
  const exitState = proc as unknown as { _exitCode?: number | null };
  const handle = {
    pid: proc.pid,
    get killed() { return exitState._exitCode != null; },
    kill: (signal?: string) => {
      // A shimmed spawn runs the CLI beneath cmd.exe on Windows, so killing the
      // PTY handle alone leaves the engine orphaned. taskkill /T reaps the tree;
      // off Windows the handle is the process. (#107)
      if (process.platform === "win32") {
        killProcessTree({ pid: proc.pid, kill: () => { try { proc.kill(signal); } catch { /* already gone */ } return true; } });
        return;
      }
      try { proc.kill(signal); } catch { /* already gone */ }
    },
  } as PtyHandle;
  // Engines recover the raw PTY through this private field.
  const withProc = handle as unknown as { _proc: pty.IPty };
  withProc._proc = proc;
  return handle;
}
