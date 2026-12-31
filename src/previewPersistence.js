/**
 * Bounded, non-blocking persistence for one preview card's remembered board.
 *
 * Background: on some cards `hana.state.get/set` never answers (the host state
 * bridge has no card id to key on and only gives up after a long host timeout).
 * Awaiting that write before drawing the board left a card that could not be
 * shown at all. This helper never lets a slow or failing write hold the display.
 *
 * Rules kept here (1.4.5) and extended for 1.4.6:
 *   - Reads are bounded per channel; a timeout or rejection reads as "nothing"
 *     AND as `ok: false` (the record is unknown, not empty). The caller needs
 *     that distinction: an unknown record must not be overwritten by an
 *     automatic association that could clobber an older manual pick.
 *   - One durable key per card: `ui:previewBinding.<pc>` when the card has a
 *     strict route `pc`, otherwise the 1.4.5 `ui:previewChoice.<instanceId>`.
 *     A `pc` always wins over an instance id — a pc-scoped card never writes the
 *     per-instance key and never falls back to it.
 *   - Only one channel is read: the per-card storage key when the identity is
 *     reliable, otherwise instance state (`previewBoardId`). A card with a pc
 *     or a stable instance id never touches state on startup.
 *   - Writes report an explicit { level: "durable" | "session" | "none" |
 *     "unknown", pending } answer; nothing here throws at the caller.
 *   - With a durable key only `hana.storage` is written — instance state is not
 *     written beside it, so it cannot hold a staler second copy.
 *   - Without a key, instance state is the only channel; success is "session".
 *   - One write in flight per durable key (per channel). A second write while
 *     the channel is busy is not sent and answers "unknown" (busy); the first
 *     write's late result is reported for its own call only, never as the later
 *     call's success. A different key (after rebind) is a different channel:
 *     a write still in flight for the old key does not make the new key busy.
 *   - A write the SDK itself times out (`error.code === "TIMEOUT"`) may still
 *     have run on the host, so that channel stays blocked for the life of this
 *     instance and no further write is sent on it.
 *   - An ordinary rejection is a definite "not remembered" and may be retried.
 *     1.4.7: every failed write is classified (`failure`: "blocked" | "busy" |
 *     "conflict" | "auth" | "identity" | "retryable" + `retryable`) so the caller
 *     can offer a real retry only where retrying can work: a 409 conflict says
 *     the card's choice was updated elsewhere (never overwrite it — pick again),
 *     an expired authorization or a rejected identity is a recovery action, not
 *     a retry loop. The client's own flags (conflict / HTTP status) are passed
 *     through on the result for the UI.
 *   - 1.4.7: each channel carries its own bound. `timeoutMs` keeps the 1 s
 *     session-state bound for a card without a stable identity; `storageTimeoutMs`
 *     bounds the durable (preview binding API) channel and defaults to `timeoutMs`.
 *   - rebind() adopts a late-arriving identity (state → instance key, or
 *     instance/state → pc key) once. The old channel's in-flight call keeps its
 *     own channel and answer; the new identity starts on a fresh channel.
 *   - dispose() clears timers, resolves a pending read with null and a pending
 *     rememberChoice with { level: "unknown", disposed: true }, and stops all
 *     later notifications: a raw write that settles afterwards never calls
 *     onResult. It cannot cancel a write already in flight on the host.
 *
 * The alias index (createPreviewAliasIndex) is a separate, best-effort and
 * bounded writer for `ui:previewAlias.<instanceId>` → `{ pc, boardId }`. It only
 * indexes the card's pc and original route board: it never copies a manual
 * choice, never writes `ui:previewChoice.<instanceId>` or the pc key, and its
 * failures are swallowed (the index must never block a card).
 */
import {
  isSafePreviewBoardId,
  normalizePreviewPc,
  previewAliasKey,
  previewAliasRecord,
  previewBindingKey,
  previewChoiceKey,
} from "./previewChoice.js";

const STATE_KEY = "previewBoardId";

function isTimeoutError(error) {
  return Boolean(error) && error.code === "TIMEOUT";
}

function isScope(value) {
  return Boolean(value) && typeof value.get === "function" && typeof value.set === "function";
}

/**
 * Classify one failed durable write. The preview binding API client rejects
 * with `{ conflict: true, status: 409 }` (another page/device updated this
 * card's record — this write must never overwrite it), 401/403 for an expired
 * authorization and 400 for a rejected identity; an ordinary rejection is the
 * retryable case. Anything not clearly recognizable stays retryable — never
 * turn an unknown failure into a dead end.
 *
 * @param {unknown} error
 * @returns {"conflict" | "auth" | "identity" | "retryable"}
 */
export function classifyPreviewWriteError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? NaN);
  const code = String(error?.code ?? error?.reason ?? error?.type ?? "").toUpperCase();
  const message = String(error?.message ?? error ?? "");
  if (error?.conflict === true || status === 409 || /CONFLICT/.test(code)) {
    return "conflict";
  }
  if (
    status === 401
    || status === 403
    || /AUTH|UNAUTH|FORBIDDEN|TOKEN|CREDENTIAL|LOGIN|EXPIRED/.test(code)
    || /\b(unauthorized|unauthenticated|forbidden|auth\w*\s+(?:expired|failed|required))\b/i.test(message)
    || /授权|登录已过期/.test(message)
  ) {
    return "auth";
  }
  if (
    status === 400
    || status === 422
    || /IDENTITY|INVALID_ID|BAD_ID|INVALID_(?:PC|INSTANCE)|NO_IDENTITY/.test(code)
    || /invalid (?:pc|instance|card)/i.test(message)
  ) {
    return "identity";
  }
  return "retryable";
}

/**
 * Which unconfirmed strip one failed write earns (1.4.7 UI contract). Pure, so
 * the mapping is tested without a DOM:
 *   - "blocked": the host may already have executed a timed-out write → reopen.
 *   - "busy": a previous write is still being confirmed → a real retry later.
 *   - "conflict": a 409 says this card's choice was updated elsewhere → never
 *     overwrite it, offer 「重新选择」 only, no retry.
 *   - "auth": expired authorization → fresh authorization, not a retry loop.
 *   - "no-identity": the identity was refused by the API, or the card only has
 *     the session state slot (no pc, no instance id) → reopen the card.
 *   - "failed": an ordinary failure → a real retry.
 *
 * @param {any} result One `rememberChoice` answer.
 * @returns {"blocked" | "busy" | "conflict" | "auth" | "no-identity" | "failed"}
 */
export function previewWarningKind(result) {
  if (!result || typeof result !== "object") return "failed";
  if (result.blocked) return "blocked";
  if (result.busy) return "busy";
  if (result.failure === "conflict" || result.conflict === true) return "conflict";
  if (result.failure === "auth") return "auth";
  if (result.failure === "identity") return "no-identity";
  if (result.channel === "state") return "no-identity";
  return "failed";
}

/**
 * Which durable key (if any) one card writes under. `pc` beats the instance id;
 * an odd `pc` is not a pc at all and the instance id rule applies.
 */
function identityFor({ pc = null, instanceId = null } = {}) {
  const pcNorm = normalizePreviewPc(pc);
  if (pcNorm) return { kind: "pc", pc: pcNorm, key: previewBindingKey(pcNorm) };
  const key = previewChoiceKey(instanceId);
  if (key) return { kind: "instance", pc: null, key };
  return { kind: "state", pc: null, key: null };
}

function channelNameOf(identity) {
  return identity.key ? "storage" : "state";
}

/**
 * Arm one bounded call (read or write). Resolves `{ value, ok }` at the first
 * of: the raw promise settles, the local deadline, or cancel() (from dispose).
 * Every late rejection is caught here, never unhandled.
 */
function armBoundedCall(timers, timeoutMs, call, onError) {
  return new Promise((resolve) => {
    let settled = false;
    const entry = { timer: 0, cancel: null };
    const finish = (value, ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(entry.timer);
      timers.delete(entry);
      resolve({ value: value ?? null, ok });
    };
    entry.cancel = () => finish(null, false);
    entry.timer = setTimeout(() => finish(null, false), timeoutMs);
    timers.add(entry);
    let pending;
    try {
      pending = call();
    } catch (error) {
      onError?.(error);
      finish(null, false);
      return;
    }
    Promise.resolve(pending).then(
      (value) => finish(value, true),
      (error) => {
        onError?.(error);
        finish(null, false);
      },
    );
  });
}

/**
 * @param {{ pc?: unknown, instanceId?: unknown, state?: any, storage?: any, timeoutMs?: number, storageTimeoutMs?: number, onResult?: (result: any) => void, log?: any }} [options]
 */
export function createPreviewPersistence({
  pc = null,
  instanceId = null,
  state,
  storage,
  timeoutMs = 1000,
  storageTimeoutMs = null,
  onResult = () => {},
  log = console,
} = {}) {
  const stateScope = isScope(state) ? state : null;
  const storageScope = isScope(storage) ? storage : null;
  // Channel locks live per durable key (channel + key). A write already in
  // flight keeps locking the key it used; a rebind() to a new key starts on a
  // fresh channel and is not made busy by the old key's write.
  const channels = new Map();
  const channelFor = (id) => {
    const name = `${channelNameOf(id)}:${id.key ?? STATE_KEY}`;
    if (!channels.has(name)) channels.set(name, { busy: false, blocked: false });
    return channels.get(name);
  };
  const scopeFor = (name) => (name === "storage" ? storageScope : stateScope);
  let identity = identityFor({ pc, instanceId });
  const timers = new Set();
  let seq = 0;
  let disposed = false;

  // 1.4.7: the session-state channel keeps its own (1 s) bound; the durable
  // channel gets the caller's outer bound (default: same as timeoutMs).
  const timeoutForChannel = (name) => (
    name === "storage" && Number.isFinite(storageTimeoutMs) ? storageTimeoutMs : timeoutMs
  );
  const callOptions = (name) => ({ timeoutMs: timeoutForChannel(name) });

  function boundedRead(call, channelName) {
    return armBoundedCall(timers, timeoutForChannel(channelName), call, (error) => {
      if (!isTimeoutError(error)) {
        log?.warn?.("[excalidraw] preview choice read unavailable:", error?.message || error);
      }
    });
  }

  /**
   * Read the remembered choice from the one channel this card writes to, and
   * say whether the channel answered. `ok: false` means unknown (timeout, throw
   * or rejection), never "nothing stored".
   *
   * @returns {Promise<{ stateRaw: unknown, storageRaw: unknown, ok: boolean, channel: "storage" | "state", kind: "pc" | "instance" | "state" }>}
   */
  async function readChoiceState() {
    const readIdentity = identity;
    const readChannel = channelNameOf(readIdentity);
    const scope = scopeFor(readChannel);
    if (!scope) {
      return { stateRaw: null, storageRaw: null, ok: true, channel: readChannel, kind: readIdentity.kind };
    }
    const read = await boundedRead(() => scope.get(
      readChannel === "storage" ? readIdentity.key : STATE_KEY,
      callOptions(readChannel),
    ), readChannel);
    return readChannel === "storage"
      ? { stateRaw: null, storageRaw: read.value, ok: read.ok, channel: readChannel, kind: readIdentity.kind }
      : { stateRaw: read.value, storageRaw: null, ok: read.ok, channel: readChannel, kind: readIdentity.kind };
  }

  /**
   * Read the remembered choice from the one channel this card writes to.
   * @returns {Promise<{ stateRaw: unknown, storageRaw: unknown }>}
   */
  async function readChoice() {
    const { stateRaw, storageRaw } = await readChoiceState();
    return { stateRaw, storageRaw };
  }

  /**
   * Start remembering `boardId`. Resolves at the first of: raw write settles, or
   * the local deadline (answer "unknown", raw write still pending and the
   * channel still locked). The returned promise carries its own `seq`; a raw
   * write that settles after the deadline is delivered to `onResult` with the
   * same seq, and never to another call.
   *
   * @param {string} boardId
   * @param {string} [source] any preview source: only "manual" is manual, every
   *   other entry ("auto", "query", "viewState", "binding", "alias") is an
   *   automatic association and is stored as `source: "auto"` so a later
   *   explicit choice or route parameter can still supersede it.
   */
  function rememberChoice(boardId, source = "manual") {
    const callSeq = ++seq;
    const choiceSource = source === "manual" ? "manual" : "auto";
    let settle;
    const promise = new Promise((resolve) => { settle = resolve; });
    promise.seq = callSeq;
    // Snapshot the identity at call time: a rebind() during this write must not
    // move where it lands or which channel answers for it.
    const callIdentity = identity;
    const callChannelName = channelNameOf(callIdentity);
    const callScope = scopeFor(callChannelName);
    const callChannel = channelFor(callIdentity);
    const callBound = timeoutForChannel(callChannelName);
    const base = { seq: callSeq, boardId, source: choiceSource, channel: callChannelName };

    if (disposed || !isSafePreviewBoardId(boardId)) {
      settle({ ...base, level: "none", pending: false, blocked: false, busy: false, failure: "retryable", retryable: true });
      return promise;
    }
    if (!callScope) {
      settle({ ...base, level: "none", pending: false, blocked: false, busy: false, unavailable: true, failure: "unavailable", retryable: false });
      return promise;
    }
    if (callChannel.blocked) {
      // The host may still be executing the write that timed out; sending
      // another would only make the outcome less knowable. Reopen to confirm.
      settle({ ...base, level: "unknown", pending: false, blocked: true, busy: false, failure: "blocked", retryable: false });
      return promise;
    }
    if (callChannel.busy) {
      // No queue: display the newer choice, report it unconfirmed, send nothing.
      settle({ ...base, level: "unknown", pending: false, blocked: false, busy: true, failure: "busy", retryable: true });
      return promise;
    }

    callChannel.busy = true;
    let returned = false;
    let rawSettled = false;
    const entry = { timer: 0, cancel: null };

    const finish = (outcome, fromRaw) => {
      if (disposed) return;
      if (fromRaw) {
        if (rawSettled) return;
        rawSettled = true;
        clearTimeout(entry.timer);
        timers.delete(entry);
        callChannel.busy = false;
        if (outcome.blocked) callChannel.blocked = true;
      }
      const payload = { ...base, ...outcome };
      if (!returned) {
        returned = true;
        settle(payload);
        return;
      }
      if (!fromRaw) return;
      try {
        onResult(payload);
      } catch (error) {
        log?.warn?.("[excalidraw] preview choice result listener failed:", error);
      }
    };

    // dispose() ends the public promise instead of leaving it pending forever;
    // the raw write that lands later is dropped by finish()'s disposed check.
    entry.cancel = () => {
      if (returned) return;
      returned = true;
      settle({ ...base, level: "unknown", disposed: true, pending: true, blocked: false, busy: false });
    };
    entry.timer = setTimeout(() => {
      timers.delete(entry);
      finish({ level: "unknown", pending: true, blocked: false, busy: false, timedOut: true, failure: "retryable", retryable: true }, false);
    }, callBound);
    timers.add(entry);

    let pending;
    try {
      pending = callChannelName === "storage"
        ? callScope.set(
          callIdentity.key,
          choiceSource === "auto" ? { boardId, at: Date.now(), source: "auto" } : { boardId, at: Date.now() },
          callOptions(callChannelName),
        )
        : callScope.set(STATE_KEY, boardId, callOptions(callChannelName));
    } catch (error) {
      pending = Promise.reject(error);
    }
    Promise.resolve(pending).then(
      () => finish({
        level: callChannelName === "storage" ? "durable" : "session",
        pending: false,
        blocked: false,
        busy: false,
        failure: null,
        retryable: false,
      }, true),
      (error) => {
        if (isTimeoutError(error)) {
          finish({ level: "unknown", pending: false, blocked: true, busy: false, code: "TIMEOUT", failure: "blocked", retryable: false }, true);
          return;
        }
        const failure = classifyPreviewWriteError(error);
        const status = Number(error?.status ?? error?.statusCode ?? NaN);
        finish({
          level: "none",
          pending: false,
          blocked: false,
          busy: false,
          error: String(error?.message || error),
          failure,
          retryable: failure === "retryable",
          conflict: failure === "conflict",
          status: Number.isFinite(status) ? status : null,
        }, true);
      },
    );
    return promise;
  }

  /**
   * Adopt a newly learned identity. Called when the host-stamped instance id
   * arrives after the startup wait (state → instance key) or when the instance
   * alias recovers the card's `pc` (instance/state → pc key). Once a pc is
   * bound it is never replaced, and an instance identity is never replaced by
   * another instance id. Returns true when the durable key changed.
   *
   * @param {{ pc?: unknown, instanceId?: unknown }} next
   */
  function rebind({ pc: nextPc = null, instanceId: nextInstanceId = null } = {}) {
    if (identity.kind === "pc") return false;
    const next = identityFor({ pc: nextPc, instanceId: nextInstanceId });
    if (next.kind === "pc") {
      identity = next;
      return true;
    }
    if (identity.kind === "state" && next.kind === "instance") {
      identity = next;
      return true;
    }
    return false;
  }

  function dispose() {
    disposed = true;
    for (const entry of [...timers]) {
      clearTimeout(entry.timer);
      timers.delete(entry);
      try {
        entry.cancel?.();
      } catch {
        // a cancel only resolves a pending call; nothing to recover here
      }
    }
  }

  return {
    readChoice,
    readChoiceState,
    rememberChoice,
    rebind,
    dispose,
    get choiceKey() { return identity.key; },
    get channel() { return channelNameOf(identity); },
    get kind() { return identity.kind; },
    get pc() { return identity.pc; },
    isBlocked: () => channelFor(identity).blocked,
  };
}

/**
 * Bounded, best-effort index for the host-stripped-query case.
 *
 * `ui:previewAlias.<instanceId>` → `{ pc, boardId }` where `boardId` is the
 * card's ORIGINAL route board (never a manual pick). On a reopen that lost the
 * whole query, the card looks up its own instance id, recovers its `pc`, and
 * reads the pc key again for the latest manual pick (or falls back to the
 * original route board recorded here).
 *
 * Isolation: only the given instance id's own key is read or written, a record
 * without a strict `pc` is ignored, and nothing else is written — not the pc
 * key, not the legacy per-instance choice key. Every call is bounded by
 * `timeoutMs`; writeAlias never rejects.
 *
 * `readAliasState` separates "definitely no alias" (`{ ok: true, alias: null }`,
 * including an empty record) from "could not tell" (`{ ok: false, alias: null }`:
 * deadline, rejection, throw, no storage or disposed). A caller that is about
 * to write a legacy key MUST use readAliasState: only a definitely-absent alias
 * means the card is not pc-scoped. `readAlias` stays as the alias-or-null view
 * of the same read for callers that do not write.
 *
 * @param {{ storage?: any, timeoutMs?: number, log?: any }} [options]
 */
export function createPreviewAliasIndex({ storage, timeoutMs = 1000, log = console } = {}) {
  const scope = isScope(storage) ? storage : null;
  const timers = new Set();
  let disposed = false;

  const onError = (phase) => (error) => {
    if (isTimeoutError(error)) return;
    log?.warn?.(`[excalidraw] preview alias ${phase} failed:`, error?.message || error);
  };

  /**
   * @param {unknown} instanceId
   * @returns {Promise<{ ok: boolean, alias: { pc: string, boardId: string | null } | null, reason?: string }>}
   */
  async function readAliasState(instanceId) {
    const key = previewAliasKey(instanceId);
    // No usable instance id: there is no alias key this card could own.
    if (!key) return { ok: true, alias: null };
    if (disposed) return { ok: false, alias: null, reason: "disposed" };
    if (!scope) return { ok: false, alias: null, reason: "unavailable" };
    const read = await armBoundedCall(
      timers,
      timeoutMs,
      () => scope.get(key, { timeoutMs }),
      onError("read"),
    );
    if (!read.ok) return { ok: false, alias: null, reason: "read-failed" };
    return { ok: true, alias: previewAliasRecord(read.value) };
  }

  /**
   * Alias or null view of readAliasState (kept for compatibility).
   * @param {unknown} instanceId
   * @returns {Promise<{ pc: string, boardId: string | null } | null>}
   */
  async function readAlias(instanceId) {
    const state = await readAliasState(instanceId);
    return state.ok ? state.alias : null;
  }

  /**
   * @param {unknown} instanceId
   * @param {{ pc?: unknown, boardId?: unknown }} record
   * @returns {Promise<{ ok: boolean, timedOut?: boolean, reason?: string }>}
   */
  async function writeAlias(instanceId, { pc: rawPc = null, boardId = null } = {}) {
    const key = previewAliasKey(instanceId);
    const pc = normalizePreviewPc(rawPc);
    if (disposed) return { ok: false, reason: "disposed" };
    if (!key || !pc) return { ok: false, reason: "invalid" };
    if (!scope) return { ok: false, reason: "unavailable" };
    const record = { pc, boardId: isSafePreviewBoardId(boardId) ? boardId : null };
    const write = await armBoundedCall(
      timers,
      timeoutMs,
      () => scope.set(key, record, { timeoutMs }),
      onError("write"),
    );
    return write.ok ? { ok: true } : { ok: false, timedOut: true };
  }

  function dispose() {
    disposed = true;
    for (const entry of [...timers]) {
      clearTimeout(entry.timer);
      timers.delete(entry);
      try {
        entry.cancel?.();
      } catch {
        // a cancel only resolves a pending call; nothing to recover here
      }
    }
  }

  return { readAlias, readAliasState, writeAlias, dispose };
}
