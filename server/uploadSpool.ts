/**
 * Upload spool — the Web upload re-route (arch §4.2, REQ-P0-6).
 *
 * In the desktop app, local files are chosen by path and the protocol layer
 * (`localUploadPaths`) reads them straight off disk. In the Web app the bytes
 * only ever exist in the user's browser, so we first stream them from the
 * browser into `/data/spool/<taskId>/<relativeDir>/<name>`, then present those
 * on-disk paths back to the protocol layer as ordinary `LocalUploadEntry`s.
 * The protocol layer is untouched.
 *
 * Design:
 *   - `createTicket(...)` reserves a task id + spool root and returns the
 *     `uploadURL` the browser will POST chunks to.
 *   - `writeChunk(taskId, fileRef, chunk)` appends bytes (multipart `stream`
 *     from @fastify/multipart is written here) and updates progress counters.
 *   - `finishTicket(taskId)` maps the spool paths into `LocalUploadEntry[]`
 *     and returns them; `cleanup(taskId)` removes the spool after commit.
 */

import { createWriteStream } from "node:fs";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { dataLayout } from "./config.js";
import type { LocalUploadEntry } from "../electron/localUploadPaths.js";
import type { RemoteItem } from "../electron/types.js";

export interface SpoolFileDescriptor {
  /** Relative dir from the drop root; "" = root. */
  relativeDir: string;
  /** Original file name. */
  name: string;
  /** Declared size in bytes. */
  size: number;
}

export interface UploadTicket {
  taskId: string;
  providerId: string;
  accountId: string;
  parentId: string;
  parentPath: string;
  root: string;
  files: Map<string, { stream: NodeJS.WritableStream; written: number; meta: SpoolFileDescriptor }>;
}

const tickets = new Map<string, UploadTicket>();

function spoolRoot(dataDir: string, taskId: string): string {
  return resolve(dataLayout(dataDir).spoolDir, taskId);
}

/** Guard against path traversal from a browser-supplied relativeDir. */
function safeRelativeDir(relativeDir: string): string {
  const cleaned = normalize(relativeDir || "").replace(/^([./\\]+)+/, "");
  const rel = cleaned && cleaned !== "." ? cleaned : "";
  if (rel.split(sep).includes("..")) throw new Error("非法相对路径");
  return rel;
}

export function createUploadTicket(
  dataDir: string,
  input: { taskId: string; providerId: string; accountId: string; parentId: string; parentPath: string; files: Array<SpoolFileDescriptor & { id: string }> },
): UploadTicket {
  const taskId = input.taskId;
  const root = spoolRoot(dataDir, taskId);
  mkdirSync(root, { recursive: true });
  const ticket: UploadTicket = {
    taskId,
    providerId: input.providerId,
    accountId: input.accountId,
    parentId: input.parentId,
    parentPath: input.parentPath,
    root,
    files: new Map(),
  };
  for (const file of input.files) {
    const relDir = safeRelativeDir(file.relativeDir);
    const fileId = file.id || (relDir ? `${relDir}/${file.name}` : file.name);
    const absDir = resolve(root, relDir);
    mkdirSync(absDir, { recursive: true });
    const stream = createWriteStream(join(absDir, file.name));
    ticket.files.set(fileId, { stream, written: 0, meta: { relativeDir: relDir, name: file.name, size: file.size } });
  }
  tickets.set(taskId, ticket);
  return ticket;
}

/** Open (or continue) the writable stream for a file within a ticket. */
export function getTicketStream(dataDir: string, taskId: string, fileId: string): { stream: NodeJS.WritableStream; ticket: UploadTicket } | null {
  const ticket = tickets.get(taskId);
  if (!ticket) return null;
  const entry = ticket.files.get(fileId);
  if (!entry) return null;
  return { stream: entry.stream, ticket };
}

export async function commitTicketChunk(taskId: string, fileId: string, buffer: Buffer): Promise<number> {
  const ticket = tickets.get(taskId);
  if (!ticket) throw new Error(`上传任务 ${taskId} 不存在`);
  const entry = ticket.files.get(fileId);
  if (!entry) throw new Error(`上传文件 ${fileId} 不存在`);
  entry.stream.write(buffer);
  entry.written += buffer.length;
  return entry.written;
}

/** Map a finished ticket's spool files into protocol-layer LocalUploadEntry[]. */
export async function finishUploadTicket(dataDir: string, taskId: string): Promise<LocalUploadEntry[]> {
  void dataDir;
  const ticket = tickets.get(taskId);
  if (!ticket) throw new Error(`上传任务 ${taskId} 不存在`);
  const entries: LocalUploadEntry[] = [];
  for (const [fileId, entry] of ticket.files) {
    await endStream(entry.stream);
    const absPath = resolve(ticket.root, entry.meta.relativeDir, entry.meta.name);
    entries.push({
      id: fileId,
      filePath: absPath,
      name: entry.meta.name,
      relativeDir: entry.meta.relativeDir,
      size: fileExistsSize(absPath, entry.meta.size),
    });
  }
  return entries;
}

function fileExistsSize(absPath: string, fallback: number): number {
  try {
    return statSync(absPath).size;
  } catch {
    return fallback;
  }
}

function endStream(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    stream.end(() => resolvePromise());
    stream.on("error", reject);
  });
}

/** Remove a ticket's spool directory and forget it. */
export function cleanupUploadTicket(taskId: string): void {
  const ticket = tickets.get(taskId);
  if (!ticket) return;
  tickets.delete(taskId);
  try {
    rmSync(ticket.root, { recursive: true, force: true });
  } catch { /* best-effort cleanup */ }
}

// 上传一旦没走到 `/api/upload/paths`（关标签页、强刷、任务失败），spool 里的整份
// 数据就再也没人回收了 —— 实测一次 81 个文件（含几个 MB 的 exe）失败后在
// /data/spool 里留下 69M，且重启也不会清。小容量机器的磁盘经不起这么漏，所以启动时扫一次。
export const spoolSweepAgeMs = 6 * 60 * 60 * 1000;

/**
 * Remove spool directories whose *root* has not been touched for `maxAgeMs`.
 * The root's mtime is when the upload's first-level entries were created, i.e.
 * roughly when the upload started, so an in-flight upload is never swept.
 * Returns how many directories were reclaimed.
 */
export function sweepStaleSpool(dataDir: string, maxAgeMs: number = spoolSweepAgeMs): number {
  const base = dataLayout(dataDir).spoolDir;
  let entries: string[];
  try { entries = readdirSync(base); } catch { return 0; }
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const name of entries) {
    const dir = resolve(base, name);
    try {
      const info = statSync(dir);
      if (!info.isDirectory() || info.mtimeMs > cutoff) continue;
      rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch { /* best-effort: 一个删不掉不该拖垮整次清扫 */ }
  }
  return removed;
}

/** Absolute on-disk path of one spooled file (used to build RemoteItem locally). */
export function spoolFilePath(taskId: string, fileId: string): string | null {
  const ticket = tickets.get(taskId);
  if (!ticket) return null;
  const entry = ticket.files.get(fileId);
  if (!entry) return null;
  return resolve(ticket.root, entry.meta.relativeDir, entry.meta.name);
}