import { describe, expect, it } from "vitest";
import { uploadFilePercent, uploadPhaseFraction } from "../electron/uploadProgress";

/**
 * The phase bands exist because every provider reports the *whole* file as
 * uploaded while it still hashes the local bytes. Without the bands the bar
 * read 100% before a single byte left the machine, which looks like a freeze.
 */
describe("uploadPhaseFraction", () => {
  it("keeps local hashing inside its own band", () => {
    // Quark reports uploadedBytes === totalBytes at the end of the hashing
    // phase - the regression that made the bar jump straight to 100%.
    expect(uploadPhaseFraction({ phase: "hashing", uploadedBytes: 1_956_722, totalBytes: 1_956_722 })).toBeCloseTo(0.1, 5);
    expect(uploadFilePercent({ phase: "hashing", uploadedBytes: 1_956_722, totalBytes: 1_956_722 })).toBe(10);
  });

  it("never reaches 100% before the commit", () => {
    const uploaded = uploadFilePercent({ phase: "uploading", uploadedBytes: 1000, totalBytes: 1000 });
    expect(uploaded).toBe(95);
    expect(uploadFilePercent({ phase: "committing", uploadedBytes: 1000, totalBytes: 1000 })).toBe(97);
  });

  it("starts near zero while the upload task is being created", () => {
    expect(uploadFilePercent({ phase: "preparing", uploadedBytes: 0, totalBytes: 10 })).toBe(2);
  });

  it("is monotonic across a normal single-file upload", () => {
    const series = [
      { phase: "preparing" as const, uploadedBytes: 0 },
      { phase: "hashing" as const, uploadedBytes: 0 },
      { phase: "hashing" as const, uploadedBytes: 500 },
      { phase: "uploading" as const, uploadedBytes: 0 },
      { phase: "uploading" as const, uploadedBytes: 500 },
      { phase: "uploading" as const, uploadedBytes: 1000 },
      { phase: "committing" as const, uploadedBytes: 1000 },
    ].map((step) => uploadFilePercent({ ...step, totalBytes: 1000 }));
    for (let index = 1; index < series.length; index += 1) expect(series[index]).toBeGreaterThanOrEqual(series[index - 1]);
  });

  it("treats a zero-byte file as finished rather than dividing by zero", () => {
    expect(uploadFilePercent({ phase: "uploading", uploadedBytes: 0, totalBytes: 0 })).toBe(10);
    expect(uploadPhaseFraction({ phase: "uploading", uploadedBytes: 0, totalBytes: 0 })).toBeCloseTo(0.1, 5);
  });
});
