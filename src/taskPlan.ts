import type { ProviderId, TaskPlanFile } from "../electron/types";

/**
 * Pure helpers for the persisted transfer plan.
 *
 * A transfer plan lists every source file once, together with one entry per
 * destination and its resolved folder id. `status` on each destination is the
 * resume primitive: a restart replays the plan and only touches destinations
 * that are not `succeeded`, so finished files are never downloaded again.
 *
 * Kept free of React and Electron so the resume rules can be unit tested.
 */

/** Identity of one destination of one file. */
export const planTargetKey = (target: { accountId: string; parentId: string }): string => `${target.accountId}|${target.parentId}`;

/** A file is complete only when every one of its destinations succeeded. */
export const planFileDone = (file: TaskPlanFile): boolean => file.targets.length > 0 && file.targets.every((target) => target.status === "succeeded");

/** A file still needs work when at least one destination is not `succeeded`. */
export const planFilePending = (file: TaskPlanFile): boolean => file.targets.some((target) => target.status !== "succeeded");

export const planProgress = (plan: TaskPlanFile[]): { total: number; done: number; percent: number } => {
  const total = plan.length;
  const done = plan.filter(planFileDone).length;
  return { total, done, percent: total ? Math.round((done / total) * 100) : 100 };
};

export type PlanFileState = "succeeded" | "partial_failed" | "failed" | "pending";

export const planFileState = (file: TaskPlanFile): PlanFileState => {
  const succeeded = file.targets.filter((target) => target.status === "succeeded").length;
  const failed = file.targets.filter((target) => target.status === "failed").length;
  if (file.targets.length && succeeded === file.targets.length) return "succeeded";
  if (succeeded && failed) return "partial_failed";
  if (!succeeded && failed) return "failed";
  return "pending";
};

/** The subset of a local-drop entry the plan needs. Keeps this module free of Node and Electron. */
export type LocalPlanEntry = { id: string; name: string; filePath: string; relativeDir: string; size: number };

/**
 * Turns an expanded local drop into a persisted plan.
 *
 * A local upload has exactly one destination per file, so the target status is
 * the resume primitive exactly as it is for a transfer: a restart re-uploads
 * only the files whose destination is still `pending`/`failed`.
 *
 * The plan is built and written to disk *before* the first byte is read, so an
 * interrupted drop of a whole folder can be continued instead of restarted.
 */
export const buildLocalUploadPlan = (entries: LocalPlanEntry[], target: { accountId: string; providerId: ProviderId; parentId: string; parentPath: string }): TaskPlanFile[] =>
  entries.map((entry) => ({
    id: entry.id,
    // The file comes from this machine, not from a cloud account, so the source
    // account is empty. Nothing in the upload path reads it.
    sourceAccountId: "",
    sourceProviderId: target.providerId,
    // Nested files show their remote path, otherwise two files called the same
    // thing in different folders are indistinguishable in the task centre.
    name: entry.relativeDir ? `${entry.relativeDir}/${entry.name}` : entry.name,
    size: entry.size,
    localPath: entry.filePath,
    relativeDir: entry.relativeDir,
    sourceFile: { id: entry.id, accountId: target.accountId, parentId: null, name: entry.name, type: "file", size: entry.size },
    targets: [{ accountId: target.accountId, providerId: target.providerId, parentId: target.parentId, parentPath: target.parentPath, status: "pending" }],
  }));

/** Rebuilds upload entries from a persisted plan, so a resume needs no re-scan of the disk. */
export const planPendingEntries = (plan: TaskPlanFile[]): LocalPlanEntry[] =>
  plan.filter(planFilePending).map((file) => ({ id: file.id, name: file.name.split("/").pop() || file.name, filePath: file.localPath || "", relativeDir: file.relativeDir || "", size: file.size || 0 }));

/**
 * Whole-task percentage of a local upload, derived from the current file's own
 * percentage and its position in the plan.
 *
 * Weighted by bytes rather than by file count: a drop of one 2 GB video plus ten
 * 1 KB files must not sit at 50% because five of the small ones finished.
 */
export const planUploadProgress = (plan: TaskPlanFile[], planFileId: string, filePercent: number): number | undefined => {
  const index = plan.findIndex((file) => file.id === planFileId);
  if (index < 0) return undefined;
  const weight = (file: TaskPlanFile) => Math.max(file.size || 0, 1);
  const total = plan.reduce((sum, file) => sum + weight(file), 0);
  const before = plan.slice(0, index).reduce((sum, file) => sum + weight(file), 0);
  const done = before + weight(plan[index]) * (Math.max(0, Math.min(100, filePercent)) / 100);
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
};
