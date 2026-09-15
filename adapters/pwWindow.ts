/**
 * CloudBridge adapters — re-export of the Playwright facade.
 *
 * The real implementation lives at `electron/pwWindow.ts` so the desktop
 * Electron build (rootDir: electron) compiles it without pulling files outside
 * `electron/`, keeping desktop coexistence intact. This module keeps the
 * arch's `adapters/pwWindow.ts` path for the server build and for clarity.
 */

export * from "../electron/pwWindow.js";
export { PwWindow as BrowserWindow, app, session, closeBrowser, ensureBrowser } from "../electron/pwWindow.js";