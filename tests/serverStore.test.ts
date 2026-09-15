import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStore } from "../server/store";

const SESSION_KEY = "0123456789abcdef0123456789abcdef"; // 32 bytes
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cbridge-store-"));
  dirs.push(dir);
  return dir;
}

function makeStore(): { store: LocalStore; dir: string } {
  const dir = tempDir();
  return { store: new LocalStore(dir, SESSION_KEY), dir };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("LocalStore (server/store.ts)", () => {
  it("任意长度的会话密钥都归一成 32 字节，不再因短密钥拒绝启动", () => {
    // 这里曾经断言"短于 32 字节就抛错"。但 server/store.ts 已经改成用 SHA-256 把任意长度
    // 的密钥派生成 32 字节（aes-256-gcm 只接受 32 字节），注释写明了原因：既修掉 35 字符
    // 密钥触发的 "Invalid key length" 崩溃，也允许用户用短好记的密钥。断言跟着实现走。
    expect(() => new LocalStore(tempDir(), "too-short")).not.toThrow();
    expect(() => new LocalStore(tempDir(), SESSION_KEY)).not.toThrow();
    expect(() => new LocalStore(tempDir(), "x".repeat(35))).not.toThrow();
  });

  it("getState 返回干净副本，setState 落盘后可由新实例读回", () => {
    const { store, dir } = makeStore();
    const before = store.getState();
    expect(before.accounts).toEqual([]);

    const next = JSON.parse(JSON.stringify(before)) as typeof before;
    next.accounts.push({ id: "acct-1", providerId: "baidu", name: "tester", type: "personal", createdAt: Date.now(), status: "active" });
    store.setState(next);

    const reloaded = new LocalStore(dir, SESSION_KEY);
    expect(reloaded.getState().accounts).toHaveLength(1);
    expect(reloaded.getState().accounts[0].id).toBe("acct-1");
  });

  it("saveSession/loadSession 加密往返：落盘密文不含明文，解回原样", () => {
    const { store, dir } = makeStore();
    const payload = JSON.stringify({ cookies: { BDUSS: "secret-token-abc" } });

    store.saveSession("acct-1", payload);
    expect(store.loadSession("acct-1")).toBe(payload);

    // 会话文件已加密：明文绝不直接出现在磁盘上
    const disk = readFileSync(join(dir, "sessions.json"), "utf8");
    expect(disk).not.toContain("secret-token-abc");
  });

  it("deleteSession 之后 loadSession 返回 null", () => {
    const { store } = makeStore();
    store.saveSession("acct-1", "payload");
    expect(store.loadSession("acct-1")).toBe("payload");

    store.deleteSession("acct-1");
    expect(store.loadSession("acct-1")).toBeNull();
  });
});