/**
 * Thin fetch client for the CloudBridge Web bridge. Every request matches the
 * REST mapping in `server/index.ts` (arch §3.1) and surfaces failures in the
 * shared `{ ok:false, error:{code,message} }` shape as a thrown Error with a
 * stable `code`, so the shim's callers behave like the Electron IPC bridge.
 */

export type ErrorCode =
  | "SESSION_MISSING"
  | "AUTH_FAILED"
  | "OWNER_MISMATCH"
  | "UPLOAD_SPOOL"
  | "PROVIDER_ERR"
  | "BAD_STATE"
  | "BAD_TASK"
  | "BROWSER_ERR"
  | "NETWORK";

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string, status = 500) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

interface ErrorBody {
  ok?: false;
  error?: { code: string; message: string };
}

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    throw new ApiError("NETWORK", `网络请求失败：${error instanceof Error ? error.message : "无法连接服务"}`, 0);
  }

  if (response.status === 204) return undefined as unknown as T;

  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }

  if (!response.ok) {
    const err = (json as ErrorBody)?.error;
    throw new ApiError(normalizeCode(err?.code), err?.message || `HTTP ${response.status}`, response.status);
  }
  return json as T;
}

function normalizeCode(code?: string): ErrorCode {
  if (!code) return "PROVIDER_ERR";
  const known: ErrorCode[] = ["SESSION_MISSING", "AUTH_FAILED", "OWNER_MISMATCH", "UPLOAD_SPOOL", "PROVIDER_ERR", "BAD_STATE", "BAD_TASK", "BROWSER_ERR"];
  return known.includes(code as ErrorCode) ? (code as ErrorCode) : "PROVIDER_ERR";
}

/** Wrapped success-path helpers used by the bridge. */
export const http = {
  get<T>(path: string): Promise<T> {
    return request<T>("GET", path);
  },
  post<T>(path: string, body?: unknown): Promise<T> {
    return request<T>("POST", path, body);
  },
  put<T>(path: string, body?: unknown): Promise<T> {
    return request<T>("PUT", path, body);
  },
};