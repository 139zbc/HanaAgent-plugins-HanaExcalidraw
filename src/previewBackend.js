/**
 * Preview card storage adapter backed by the App's own routes (1.4.7).
 *
 * `createPreviewBackend({ apiFetch, legacyStorage, timeoutMs })` returns a
 * `hana.storage.global`-compatible `{ get(key), set(key, value) }` for the three
 * preview keys:
 *
 *   ui:previewBinding.<pc>           -> /preview-bindings/pc/<pc>
 *   ui:previewChoice.<instanceId>    -> /preview-bindings/instance/<instanceId>
 *   ui:previewAlias.<instanceId>     -> /preview-aliases/<instanceId>
 *
 * The backend is the one durable copy. The old host storage is only ever read,
 * and only after the backend explicitly answered "no record" (`record: null`);
 * a backend record is never followed by a legacy read, and nothing here writes
 * legacy. An old envelope is unwrapped, records from before `source` existed
 * count as `manual`, and only a valid old record is migrated with CAS
 * (`baseRev: 0`); a failed migration is reported as a failure, never as a
 * successful read.
 *
 * Binding writes always GET the current record first:
 *   - already consistent (same board, or a manual record when only `auto` was
 *     asked for) -> success without a PUT;
 *   - none -> PUT with `baseRev: 0`;
 *   - present and different -> PUT with the observed `rev`;
 *   - a 409 conflict is returned as an error carrying the newer record and is
 *     never retried or overwritten automatically;
 *   - a write timeout / dropped receipt is re-checked with one bounded GET in
 *     the remaining budget; if that cannot confirm, the error is retryable and
 *     the next call starts from a fresh GET. No error code is `"TIMEOUT"`, so
 *     the caller's channel is never permanently blocked.
 *
 * Every public get/set owns one overall deadline of `timeoutMs` (default 3000,
 * comfortably inside the caller's 4500 ms outer deadline). Header fetch, body
 * read, legacy read and verification all share it.
 *
 * Alias absence is conservative: when the backend says null but the old bridge
 * is missing, hung or failed, `get` rejects as "unknown" instead of pretending
 * the alias is definitely absent (a pc-scoped card must not be treated as an
 * instance-only card and write to another key).
 */
import {
  PREVIEW_ALIAS_PREFIX,
  PREVIEW_BINDING_PREFIX,
  PREVIEW_CHOICE_PREFIX,
  isSafePreviewBoardId,
  normalizePreviewPc,
  previewAliasRecord,
} from "./previewChoice.js";
import { unwrapStored } from "./storageValue.js";

const INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_TIMEOUT_MS = 3000;

/** Error codes this module can produce. None of them is `"TIMEOUT"`. */
export const PREVIEW_BACKEND_CODES = Object.freeze({
  DEADLINE: "PREVIEW_BACKEND_DEADLINE",
  NETWORK: "PREVIEW_BACKEND_NETWORK",
  UNAVAILABLE: "PREVIEW_BACKEND_UNAVAILABLE",
  HTTP: "PREVIEW_BACKEND_HTTP",
  RESPONSE_INVALID: "PREVIEW_BACKEND_RESPONSE_INVALID",
  KEY_INVALID: "PREVIEW_KEY_INVALID",
  KEY_UNSUPPORTED: "PREVIEW_KEY_UNSUPPORTED",
  VALUE_INVALID: "PREVIEW_VALUE_INVALID",
  BINDING_CONFLICT: "PREVIEW_BINDING_CONFLICT",
  BINDING_UNCONFIRMED: "PREVIEW_BINDING_UNCONFIRMED",
  ALIAS_CONFLICT: "PREVIEW_ALIAS_CONFLICT",
  ALIAS_UNCONFIRMED: "PREVIEW_ALIAS_UNCONFIRMED",
  ALIAS_UNKNOWN: "PREVIEW_ALIAS_UNKNOWN",
});

function errorOf(message, fields = {}) {
  const error = new Error(message);
  error.name = "PreviewBackendError";
  error.code = fields.code || PREVIEW_BACKEND_CODES.NETWORK;
  error.retryable = fields.retryable !== false;
  if (fields.status) error.status = fields.status;
  if (fields.record !== undefined) error.record = fields.record;
  if (fields.alias !== undefined) error.alias = fields.alias;
  if (fields.timedOut) error.timedOut = true;
  if (fields.conflict) error.conflict = true;
  if ("cause" in fields) error.cause = fields.cause;
  return error;
}

function deadlineError() {
  return errorOf("预览后端请求超时", {
    code: PREVIEW_BACKEND_CODES.DEADLINE,
    retryable: true,
    timedOut: true,
  });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSyntaxError(error) {
  return Boolean(error) && (error instanceof SyntaxError || error.name === "SyntaxError");
}

/**
 * Map one storage key to its route. Anything that is not one of the three
 * preview prefixes is `unsupported`; a known prefix with an invalid id is
 * `invalid` (never sent to the backend).
 */
function describeKey(key) {
  if (typeof key !== "string") return { kind: "unsupported" };
  if (key.startsWith(PREVIEW_BINDING_PREFIX)) {
    const id = key.slice(PREVIEW_BINDING_PREFIX.length);
    if (normalizePreviewPc(id) !== id) return { kind: "invalid" };
    return {
      kind: "binding",
      bindingKind: "pc",
      id,
      key,
      path: `/preview-bindings/pc/${encodeURIComponent(id)}`,
    };
  }
  if (key.startsWith(PREVIEW_CHOICE_PREFIX)) {
    const id = key.slice(PREVIEW_CHOICE_PREFIX.length);
    if (!INSTANCE_ID.test(id)) return { kind: "invalid" };
    return {
      kind: "binding",
      bindingKind: "instance",
      id,
      key,
      path: `/preview-bindings/instance/${encodeURIComponent(id)}`,
    };
  }
  if (key.startsWith(PREVIEW_ALIAS_PREFIX)) {
    const id = key.slice(PREVIEW_ALIAS_PREFIX.length);
    if (!INSTANCE_ID.test(id)) return { kind: "invalid" };
    return {
      kind: "alias",
      id,
      key,
      path: `/preview-aliases/${encodeURIComponent(id)}`,
    };
  }
  return { kind: "unsupported" };
}

function parseBindingRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const { rev, boardId, source } = raw;
  if (!Number.isSafeInteger(rev) || rev < 1) return null;
  if (!isSafePreviewBoardId(boardId)) return null;
  if (source !== "manual" && source !== "auto") return null;
  return { rev, boardId, source };
}

function parseAliasRecordStrict(raw) {
  if (!isPlainObject(raw)) return null;
  const pc = normalizePreviewPc(raw.pc);
  if (!pc) return null;
  if (!Object.hasOwn(raw, "boardId")) return null;
  const boardId = raw.boardId;
  if (boardId !== null && !isSafePreviewBoardId(boardId)) return null;
  return { pc, boardId };
}

/** An old `ui:previewBinding.*` / `ui:previewChoice.*` value, or null if invalid. */
function parseLegacyBinding(raw) {
  const value = unwrapStored(raw);
  if (typeof value === "string") {
    const boardId = value.trim();
    if (!isSafePreviewBoardId(boardId)) return null;
    return { boardId, source: "manual" };
  }
  if (!isPlainObject(value)) return null;
  const rawId = value.boardId;
  if (typeof rawId !== "string") return null;
  const boardId = rawId.trim();
  if (!isSafePreviewBoardId(boardId)) return null;
  return { boardId, source: value.source === "auto" ? "auto" : "manual" };
}

function isBindingConsistent(record, { boardId, source }) {
  if (!record || record.boardId !== boardId) return false;
  if (record.source === source) return true;
  // A manual pick is stronger than an automatic association for the same board.
  return source === "auto" && record.source === "manual";
}

/**
 * Arm one bounded asynchronous step. Resolves at the first of the step settling
 * or the deadline; a late result/rejection is consumed so it cannot surface as
 * an unhandled rejection. On timeout the AbortController (when available) is
 * signalled, but the promise race itself is what enforces the deadline.
 */
function runBounded(deadline, start) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) {
      reject(deadlineError());
      return;
    }
    let done = false;
    let controller = null;
    try {
      if (typeof AbortController === "function") controller = new AbortController();
    } catch {
      controller = null;
    }
    let timer = 0;
    const settle = (settleFn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      settleFn(value);
    };
    timer = setTimeout(() => {
      settle(reject, deadlineError());
      try {
        controller?.abort?.();
      } catch {
        /* abort is best effort */
      }
    }, remaining);
    let pending;
    try {
      pending = start({ signal: controller?.signal });
    } catch (error) {
      settle(reject, error);
      return;
    }
    Promise.resolve(pending).then(
      (value) => settle(resolve, value),
      (error) => settle(reject, error),
    );
  });
}

/**
 * @param {{ apiFetch: (path: string, init?: any) => Promise<any>, legacyStorage?: any, timeoutMs?: number }} [options]
 */
export function createPreviewBackend({ apiFetch, legacyStorage, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const fetchFn = typeof apiFetch === "function" ? apiFetch : null;
  const legacy = legacyStorage && typeof legacyStorage.get === "function" ? legacyStorage : null;
  // Last successfully read backend record per key (null = definitely empty).
  // Used only as a safe CAS base when a later GET fails before a write.
  const observedRecords = new Map();
  // Unconfirmed write intents, keyed by key + boardId + source. They preserve
  // the originally observed baseRev so a retry can never adopt a newer revision
  // (and overwrite another page's later choice); a conflict clears the intent so
  // only a fresh explicit selection starts again from the current revision.
  const pendingIntents = new Map();

  function invalidResponse(detail = "预览后端响应格式无效", status = 0) {
    return errorOf(detail, {
      code: PREVIEW_BACKEND_CODES.RESPONSE_INVALID,
      status,
      retryable: true,
    });
  }

  function invalidValue(detail) {
    return errorOf(detail, { code: PREVIEW_BACKEND_CODES.VALUE_INVALID, retryable: false });
  }

  function httpFailure(method, path, res) {
    const status = res.status;
    return errorOf(`预览后端请求失败（${method} ${path}，HTTP ${status}）`, {
      code: PREVIEW_BACKEND_CODES.HTTP,
      status,
      retryable: status >= 500 || status === 429,
    });
  }

  function transportError(error, label) {
    if (error?.code === PREVIEW_BACKEND_CODES.DEADLINE) return error;
    const timedOut = error?.code === "TIMEOUT" || error?.timedOut === true;
    return errorOf(`无法连接预览后端（${label}）`, {
      code: PREVIEW_BACKEND_CODES.NETWORK,
      retryable: true,
      timedOut,
      cause: error,
    });
  }

  async function requestJson({ method, path, payload, deadline, reserveMs = 0 }) {
    if (!fetchFn) {
      throw errorOf("预览后端不可用", { code: PREVIEW_BACKEND_CODES.UNAVAILABLE, retryable: false });
    }
    const limit = deadline - reserveMs;
    if (!(limit > Date.now())) throw deadlineError();
    const init = { method };
    if (payload !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(payload);
    }
    let res;
    try {
      res = await runBounded(limit, ({ signal }) => {
        if (signal) init.signal = signal;
        return fetchFn(path, init);
      });
    } catch (error) {
      throw transportError(error, `${method} ${path}`);
    }
    if (!res || typeof res !== "object") throw invalidResponse("预览后端响应无效");
    const status = res.status;
    if (!Number.isSafeInteger(status) || status < 100 || status > 599) {
      throw invalidResponse("预览后端响应缺少状态码");
    }
    let data = null;
    if (typeof res.json === "function") {
      try {
        data = await runBounded(limit, () => res.json());
      } catch (error) {
        if (error?.code === PREVIEW_BACKEND_CODES.DEADLINE) throw error;
        if (!isSyntaxError(error)) throw transportError(error, `${method} ${path} body`);
        data = null;
      }
    }
    return { status, ok: status >= 200 && status < 300, data };
  }

  function requireBindingGetData(data, status) {
    if (!isPlainObject(data) || data.ok !== true || !Object.hasOwn(data, "record")) {
      throw invalidResponse("绑定读响应格式无效", status);
    }
    if (data.record === null) return null;
    const record = parseBindingRecord(data.record);
    if (!record) throw invalidResponse("绑定记录格式无效", status);
    return record;
  }

  function requireBindingPutRecord(res) {
    if (!isPlainObject(res.data) || res.data.ok !== true) {
      throw invalidResponse("绑定写响应格式无效", res.status);
    }
    const record = parseBindingRecord(res.data.record);
    if (!record) throw invalidResponse("绑定写响应记录无效", res.status);
    return record;
  }

  function requireBindingConflictRecord(res) {
    if (!isPlainObject(res.data) || res.data.ok !== false) {
      throw invalidResponse("绑定冲突响应格式无效", res.status);
    }
    const record = parseBindingRecord(res.data.record);
    if (!record) throw invalidResponse("绑定冲突响应记录无效", res.status);
    return record;
  }

  function requireAliasGetData(data, status) {
    if (!isPlainObject(data) || data.ok !== true || !Object.hasOwn(data, "alias")) {
      throw invalidResponse("别名读响应格式无效", status);
    }
    if (data.alias === null) return null;
    const alias = parseAliasRecordStrict(data.alias);
    if (!alias) throw invalidResponse("别名记录格式无效", status);
    return alias;
  }

  function requireAliasPutRecord(res) {
    if (!isPlainObject(res.data) || res.data.ok !== true) {
      throw invalidResponse("别名写响应格式无效", res.status);
    }
    const alias = parseAliasRecordStrict(res.data.alias);
    if (!alias) throw invalidResponse("别名写响应记录无效", res.status);
    return alias;
  }

  function aliasFromConflictBody(data) {
    if (!isPlainObject(data) || !Object.hasOwn(data, "alias") || data.alias === null) return null;
    return parseAliasRecordStrict(data.alias);
  }

  function bindingConflictError(record) {
    return errorOf("这张预览卡绑定的画板已在别处更新，请重新选择要展示的画板", {
      code: PREVIEW_BACKEND_CODES.BINDING_CONFLICT,
      status: 409,
      record,
      conflict: true,
      retryable: false,
    });
  }

  function bindingUnconfirmedError(writeError) {
    return errorOf("未能确认画板绑定是否已写入，请重试或重新选择", {
      code: PREVIEW_BACKEND_CODES.BINDING_UNCONFIRMED,
      status: writeError?.status || 0,
      retryable: true,
      timedOut: Boolean(writeError?.timedOut || writeError?.code === PREVIEW_BACKEND_CODES.DEADLINE),
      cause: writeError,
    });
  }

  function aliasConflictError(alias) {
    return errorOf("这张预览卡的实例别名已绑定到另一标识，未覆盖现有记录", {
      code: PREVIEW_BACKEND_CODES.ALIAS_CONFLICT,
      status: 409,
      alias: alias ?? undefined,
      conflict: true,
      retryable: false,
    });
  }

  function aliasUnconfirmedError(writeError) {
    return errorOf("未能确认预览别名是否已写入，请稍后重试", {
      code: PREVIEW_BACKEND_CODES.ALIAS_UNCONFIRMED,
      status: writeError?.status || 0,
      retryable: true,
      timedOut: Boolean(writeError?.timedOut || writeError?.code === PREVIEW_BACKEND_CODES.DEADLINE),
      cause: writeError,
    });
  }

  function aliasUnknownError(cause) {
    return errorOf("无法确认旧预览别名记录，请稍后重试", {
      code: PREVIEW_BACKEND_CODES.ALIAS_UNKNOWN,
      retryable: true,
      timedOut: Boolean(cause?.timedOut || cause?.code === PREVIEW_BACKEND_CODES.DEADLINE || cause?.code === "TIMEOUT"),
      cause,
    });
  }

  async function readLegacyValue(key, deadline) {
    if (!legacy) throw errorOf("旧预览存储不可用", { code: PREVIEW_BACKEND_CODES.UNAVAILABLE, retryable: true });
    const options = { timeoutMs: Math.max(1, deadline - Date.now()) };
    return runBounded(deadline, () => legacy.get(key, options));
  }

  async function fetchBinding(spec, deadline) {
    const res = await requestJson({ method: "GET", path: spec.path, deadline });
    if (res.status !== 200) throw httpFailure("GET", spec.path, res);
    const record = requireBindingGetData(res.data, res.status);
    observedRecords.set(spec.key, record);
    return record;
  }

  async function fetchAlias(spec, deadline) {
    const res = await requestJson({ method: "GET", path: spec.path, deadline });
    if (res.status !== 200) throw httpFailure("GET", spec.path, res);
    return requireAliasGetData(res.data, res.status);
  }

  async function getBinding(spec, deadline) {
    const record = await fetchBinding(spec, deadline);
    if (record) return record;
    // Backend explicitly empty; only now is the old bridge consulted.
    if (!legacy) return null;
    let raw;
    try {
      raw = await readLegacyValue(spec.key, deadline);
    } catch {
      // The old bridge hung or failed. The backend is still authoritative and
      // an empty binding may be written there (CAS baseRev 0) by a card with a
      // functional identity; reading cannot falsely claim an old record.
      return null;
    }
    const old = parseLegacyBinding(raw);
    if (!old) return null;
    const res = await requestJson({
      method: "PUT",
      path: spec.path,
      payload: { baseRev: 0, boardId: old.boardId, source: old.source },
      deadline,
    });
    if (res.status === 200) {
      const stored = requireBindingPutRecord(res);
      if (stored.boardId !== old.boardId || stored.source !== old.source) {
        throw invalidResponse("迁移结果与旧记录不一致", res.status);
      }
      observedRecords.set(spec.key, stored);
      return stored;
    }
    if (res.status === 409) {
      // Another writer created a record first: return the newer backend record,
      // never overwrite it from the migration path.
      const currentRecord = requireBindingConflictRecord(res);
      observedRecords.set(spec.key, currentRecord);
      return currentRecord;
    }
    throw httpFailure("PUT", spec.path, res);
  }

  async function resolveAliasConflict(spec, res, deadline) {
    const fromBody = aliasFromConflictBody(res.data);
    if (fromBody) return fromBody;
    if (deadline - Date.now() > 0) {
      try {
        const again = await requestJson({ method: "GET", path: spec.path, deadline });
        if (again.status === 200) return requireAliasGetData(again.data, again.status);
      } catch {
        /* fall through to the conflict error */
      }
    }
    throw errorOf("预览别名已绑定到另一标识，未覆盖现有记录", {
      code: PREVIEW_BACKEND_CODES.ALIAS_CONFLICT,
      status: 409,
      retryable: false,
      conflict: true,
    });
  }

  async function getAlias(spec, deadline) {
    const alias = await fetchAlias(spec, deadline);
    if (alias) return alias;
    // Alias absence must be proven, not assumed: without a working old bridge
    // the card may still be pc-scoped from a previous version.
    if (!legacy) throw aliasUnknownError();
    let raw;
    try {
      raw = await readLegacyValue(spec.key, deadline);
    } catch (error) {
      throw aliasUnknownError(error);
    }
    const old = previewAliasRecord(raw);
    if (!old) return null;
    const res = await requestJson({
      method: "PUT",
      path: spec.path,
      payload: { pc: old.pc, boardId: old.boardId },
      deadline,
    });
    if (res.status === 200) {
      const stored = requireAliasPutRecord(res);
      if (stored.pc !== old.pc || stored.boardId !== old.boardId) {
        throw invalidResponse("迁移结果与旧别名不一致", res.status);
      }
      return stored;
    }
    if (res.status === 409) {
      return resolveAliasConflict(spec, res, deadline);
    }
    throw httpFailure("PUT", spec.path, res);
  }

  /** Keep a slice of the remaining budget for a confirming GET after a write. */
  function reserveFor(deadline) {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) return 0;
    const max = Math.min(500, Math.floor(budgetMs / 4));
    if (max <= 0) return 0;
    return Math.min(max, Math.floor(remaining / 3));
  }

  async function setBinding(spec, value, deadline) {
    if (!isPlainObject(value)) throw invalidValue("绑定写入需要记录");
    const boardId = value.boardId;
    if (!isSafePreviewBoardId(boardId)) throw invalidValue("画板 id 无效");
    const source = value.source === "auto" ? "auto" : "manual";
    const intentKey = `${spec.key}\u0000${boardId}\u0000${source}`;
    const clearIntent = () => {
      pendingIntents.delete(intentKey);
    };

    let pending = pendingIntents.get(intentKey) || null;
    let current;
    try {
      current = await fetchBinding(spec, deadline);
    } catch (error) {
      if (error?.code === PREVIEW_BACKEND_CODES.UNAVAILABLE) throw error;
      // A failed GET must never proceed to a PUT (401 / 403 / 500 / timeout).
      // Keep the last observed baseRev as a pending intent so the next retry
      // still verifies against that revision instead of adopting a newer one.
      if (!pending && observedRecords.has(spec.key)) {
        const lastObserved = observedRecords.get(spec.key);
        pendingIntents.set(intentKey, {
          key: spec.key,
          boardId,
          source,
          baseRev: lastObserved ? lastObserved.rev : 0,
        });
      }
      throw error;
    }

    if (current && isBindingConsistent(current, { boardId, source })) {
      clearIntent();
      return true;
    }

    let baseRev;
    if (pending) {
      // Keep the original observed baseRev for this same unconfirmed intent.
      baseRev = pending.baseRev;
      if (current) {
        if (current.rev > baseRev) {
          // Another page wrote a newer revision after our observation: a retry
          // must not adopt that rev and overwrite it. Surface a conflict and
          // drop the intent; only a fresh explicit selection may overwrite.
          clearIntent();
          throw bindingConflictError(current);
        }
        if (source === "auto" && current.source === "manual") {
          // Never let an automatic association overwrite an explicit pick.
          clearIntent();
          throw bindingConflictError(current);
        }
      } else if (baseRev !== 0) {
        // The record we were updating is gone; a stale baseRev cannot be used.
        clearIntent();
        const error = errorOf("这张预览卡绑定的画板已被移除，请重新选择要展示的画板", {
          code: PREVIEW_BACKEND_CODES.BINDING_CONFLICT,
          status: 409,
          conflict: true,
          retryable: false,
        });
        throw error;
      }
    } else {
      if (current && source === "auto" && current.source === "manual") {
        // Never let an automatic association overwrite an explicit pick.
        throw bindingConflictError(current);
      }
      baseRev = current ? current.rev : 0;
    }

    const intent = pending || { key: spec.key, boardId, source, baseRev };
    if (!pending) pendingIntents.set(intentKey, intent);
    const reserve = reserveFor(deadline);
    let res = null;
    let writeError = null;
    try {
      res = await requestJson({
        method: "PUT",
        path: spec.path,
        payload: { baseRev: intent.baseRev, boardId, source },
        deadline,
        reserveMs: reserve,
      });
    } catch (error) {
      writeError = error;
    }
    if (res) {
      if (res.status === 200) {
        const stored = requireBindingPutRecord(res);
        if (stored.boardId !== boardId || stored.source !== source) {
          throw invalidResponse("绑定写响应与请求不一致", res.status);
        }
        observedRecords.set(spec.key, stored);
        clearIntent();
        return true;
      }
      if (res.status === 409) {
        const record = requireBindingConflictRecord(res);
        observedRecords.set(spec.key, record);
        clearIntent();
        throw bindingConflictError(record);
      }
      throw httpFailure("PUT", spec.path, res);
    }
    if (writeError?.code === PREVIEW_BACKEND_CODES.UNAVAILABLE) throw writeError;
    // The write's receipt was lost/timed out: re-read once in the remaining
    // budget. A consistent record means it did land; a newer record is a
    // conflict (never overwritten); anything else is retryable and unconfirmed.
    let verified;
    try {
      verified = await fetchBinding(spec, deadline);
    } catch {
      throw bindingUnconfirmedError(writeError);
    }
    if (verified && isBindingConsistent(verified, { boardId, source })) {
      clearIntent();
      return true;
    }
    if (verified && verified.rev > intent.baseRev) {
      clearIntent();
      throw bindingConflictError(verified);
    }
    throw bindingUnconfirmedError(writeError);
  }

  async function setAlias(spec, value, deadline) {
    if (!isPlainObject(value)) throw invalidValue("别名写入需要记录");
    const pc = normalizePreviewPc(value.pc);
    if (!pc) throw invalidValue("预览卡标识无效");
    let boardId = value.boardId;
    if (boardId === undefined) boardId = null;
    if (boardId !== null && !isSafePreviewBoardId(boardId)) throw invalidValue("别名画板 id 无效");

    const current = await fetchAlias(spec, deadline);
    if (current) {
      if (current.pc !== pc) throw aliasConflictError(current);
      if (current.boardId === boardId) return true;
    }
    const reserve = reserveFor(deadline);
    let res = null;
    let writeError = null;
    try {
      res = await requestJson({
        method: "PUT",
        path: spec.path,
        payload: { pc, boardId },
        deadline,
        reserveMs: reserve,
      });
    } catch (error) {
      writeError = error;
    }
    if (res) {
      if (res.status === 200) {
        const stored = requireAliasPutRecord(res);
        if (stored.pc !== pc) throw invalidResponse("别名写响应与请求不一致", res.status);
        if (stored.boardId !== boardId && !(current && current.pc === pc && stored.boardId === current.boardId)) {
          throw invalidResponse("别名写响应与请求不一致", res.status);
        }
        return true;
      }
      if (res.status === 409) {
        const conflictAlias = aliasFromConflictBody(res.data) || current || undefined;
        throw aliasConflictError(conflictAlias);
      }
      throw httpFailure("PUT", spec.path, res);
    }
    if (writeError?.code === PREVIEW_BACKEND_CODES.UNAVAILABLE) throw writeError;
    let verified;
    try {
      verified = await fetchAlias(spec, deadline);
    } catch {
      throw aliasUnconfirmedError(writeError);
    }
    if (!verified) throw aliasUnconfirmedError(writeError);
    if (verified.pc !== pc) throw aliasConflictError(verified);
    return true;
  }

  async function get(key) {
    const spec = describeKey(key);
    if (spec.kind === "unsupported" || spec.kind === "invalid") return null;
    const deadline = Date.now() + budgetMs;
    return spec.kind === "binding" ? getBinding(spec, deadline) : getAlias(spec, deadline);
  }

  async function set(key, value) {
    const spec = describeKey(key);
    if (spec.kind === "unsupported") {
      throw errorOf("不支持的预览存储键", { code: PREVIEW_BACKEND_CODES.KEY_UNSUPPORTED, retryable: false });
    }
    if (spec.kind === "invalid") {
      throw errorOf("预览存储键格式无效", { code: PREVIEW_BACKEND_CODES.KEY_INVALID, retryable: false });
    }
    const deadline = Date.now() + budgetMs;
    return spec.kind === "binding" ? setBinding(spec, value, deadline) : setAlias(spec, value, deadline);
  }

  return { get, set };
}
