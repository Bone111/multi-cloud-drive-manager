import type { TaskStatus } from "../electron/types";

export const retryableErrors = new Set(["network", "timeout", "rate_limit", "server"]);

export function nextStatus(current: TaskStatus, event: "start" | "pause" | "resume" | "success" | "failure" | "cancel"): TaskStatus {
  if (event === "cancel") return "canceled";
  if (event === "pause" && (current === "running" || current === "retrying")) return "paused";
  if (event === "resume" && current === "paused") return "running";
  if (event === "start" && current === "queued") return "running";
  if (event === "success" && (current === "running" || current === "retrying")) return "succeeded";
  if (event === "failure" && (current === "running" || current === "retrying")) return "failed";
  return current;
}

export function aggregateTargetStatuses(statuses: TaskStatus[]): TaskStatus {
  if (!statuses.length || statuses.every((status) => status === "queued")) return "queued";
  if (statuses.every((status) => status === "succeeded")) return "succeeded";
  if (statuses.every((status) => status === "canceled")) return "canceled";
  if (statuses.some((status) => status === "running" || status === "retrying" || status === "paused")) return "running";
  if (statuses.some((status) => status === "succeeded")) return "partial_failed";
  return "failed";
}

export function formatShareLine(url: string, password?: string): string {
  return `${url}丨提取码：${password || "云盘未返回"}`;
}
