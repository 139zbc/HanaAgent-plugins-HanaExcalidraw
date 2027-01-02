import { newBoardId } from "./boardStore.js";

// Compatibility entry point for pre-task-queue callers. Runtime tools only use
// mermaidSource.js and boardTasks.js. Keep the legacy slots for regression tests.
export { MAX_TEXT_SIZE, validateMermaid, suggestTitle } from './mermaidSource.js';
export const REQUEST_KEY = "ui:mermaidRequest";
export const RESULT_KEY = "ui:mermaidResult";
/** How long the tool waits for the page to answer. */
export const DEFAULT_TIMEOUT_MS = 20000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ask the page to convert, and wait for its answer.
 *
 * Every dependency is injectable — the clock, the sleep, and the storage reads —
 * because the waiting logic is the part worth testing and it must not make a test
 * take twenty real seconds.
 *
 * Returns a discriminated result rather than a bare boolean: "no card is open",
 * "the page said the diagram was invalid", and "the page never answered" are three
 * different situations with three different fixes, and collapsing them would leave
 * the caller guessing.
 */
export async function requestConversion(
  sdk,
  { boardId, mermaid, mode = "append", timeoutMs = DEFAULT_TIMEOUT_MS, pollMs = 300 },
  deps = {},
) {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const token = deps.token ?? `${now().toString(36)}-${newBoardId()}`;

  const request = { token, boardId, mermaid, mode, at: now() };
  await sdk.storage.global.set(REQUEST_KEY, request);

  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    await sleep(pollMs);
    let result = null;
    try {
      result = await sdk.storage.global.get(RESULT_KEY);
    } catch {
      /* a read failure is retried by the loop, not fatal */
    }
    if (!result || result.token !== token) continue;

    if (result.ok) {
      return { ok: true, token, count: result.count ?? 0, rev: result.rev ?? null };
    }
    return {
      ok: false,
      token,
      reason: result.reason ?? "page-error",
      error: result.error ?? "页面转换失败",
    };
  }

  // Nobody answered. The overwhelmingly likely cause is that the card is not open,
  // since the conversion has no way to run without it — say that, rather than
  // reporting a bare timeout.
  return {
    ok: false,
    token,
    reason: "timeout",
    error:
      `等待 ${Math.round(timeoutMs / 1000)} 秒没有回应。Mermaid 的排版需要浏览器，` +
      `请先打开白板卡片再试。`,
  };
}
