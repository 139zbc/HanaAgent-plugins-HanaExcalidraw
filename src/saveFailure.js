/**
 * Classify a failed board save into fixed, user-safe copy.
 *
 * Every user-facing string is authored in this module. Server `detail`,
 * `message`, url, body, tokens and stacks are never copied into the result, so
 * callers can show the returned fields (or log status/code) without leaking
 * arbitrary server text.
 */

const AUTH_CODES = new Set(["app_surface_session_revoked", "app_surface_session_expired"]);
const AUTH_MESSAGE = "页面授权已失效，请保留当前画布，确认草稿可恢复后从宿主重新打开";

function safeStatus(error) {
  try {
    const status = error?.status;
    return Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : null;
  } catch {
    return null;
  }
}

function safePayloadError(error) {
  try {
    const payload = error?.payload;
    if (!payload || typeof payload !== "object") return null;
    const code = payload.error;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

export function classifySaveFailure(error) {
  const status = safeStatus(error);
  const code = safePayloadError(error);
  if (status === 403 && code && AUTH_CODES.has(code)) {
    return {
      kind: "auth-unavailable",
      retryable: false,
      status,
      code,
      message: AUTH_MESSAGE,
    };
  }
  return {
    kind: "failed",
    retryable: true,
    status,
    code: null,
    message: status ? `请求失败（HTTP ${status}）` : "请求未能完成",
  };
}
