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
 * same single chunk — and turns anything larger into a byte stream built from one
 * `JSON.stringify` of the value. Each pull produces at most 64 KiB of UTF-8,
 * never cuts a surrogate pair or a multi-byte sequence, and only produces when
 * the consumer reads (a zero high-water mark: no eager buffering). Cancelling or
 * finishing the stream drops the reference to the text.
 *
 * One stringify means one full JSON string in memory; the bytes are never
 * encoded as one whole Buffer. The chunk boundaries are found on the string and
 * each slice is encoded on its own.
 */

export const JSON_CHUNK_BYTES = 64 * 1024;
/** What Hono's `c.json()` sets; the streamed answer must match it. */
export const JSON_CONTENT_TYPE = "application/json";

const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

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

/**
 * Answer a route with JSON: small payloads keep the old `c.json` path, larger
 * ones become a streamed Response with the same status and content type.
 *
 * The value is stringified once here to size the answer. Small answers are handed
 * to `c.json` unchanged (it stringifies the small value again, which costs
 * nothing at this size); a large text is streamed from the string just built and
 * is never stringified a second time. The UTF-16 length is checked first so a
 * multi-megabyte text skips the byte scan entirely; only a text that is short in
 * code units is measured in bytes, because it may still be over the limit once
 * encoded (CJK text is 3 bytes per unit).
 */
export function respondJson(c, value, status = 200) {
  const text = JSON.stringify(value);
  if (typeof text !== "string") return c.json(value, status);
  const small = text.length <= JSON_CHUNK_BYTES && Buffer.byteLength(text, "utf8") <= JSON_CHUNK_BYTES;
  if (small) return c.json(value, status);
  return jsonStreamResponse(text, status);
}
