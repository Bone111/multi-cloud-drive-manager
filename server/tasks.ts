/**
 * Server-side task executor (arch §2.1 `server/tasks.ts`, REQ-P0-7/P0-9).
 *
 * In the desktop app the transfer/share upload loops run in the renderer, so a
 * page refresh or tab close kills them. In the Web/Docker form the renderer is
 * ephemeral, so the execution loop is pulled down into the server: tasks are
 * persisted in state.json, driven here, and their progress/status pushed over
 * WebSocket (`task:changed`, `files:upload-progress`). A container restart
 * reconciles stale tasks to `interrupted` via `SessionService.boot()`.
 *
 * `TaskInterpreter` uses the same browser.ts functions the IPC handlers did,
 * so no protocol-layer logic is duplicated.
 */

import type { ProviderId, RemoteItem } from "../electron/types.js";
import type { ProviderTransferTarget, UploadProgress } from "../electron/browser.js";
import { transferProviderFileToTargets, uploadLocalPathsToProvider, type ProviderUploadPathsInput } from "../electron/browser.js";
import { SessionService } from "./sessionService.js";
import type { HubEventName } from "./wsHub.js";
import type { Task, TaskType } from "../electron/types.js";

export type TaskSink = {
  push: (event: HubEventName, payload: unknown) => void;
};

export interface TaskPayloadBase {
  type: TaskType;
  id: string;
}

export interface TransferTaskPayload extends TaskPayloadBase {
  type: "transfer";
  sourceProviderId: ProviderId;
  sourceAccountKey: string;
  sourceFile: RemoteItem;
  targets: Array<{ targetProviderId: ProviderId; targetAccountKey: string; targetParentId: string; targetParentPath: string }>;
}

export interface UploadTaskPayload extends TaskPayloadBase {
  type: "upload";
  providerId: ProviderId;
  accountId: string;
  input: ProviderUploadPathsInput;
}

export type TaskPayload = TransferTaskPayload | UploadTaskPayload;

export class TaskInterpreter {
  private readonly service: SessionService;
  private readonly sink: TaskSink;

  constructor(service: SessionService, sink: TaskSink) {
    this.service = service;
    this.sink = sink;
  }

  private updateTask(taskId: string, patch: Partial<Task>): void {
    const state = this.service.getState();
    const index = state.tasks.findIndex((task) => task.id === taskId);
    if (index < 0) return;
    const updated: Task = { ...state.tasks[index], ...patch, updatedAt: new Date().toISOString() };
    state.tasks[index] = updated;
    this.service.setState(state);
    this.sink.push("task:changed", updated);
  }

  /** Fire and forget a transfer task; follows the plan, reports progress. */
  async runTransfer(payload: TransferTaskPayload): Promise<void> {
    const taskId = payload.id;
    this.updateTask(taskId, { status: "running", progress: 0 });
    const sourceSession = this.service.loadSession(payload.sourceAccountKey);
    if (!sourceSession) {
      this.updateTask(taskId, { status: "failed", errorCount: 1 });
      return;
    }
    const targets: ProviderTransferTarget[] = [];
    for (const target of payload.targets) {
      const session = this.service.loadSession(target.targetAccountKey);
      if (!session) {
        this.updateTask(taskId, { status: "failed", errorCount: 1 });
        return;
      }
      targets.push({ ...target, targetSessionPayload: session });
    }
    try {
      await this.service.enqueue(payload.sourceAccountKey, async () => {
        return await transferProviderFileToTargets(
          {
            sourceProviderId: payload.sourceProviderId,
            sourceSessionPayload: sourceSession,
            sourceAccountKey: payload.sourceAccountKey,
            sourceFile: payload.sourceFile,
            targets,
            taskId,
          },
          (progress) => this.reportProgress(taskId, progress.targetProviderId || payload.sourceProviderId, progress.targetAccountKey || payload.sourceAccountKey, progress),
        );
      });
      this.updateTask(taskId, { status: "succeeded", progress: 100 });
    } catch (error) {
      if (this.service.isAuthenticationError(error)) this.service.setAccountStatus(payload.sourceAccountKey, "expired");
      this.updateTask(taskId, { status: "failed", errorCount: 1 });
    }
  }

  /** Run an upload task against spool-resident entries. */
  async runUpload(payload: UploadTaskPayload): Promise<void> {
    const taskId = payload.id;
    this.updateTask(taskId, { status: "running", progress: 0 });
    try {
      const result = await this.service.enqueue(payload.accountId, async () => {
        const session = this.service.loadSession(payload.accountId);
        if (!session) throw new Error("账号会话不存在，请重新登录");
        return await uploadLocalPathsToProvider(payload.providerId, payload.input, session, payload.accountId, (progress) => {
          this.reportProgress(taskId, payload.providerId, payload.accountId, progress);
        });
      });
      const failed = (result?.failed?.length || 0) > 0;
      this.updateTask(taskId, { status: failed ? "partial_failed" : "succeeded", progress: 100 });
    } catch (error) {
      if (this.service.isAuthenticationError(error)) this.service.setAccountStatus(payload.accountId, "expired");
      this.updateTask(taskId, { status: "failed", errorCount: 1 });
    }
  }

  /** Run any task enqueued through the server API. */
  async run(payload: TaskPayload): Promise<void> {
    if (payload.type === "transfer") await this.runTransfer(payload);
    else if (payload.type === "upload") await this.runUpload(payload);
  }

  private reportProgress(
    taskId: string,
    providerId: ProviderId,
    accountId: string,
    progress: Partial<UploadProgress>,
  ): void {
    const uploadedBytes = typeof progress.uploadedBytes === "number" ? progress.uploadedBytes : 0;
    const totalBytes = typeof progress.totalBytes === "number" && progress.totalBytes > 0 ? progress.totalBytes : 1;
    const percent = typeof progress.filePercent === "number"
      ? Math.min(100, Math.round(progress.filePercent))
      : Math.min(100, Math.round((uploadedBytes / totalBytes) * 100));
    this.updateTask(taskId, { progress: percent });
    this.sink.push("files:upload-progress", { taskId, providerId, accountId, ...progress });
  }
}