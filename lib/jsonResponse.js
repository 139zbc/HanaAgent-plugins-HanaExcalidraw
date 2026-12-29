/**
 * JSON answers that survive the host's App HTTP transport.
 *
 * The host reads a route's response body as "source chunks": whatever the
 * Response stream yields per read. A source chunk above 32 MiB is refused before
 * it is split for transfer (`APP_HTTP_CHUNK_TOO_LARGE` in the host's
 * `app-host/http-stream.ts`), which is what turned every board bigger than that
 * into a bare "Failed to fetch". `c.json()` hands the whole JSON string over as
 * one chunk, so no amount of splitting afterwards could deliver a larger board.
 *
 * `respondJson` keeps small answers on `c.json` — same status, same content type,
 * same single chunk — and turns anything larger into a byte stream where each
 * pull produces at most 64 KiB of UTF-8, never cuts a surrogate pair or a
 * multi-byte sequence, and only produces when the consumer reads (a zero
 * high-water mark: no eager buffering). Cancelling or finishing the stream drops
 * its references.
 *
 * A large value is *not* stringified as a whole. One traversal estimates the
 * JSON size (summing characters, no output allocated); over the limit, a second
 * traversal walks the already-parsed value and yields JSON fragments straight
 * from it, byte-for-byte identical to `JSON.stringify(value)`. The fragments are
 * joined into a bounded buffer and cut with the same `sliceEnd`/`safeCut` used
 * for plain text. `jsonSource` (one stringified text) stays for the rare
 * "short in code units but over the limit in UTF-8 bytes" fallback: strings are
 * escaped into at most 3x, so a value that passes the size estimate can still
 * cross the byte limit, and that text is streamed in chunks.
 */

export const JSON_CHUNK_BYTES = 64 * 1024;
/** What Hono's `c.json()` sets; the streamed answer must match it. */
export const JSON_CONTENT_TYPE = "application/json";

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;
/** Raw string runs are handed to the chunker in pieces so it never holds a huge fragment. */
const FRAGMENT_UNITS = 32 * 1024;

/** A chunk limit below 4 bytes cannot hold the longest single encoded character. */
function chunkLimit(chunkBytes) {
  const n = Math.floor(Number(chunkBytes));
  if (!Number.isFinite(n)) return JSON_CHUNK_BYTES;
  return Math.max(4, n);
}

/**
 * An exclusive end index that does not split a surrogate pair.
 *
 * A cut between the halves of a pair would encode the orphaned high surrogate
 * as U+FFFD and corrupt both the text and the JSON. When the pair starts the
 * slice, both units are kept (4 UTF-8 bytes, within the minimum chunk limit);
 * otherwise the cut moves back before the high surrogate.
 */
function safeCut(text, start, end) {
  if (end >= text.length) return text.length;
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    return end - 1 > start ? end - 1 : end + 1;
  }
  return end;
}

/**
 * Where the next slice ends, in UTF-16 code units.
 *
 * UTF-8 is never shorter than UTF-16, so `limit` code units are a starting
 * guess; a slice that still encodes to more than `limit` bytes is shortened in
 * proportion to the measured byte count and measured again. One extra pass is
 * the common case for CJK text (3 bytes per unit), a few for astral characters.
 */
function sliceEnd(text, start, limit) {
  let end = safeCut(text, start, Math.min(text.length, start + limit));
  let bytes = Buffer.byteLength(text.slice(start, end), "utf8");
  while (bytes > limit) {
    const units = end - start;
    const drop = Math.max(1, Math.ceil(((bytes - limit) * units) / bytes));
    const next = safeCut(text, start, Math.max(start + 1, end - drop));
    if (next <= start || next >= end) break; // unreachable for limit >= 4; keeps the loop finite
    end = next;
    bytes = Buffer.byteLength(text.slice(start, end), "utf8");
  }
  return end;
}

/**
 * Pull-based source of UTF-8 chunks for one already-stringified JSON text.
 *
 * `pull` hands over at most one chunk and remembers the cursor; nothing is
 * encoded before the consumer asks. Reaching the end and cancelling both
 * release the text so a cancelled multi-megabyte response is collectable.
 */
export function jsonSource(text, chunkBytes = JSON_CHUNK_BYTES) {
  const limit = chunkLimit(chunkBytes);
  let pending = String(text);
  let offset = 0;
  let pulls = 0;

  const release = () => {
    pending = null;
    offset = 0;
  };

  const source = {
    pull(controller) {
      pulls += 1;
      if (pending === null || offset >= pending.length) {
        release();
        controller.close();
        return;
      }
      const end = sliceEnd(pending, offset, limit);
      const chunk = Buffer.from(pending.slice(offset, end), "utf8");
      offset = end;
      if (offset >= pending.length) release();
      controller.enqueue(chunk);
    },
    cancel() {
      release();
    },
    get released() {
      return pending === null;
    },
    get pulls() {
      return pulls;
    },
    toStream() {
      // highWaterMark 0: a pull happens only when the consumer reads, so the
      // host's one-chunk-at-a-time reads drive the production of chunks.
      return new ReadableStream(
        {
          pull: (controller) => source.pull(controller),
          cancel: () => source.cancel(),
        },
        { highWaterMark: 0 },
      );
    },
  };
  return source;
}

export function createJsonStream(text, chunkBytes = JSON_CHUNK_BYTES) {
  return jsonSource(text, chunkBytes).toStream();
}

/** Standard Response for a JSON text that is already stringified. */
export function jsonStreamResponse(text, status = 200) {
  return new Response(createJsonStream(text), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE },
  });
}

/* ------------------------------------------------------------------ *
 * Structured output: serialize an already-parsed value, fragment by fragment
 * ------------------------------------------------------------------ */

/** `JSON.stringify` calls `toJSON` with the property key (index as string in arrays). */
function resolveToJSON(value, key) {
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "bigint") &&
    typeof value.toJSON === "function"
  ) {
    return value.toJSON(key);
  }
  return value;
}

/** Numbers follow `Number::toString`; non-finite become `null`, like `JSON.stringify`. */
function jsonNumber(value) {
  return Number.isFinite(value) ? String(value) : "null";
}

/**
 * Estimate the UTF-16 length of `JSON.stringify(value)` without building it.
 *
 * Strings contribute their own length (escapes can only grow the output), keys
 * and punctuation are counted once, numbers use their own decimal length. The
 * result is therefore a lower bound: an estimate over the limit guarantees the
 * real text is over it too, and an estimate at or under it keeps the old path
 * (which stringifies the small value once and streams the text if escaping or
 * multi-byte encoding still pushes it over). Returns -1 when `JSON.stringify`
 * would return `undefined` (undefined/function/symbol at the top level).
 */
function estimateJsonLength(value) {
  const stack = new Set();
  const walk = (v, inArray) => {
    if (v === null) return 4;
    const type = typeof v;
    if (type === "string") return v.length + 2;
    if (type === "number") return Number.isFinite(v) ? String(v).length : 4;
    if (type === "boolean") return v ? 4 : 5;
    if (type === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
    if (type === "undefined" || type === "function" || type === "symbol") return inArray ? 4 : 0;
    if (v instanceof Number) return Number.isFinite(Number(v)) ? String(Number(v)).length : 4;
    if (v instanceof String) return String(v).length + 2;
    if (v instanceof Boolean) return v.valueOf() ? 4 : 5;
    if (stack.has(v)) throw new TypeError("Converting circular structure to JSON");
    stack.add(v);
    try {
      if (Array.isArray(v)) {
        let total = 2;
        for (let i = 0; i < v.length; i++) {
          if (i > 0) total += 1;
          total += walk(resolveToJSON(v[i], String(i)), true);
        }
        return total;
      }
      let total = 2;
      let first = true;
      for (const key of Object.keys(v)) {
        const child = resolveToJSON(v[key], key);
        const childType = typeof child;
        if (child === undefined || childType === "function" || childType === "symbol") continue;
        if (!first) total += 1;
        first = false;
        total += key.length + 2 + 1; // "key":
        total += walk(child, false);
      }
      return total;
    } finally {
      stack.delete(v);
    }
  };
  const top = resolveToJSON(value, "");
  const type = typeof top;
  if (top === undefined || type === "function" || type === "symbol") return -1;
  return walk(top, false);
}

function* rawSlices(text, start, end) {
  for (let index = start; index < end; index += FRAGMENT_UNITS) {
    yield text.slice(index, Math.min(end, index + FRAGMENT_UNITS));
  }
}

/**
 * JSON string literal fragments, escaped exactly like `JSON.stringify`.
 *
 * A long clean string (a data URL is the case that matters) is sliced straight
 * from the source instead of building one escaped copy; only the matched
 * characters are rewritten. Escapes follow the spec: `\" \\ \b \f \n \r \t`,
 * other control codes as lowercase `\u00xx`, lone surrogates as `\udxxx`
 * (well-formed stringify), valid surrogate pairs kept as raw characters.
 */
function* emitJsonString(text) {
  yield '"';
  const special = /["\\\u0000-\u001f\ud800-\udfff]/g;
  let runStart = 0;
  let match;
  while ((match = special.exec(text)) !== null) {
    const index = match.index;
    const code = text.charCodeAt(index);
    if (isHighSurrogate(code)) {
      const next = text.charCodeAt(index + 1);
      if (isLowSurrogate(next)) {
        special.lastIndex = index + 2; // valid pair: keep both raw
        continue;
      }
    }
    if (index > runStart) yield* rawSlices(text, runStart, index);
    if (code === 0x22) yield '\\"';
    else if (code === 0x5c) yield "\\\\";
    else if (code === 0x08) yield "\\b";
    else if (code === 0x09) yield "\\t";
    else if (code === 0x0a) yield "\\n";
    else if (code === 0x0c) yield "\\f";
    else if (code === 0x0d) yield "\\r";
    else yield "\\u" + code.toString(16).padStart(4, "0");
    runStart = index + 1;
  }
  if (runStart < text.length) yield* rawSlices(text, runStart, text.length);
  yield '"';
}

/**
 * JSON fragments for `value`, already resolved past its own `toJSON` at this
 * level. Children go through `resolveToJSON` with their property key, objects
 * skip undefined/function/symbol values, arrays write them as `null`.
 */
function* emitJsonValue(value, inArray) {
  if (value === null) {
    yield "null";
    return;
  }
  const type = typeof value;
  if (type === "string") {
    yield* emitJsonString(value);
    return;
  }
  if (type === "number") {
    yield jsonNumber(value);
    return;
  }
  if (type === "boolean") {
    yield value ? "true" : "false";
    return;
  }
  if (type === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
  if (type === "undefined" || type === "function" || type === "symbol") {
    if (inArray) yield "null";
    return;
  }
  if (value instanceof Number) {
    yield jsonNumber(Number(value));
    return;
  }
  if (value instanceof String) {
    yield* emitJsonString(String(value));
    return;
  }
  if (value instanceof Boolean) {
    yield value.valueOf() ? "true" : "false";
    return;
  }
  if (Array.isArray(value)) {
    yield "[";
    for (let i = 0; i < value.length; i++) {
      if (i > 0) yield ",";
      yield* emitJsonValue(resolveToJSON(value[i], String(i)), true);
    }
    yield "]";
    return;
  }
  yield "{";
  let first = true;
  for (const key of Object.keys(value)) {
    const child = resolveToJSON(value[key], key);
    const childType = typeof child;
    if (child === undefined || childType === "function" || childType === "symbol") continue;
    if (!first) yield ",";
    first = false;
    yield* emitJsonString(key);
    yield ":";
    yield* emitJsonValue(child, false);
  }
  yield "}";
}

/**
 * Pull-based source of UTF-8 chunks for an already-parsed JSON value.
 *
 * The value is never stringified as one string: fragments come from a lazy
 * traversal, sit in a buffer of at most a few fragments, and leave as slices
 * cut by `sliceEnd`/`safeCut` (so ≤ `chunkBytes` UTF-8, never mid-character or
 * mid-surrogate-pair). At most one fragment is pulled per read, and finishing or
 * cancelling drops both buffer and generator references.
 */
export function jsonValueSource(value, chunkBytes = JSON_CHUNK_BYTES) {
  const limit = chunkLimit(chunkBytes);
  let fragments = emitJsonValue(resolveToJSON(value, ""), false);
  let buffer = "";
  let finished = false;
  let released = false;
  let pulls = 0;

  const release = () => {
    buffer = null;
    fragments = null;
    released = true;
  };

  const source = {
    pull(controller) {
      pulls += 1;
      if (released) {
        controller.close();
        return;
      }
      for (;;) {
        if (buffer.length > 0) {
          if (buffer.length >= limit || finished) {
            const end = sliceEnd(buffer, 0, limit);
            const atEnd = end >= buffer.length;
            // The buffer ends on a high surrogate and more fragments are still
            // coming: pull them instead of cutting a pair apart.
            const needsMore =
              !finished && atEnd && isHighSurrogate(buffer.charCodeAt(buffer.length - 1));
            if (!needsMore) {
              const text = buffer.slice(0, end);
              buffer = buffer.slice(end);
              if (buffer.length === 0 && finished) release();
              controller.enqueue(Buffer.from(text, "utf8"));
              return;
            }
          }
        }
        if (!finished) {
          const next = fragments.next();
          if (next.done) {
            finished = true;
            fragments = null;
          } else if (next.value) {
            buffer += next.value;
          }
          continue;
        }
        if (buffer.length === 0) {
          release();
          controller.close();
        }
        return;
      }
    },
    cancel() {
      release();
    },
    get released() {
      return released;
    },
    get pulls() {
      return pulls;
    },
    toStream() {
      return new ReadableStream(
        {
          pull: (controller) => source.pull(controller),
          cancel: () => source.cancel(),
        },
        { highWaterMark: 0 },
      );
    },
  };
  return source;
}

export function createJsonValueStream(value, chunkBytes = JSON_CHUNK_BYTES) {
  return jsonValueSource(value, chunkBytes).toStream();
}

/** Standard Response for an already-parsed JSON value, streamed structurally. */
export function jsonValueStreamResponse(value, status = 200) {
  return new Response(createJsonValueStream(value), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE },
  });
}

/**
 * Answer a route with JSON: small payloads keep the old `c.json` path, larger
 * ones become a streamed Response with the same status and content type.
 *
 * A cheap traversal estimates the JSON length first. At or under the limit the
 * old behaviour stays: one `JSON.stringify` decides the exact UTF-16/UTF-8 size,
 * handing small values to `c.json` and streaming the text only when it is short
 * in code units but over the limit in bytes (escapes / multi-byte text). Over
 * the limit the value is never stringified: the structured stream walks the
 * parsed object and emits the same bytes in ≤64 KiB chunks.
 */
export function respondJson(c, value, status = 200) {
  const estimate = estimateJsonLength(value);
  if (estimate < 0) return c.json(value, status);
  if (estimate > JSON_CHUNK_BYTES) return jsonValueStreamResponse(value, status);
  const text = JSON.stringify(value);
  if (typeof text !== "string") return c.json(value, status);
  const small = text.length <= JSON_CHUNK_BYTES && Buffer.byteLength(text, "utf8") <= JSON_CHUNK_BYTES;
  if (small) return c.json(value, status);
  return jsonStreamResponse(text, status);
}
