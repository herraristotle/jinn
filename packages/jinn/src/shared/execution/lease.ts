/**
 * Lease construction shared by every execution target. Sync-back is memoized
 * per lease: concurrent callers await one in-flight sync instead of staging the
 * workspace twice, and the memo clears when it settles so the next turn syncs
 * again.
 */
import { syncWorkspaceBack, type WorkspaceStage } from "./workspace-stage.js";
import type { ExecutionLease } from "./types.js";
import type { ResolvedMcpConfig } from "../types.js";

export function lease(input: {
  bin?: string;
  cwd: string;
  mcpConfigPath?: string;
  resolvedMcp?: ResolvedMcpConfig;
  attachments?: string[];
  stage?: WorkspaceStage;
  mapText?: (value: string) => string;
  sync?: () => Promise<void>;
}): ExecutionLease {
  let syncing: Promise<void> | undefined;
  return {
    ...(input.bin ? { bin: input.bin } : {}),
    cwd: input.cwd,
    ...(input.mcpConfigPath ? { mcpConfigPath: input.mcpConfigPath } : {}),
    ...(input.resolvedMcp ? { resolvedMcp: input.resolvedMcp } : {}),
    ...(input.attachments ? { attachments: input.attachments } : {}),
    ...(input.mapText ? { mapText: input.mapText } : {}),
    syncBack: async () => {
      syncing ??= (async () => {
        await input.sync?.();
        if (input.stage) syncWorkspaceBack(input.stage);
      })().finally(() => {
        syncing = undefined;
      });
      await syncing;
    },
    cleanup: async () => {},
  };
}
