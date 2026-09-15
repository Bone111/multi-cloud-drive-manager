import type { UploadProgress } from "./browser.js";

/**
 * Progress maths for a multi-file upload, kept free of Electron and the network
 * so the numbers the user sees can be unit tested.
 *
 * The model follows what mature CLI clients (aliyunpan, rclone) do: the task is
 * a byte-weighted list of files, and each file contributes its own fraction.
 * Byte weighting matters because a drop of one 2 GB video plus ten 1 KB
 * metadata files is 99.99% one file — counting files would make the bar crawl
 * to 9% and then jump.
 *
 * A single file moves through three phases, and each phase owns a slice of that
 * file's own bar:
 *
 *   preparing  2%       (create the upload task on the drive)
 *   hashing    2 - 10%  (sha1/md5 of the local bytes; no upload traffic yet)
 *   uploading  10 - 95% (the actual bytes)
 *   committing 97%      (finish/merge request; the drive is still working)
 *
 * The bands are contiguous: each phase starts where the previous one ended, so
 * the bar can never move backwards when a provider switches phase.
 *
 * Without the bands the bar lies badly: every provider reports the *whole* file
 * as `uploadedBytes` while it hashes locally, so a naive percentage saturates at
 * 100% before a single byte has been uploaded — which reads as "stuck at 100%".
 */

/** Progress inside a single file, 0..1, with each phase owning its own band. */
export const uploadPhaseFraction = (progress: Pick<UploadProgress, "phase" | "uploadedBytes" | "totalBytes">): number => {
  const inner = progress.totalBytes > 0 ? Math.min(1, Math.max(0, progress.uploadedBytes / progress.totalBytes)) : 0;
  // The batches are contiguous on purpose: each phase starts where the previous
  // one ended, so no phase can make the bar move backwards.
  if (progress.phase === "hashing") return 0.02 + inner * 0.08;
  if (progress.phase === "uploading") return 0.1 + inner * 0.85;
  if (progress.phase === "committing") return 0.97;
  if (progress.phase === "preparing") return 0.02;
  return 0;
};

/** Whole-file percentage (0..100) for the row of the file being uploaded. */
export const uploadFilePercent = (progress: Pick<UploadProgress, "phase" | "uploadedBytes" | "totalBytes">): number =>
  Math.max(0, Math.min(100, Math.round(uploadPhaseFraction(progress) * 100)));
