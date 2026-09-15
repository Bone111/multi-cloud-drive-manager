import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";

/**
 * A dropped path expanded into the single files that must be uploaded.
 * `relativeDir` is the folder the file should land in, relative to the drop
 * root ("" means the currently opened cloud folder). It lets the caller rebuild
 * the local folder structure on the remote drive.
 */
export type LocalUploadEntry = {
  /**
   * Stable identity of the file inside one expansion: its path relative to the
   * drop root. The renderer stores it as the plan-file id, so the progress the
   * main process reports can be matched back to a row in the task centre.
   */
  id: string;
  filePath: string;
  name: string;
  relativeDir: string;
  size: number;
};

// A drop can point at a whole directory tree, so the walk is bounded to keep a
// mis-drop of C:\ from queueing the entire disk.
export const droppedUploadFileLimit = 2000;
export const droppedUploadDepthLimit = 24;

/**
 * The remote folders an upload has to create, shallowest first.
 *
 * It is **not** just the set of `relativeDir`s: that would miss the folders
 * that hold no file of their own, only sub-folders
 * (`flutter_assets/packages` → `fluent_ui` → `assets`, `fonts`). Those never
 * got created, and looking up their child's parent then blew up with
 * 「缺少目录…的定位信息」, failing the whole task with 0/N. Every ancestor is
 * therefore included, and the shallow-first order guarantees a parent is
 * created before its child.
 */
export function uploadDirectoryPlan(entries: Array<{ relativeDir?: string }>): string[] {
  const needed = new Set<string>();
  for (const entry of entries) {
    const segments = (entry.relativeDir || "").split("/").filter(Boolean);
    for (let index = 1; index <= segments.length; index += 1) needed.add(segments.slice(0, index).join("/"));
  }
  return Array.from(needed).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b, "zh-CN"));
}

export async function expandLocalUploadPaths(
  paths: string[],
  limits: { files: number; depth: number } = { files: droppedUploadFileLimit, depth: droppedUploadDepthLimit },
): Promise<{ entries: LocalUploadEntry[]; truncated: boolean }> {
  const entries: LocalUploadEntry[] = [];
  const seen = new Set<string>();
  let truncated = false;

  const walk = async (absolute: string, entryPath: string, depth: number): Promise<void> => {
    if (truncated) return;
    if (entries.length >= limits.files || depth > limits.depth) { truncated = true; return; }
    let info;
    try { info = await stat(absolute); } catch { return; }
    if (info.isFile()) {
      // `entryPath` is the file's own relative path; the remote folder is its
      // parent, so the last segment is dropped again.
      const separator = entryPath.lastIndexOf("/");
      // Dropping the same folder twice (or two roots sharing a folder name)
      // would otherwise queue the same remote path twice.
      if (seen.has(entryPath)) return;
      seen.add(entryPath);
      entries.push({
        id: entryPath,
        filePath: absolute,
        name: entryPath.slice(separator + 1),
        relativeDir: separator < 0 ? "" : entryPath.slice(0, separator),
        size: info.size,
      });
      return;
    }
    if (!info.isDirectory()) return;
    let names: string[];
    try { names = await readdir(absolute); } catch { return; }
    for (const name of names.sort((a, b) => a.localeCompare(b, "zh-CN"))) {
      await walk(join(absolute, name), `${entryPath}/${name}`, depth + 1);
      if (truncated) return;
      // Directory scans run inside the Electron main process; yield so that IPC
      // for the file list keeps flowing while a big tree is walked.
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  for (const target of paths) {
    let info;
    try { info = await stat(target); } catch { continue; }
    // A dropped folder becomes the first segment of the remote path, so the
    // structure on the drive mirrors what the user dropped.
    if (info.isFile() || info.isDirectory()) await walk(target, basename(target), 0);
  }
  return { entries, truncated };
}
