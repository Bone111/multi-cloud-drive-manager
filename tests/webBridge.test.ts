import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { installBridge } from "../src/web/bridge";

/** Minimal WebSocket stand-in so `installBridge` -> `wsClient.connect` won't blow up in node. */
class FakeWebSocket {
  static OPEN = 1;
  readyState = 0;
  onopen: ((e?: unknown) => void) | null = null;
  onmessage: unknown = null;
  onclose: ((e?: unknown) => void) | null = null;
  onerror: unknown = null;
  close(): void { /* no-op */ }
}

function setWindow(overrides: Record<string, unknown>): void {
  const win = {
    location: { protocol: "http:", host: "localhost:8080" },
    open: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    ...overrides,
  } as unknown as Window & typeof globalThis;
  (globalThis as unknown as Record<string, unknown>).window = win;
}

beforeAll(() => {
  (globalThis as unknown as Record<string, unknown>).WebSocket = FakeWebSocket;
});

afterEach(() => {
  delete (globalThis as unknown as Record<string, unknown>).window;
});

describe("installBridge (src/web/bridge.ts)", () => {
  it("在无 window 的非浏览器环境安全 no-op，不抛错、不安装", () => {
    expect(() => installBridge()).not.toThrow();
    expect((globalThis as unknown as Record<string, unknown>).window).toBeUndefined();
  });

  it("file:// 等非 http(s) 场景不注入 bridge，避免污染", () => {
    setWindow({ location: { protocol: "file:", host: "" } });
    installBridge();
    const w = (globalThis as unknown as { window: { cloudBridge: unknown } }).window;
    expect(w.cloudBridge).toBeUndefined();
  });

  it("Electron 预加载已注入同名 bridge 时不覆盖", () => {
    const existing = { isElectronBridge: true };
    setWindow({ cloudBridge: existing });
    installBridge();
    const w = (globalThis as unknown as { window: { cloudBridge: unknown } }).window;
    expect(w.cloudBridge).toBe(existing);
  });

  it("http 下安装 web bridge，暴露 Web 模式核心方法与 uploadBridgeMode", () => {
    setWindow({});
    installBridge();
    const w = (globalThis as unknown as { window: { cloudBridge: Record<string, unknown> } }).window;
    expect(w.cloudBridge).toBeTruthy();
    expect(w.cloudBridge.uploadBridgeMode).toBe("web");
    expect(w.cloudBridge.getState).toBeTypeOf("function");
    expect(w.cloudBridge.openLogin).toBeTypeOf("function");
    expect(w.cloudBridge.onLoginStatus).toBeTypeOf("function");
  });
});

type Bridge = NonNullable<Window["cloudBridge"]>;

/** 装好 bridge 并取出实例：展开逻辑只动内存注册表，不碰网络。 */
function installedBridge(): Bridge {
  setWindow({});
  installBridge();
  return (globalThis as unknown as { window: { cloudBridge: Bridge } }).window.cloudBridge;
}

/** `webkitGetAsEntry()` 的鸭子类型替身：只需要 code 用到的 isFile/isDirectory/file/createReader。 */
type FakeEntry = {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  file?: (resolve: (file: File) => void, reject: (error: unknown) => void) => void;
  createReader?: () => { readEntries: (callback: (entries: FakeEntry[]) => void, onError?: (error: unknown) => void) => void };
};

const fakeFileEntry = (name: string, body = "body"): FakeEntry => ({
  name,
  isFile: true,
  isDirectory: false,
  file: (resolve) => resolve(new File([body], name, { type: "text/plain" })),
});

const fakeDirEntry = (name: string, children: FakeEntry[]): FakeEntry => ({
  name,
  isFile: false,
  isDirectory: true,
  createReader: () => {
    // 真实 readEntries 一次最多给 100 条、给完再给空数组；这里两次就够验完。
    let drained = false;
    return {
      readEntries: (callback) => {
        const batch = drained ? [] : children;
        drained = true;
        callback(batch);
      },
    };
  },
});

const dropItem = (entry: FakeEntry | null) => ({ webkitGetAsEntry: () => entry }) as unknown as DataTransferItem;

/**
 * Docker/Web 形态「拖动文件到文件中心」的关键链路。
 *
 * 2026-09-14 的线上故障：`expandUploadPaths` 是个返回空数组的空壳，于是拖拽一进
 * `uploadLocalPaths` 就被判成「拖入的内容里没有可上传的文件」，任务卡在 0% 失败，
 * 卡片还显示「这次运行在写入可续传清单之前就中断了」。这几条用例就是钉住它。
 */
describe("浏览器形态的拖拽展开 (expandUploadPaths / expandDroppedItems)", () => {
  it("登记过的文件能被展开成 entries（空壳时拖拽必然失败）", async () => {
    const bridge = installedBridge();
    const key = bridge.getDroppedFilePath(new File(["hello"], "拖拽测试.txt", { type: "text/plain" }));
    expect(key).toBe("拖拽测试.txt");
    const expanded = await bridge.expandUploadPaths([key]);
    expect(expanded.entries).toEqual([
      { id: "拖拽测试.txt", filePath: "拖拽测试.txt", name: "拖拽测试.txt", relativeDir: "", size: 5 },
    ]);
    expect(expanded.truncated).toBe(false);
  });

  it("没登记过的名字不凭空造条目（否则会把不存在的文件排进任务）", async () => {
    const bridge = installedBridge();
    const expanded = await bridge.expandUploadPaths(["从未拖过的文件.txt"]);
    expect(expanded.entries).toEqual([]);
  });

  it("整目录拖入按 webkitGetAsEntry 递归展开，relativeDir 与桌面端同构", async () => {
    const bridge = installedBridge();
    const items = [
      dropItem(fakeFileEntry("单独拖入.txt")),
      dropItem(fakeDirEntry("照片", [fakeFileEntry("a.jpg"), fakeDirEntry("子目录", [fakeFileEntry("b.jpg")])])),
    ];
    const expanded = await bridge.expandDroppedItems!(items);
    expect(expanded.entries.map((entry) => entry.id)).toEqual(["单独拖入.txt", "照片/a.jpg", "照片/子目录/b.jpg"]);
    expect(expanded.entries.map((entry) => entry.relativeDir)).toEqual(["", "照片", "照片/子目录"]);
    // 展开出来的每一项都必须能在上传阶段按 relativeDir/name 找回字节
    expect(expanded.entries.every((entry) => entry.size > 0)).toBe(true);
  });

  it("同一次展开里重复出现同一路径只排一次", async () => {
    const bridge = installedBridge();
    const items = [dropItem(fakeDirEntry("重复目录", [fakeFileEntry("x.txt")])), dropItem(fakeDirEntry("重复目录", [fakeFileEntry("x.txt")]))];
    const expanded = await bridge.expandDroppedItems!(items);
    expect(expanded.entries).toHaveLength(1);
  });

  it("没有文件系统条目时返回空（调用方据此退回按名字解析的分支）", async () => {
    const bridge = installedBridge();
    const expanded = await bridge.expandDroppedItems!([dropItem(null)]);
    expect(expanded.entries).toEqual([]);
  });
});