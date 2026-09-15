/**
 * 安全上下文无关的 UUID 生成器。
 *
 * `crypto.randomUUID()` 仅在安全上下文（HTTPS 或 localhost）中可用。
 * Docker/Web 形态走 `http://<局域网IP>:端口` 明文访问时不符合安全上下文，
 * `crypto.randomUUID` 是 `undefined`，直接调用会在运行时抛
 * `crypto.randomUUID is not a function`，导致"点击后毫无反应"（任务/分享/上传
 * 都在生成 id 这一步静默失败）。这里统一兜底，各端通用。
 */
export function uuid(): string {
  if (typeof crypto !== "undefined") {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    if (typeof crypto.getRandomValues === "function") {
      const b = crypto.getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 0x0f) | 0x40; // version 4
      b[8] = (b[8] & 0x3f) | 0x80; // variant 10
      const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }
  // 最终兜底（不依赖任何 crypto API）。
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}