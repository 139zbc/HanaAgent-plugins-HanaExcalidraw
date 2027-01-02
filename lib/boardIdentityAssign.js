import { generateExternalId, isSafeBoardIdValue as isSafeBoardId } from "./externalIdentity.js";

/**
 * Identity allocation and retirement for boards that the app did not create.
 *
 * These functions only read the candidates a scan already parsed and the external
 * ledger; they touch no file, no directory index and no lock. `boardStore.js` owns
 * scanning, locking and persistence and calls them in the order its lock rules
 * require. No import back into `boardStore.js` — that would be a cycle.
 */

/**
 * Assign every candidate its stable internal id.
 *
 *  - a valid `hana.id` is authoritative;
 *  - an external file keeps the legacy filename id while it is safe and free;
 *  - a remembered id survives an external rename (and wins over a legacy id);
 *  - anything else (non-ASCII, uppercase, emoji, collisions) gets a generated
 *    safe id from the file identity, never from the title or filename.
 *
 * Explicit duplicate ids are kept as duplicates and surfaced as ambiguous; the
 * mutating/read paths refuse them instead of guessing which file to touch.
 */
export function assignBoardIds(candidates, ledger) {
  let changed = false;
  const explicitUsed = new Set();
  for (const candidate of candidates) {
    if (candidate.explicitId) explicitUsed.add(candidate.explicitId);
  }

  // Reserve every remembered id for its own file before any filename-derived
  // option is considered, so a newly dropped file with an old safe filename can
  // never steal the identity of a file that was renamed away. A remembered id
  // must never override a real explicit `hana.id`.
  const remembered = new Map();
  const rememberedKeys = new Map();
  for (const candidate of candidates) {
    if (candidate.explicitId || !candidate.fileKey) continue;
    const id = ledger.identities[candidate.fileKey];
    if (!isSafeBoardId(id) || explicitUsed.has(id)) continue;
    remembered.set(candidate, id);
    if (!rememberedKeys.has(id)) rememberedKeys.set(id, new Set());
    rememberedKeys.get(id).add(candidate.fileKey);
  }
  const reserved = new Map();
  const used = new Set(explicitUsed);
  // Historical ledger ids and retired ids are never handed to a different file:
  // a replacement dropped at the same name cannot inherit the old page's id.
  for (const id of Object.values(ledger.identities || {})) {
    if (isSafeBoardId(id) && !explicitUsed.has(id)) used.add(id);
  }
  for (const id of Object.keys(ledger.retired || {})) {
    if (isSafeBoardId(id) && !explicitUsed.has(id)) used.add(id);
  }
  for (const [candidate, id] of remembered) {
    if (rememberedKeys.get(id).size === 1) {
      reserved.set(candidate, id);
      used.add(id);
    }
  }

  const ordered = [...candidates].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // Multiple names for the same physical file share one ID. The ambiguous map
  // below then protects both paths from edits until only one name remains.
  const assignedKeys = new Map();
  for (const candidate of ordered) {
    if (candidate.explicitId) {
      candidate.assignedId = candidate.explicitId;
      continue;
    }
    if (candidate.fileKey && assignedKeys.has(candidate.fileKey)) {
      candidate.assignedId = assignedKeys.get(candidate.fileKey);
      continue;
    }
    let id = reserved.get(candidate) || null;
    if (!id && candidate.legacyId && !used.has(candidate.legacyId)) id = candidate.legacyId;
    if (!id) {
      const base = isSafeBoardId(candidate.generatedId)
        ? candidate.generatedId
        : generateExternalId(null, `${candidate.name}:${candidate.fileKey || ""}`);
      id = base;
      let n = 2;
      while (used.has(id)) id = `${base}-${n++}`;
    }
    candidate.assignedId = id;
    if (candidate.fileKey) assignedKeys.set(candidate.fileKey, id);
    used.add(id);
    // Every external file with a trustworthy file identity is recorded, not only
    // legacy-safe names: a generated id must survive a later external rename to
    // a safe filename just as a legacy one does.
    if (candidate.fileKey && ledger.identities[candidate.fileKey] !== id) {
      ledger.identities[candidate.fileKey] = id;
      changed = true;
    }
  }

  const namesById = new Map();
  for (const candidate of candidates) {
    const list = namesById.get(candidate.assignedId) || [];
    list.push(candidate.name);
    namesById.set(candidate.assignedId, list);
  }
  const ambiguous = new Map();
  for (const [id, names] of namesById) {
    if (names.length > 1) ambiguous.set(id, names.slice().sort());
  }
  return { ambiguous, changed };
}

/**
 * Retire ids whose file was removed or replaced by a different file identity.
 * Never retire an id that is still active explicitly or whose file identity was
 * merely renamed — those are the same board, not a replacement.
 */
export function retirePreviousIdentities(ledger, previousIdentities, candidates, memoryRetired) {
  if (!previousIdentities || previousIdentities.size === 0) return false;
  const activeExplicit = new Set();
  const activeFileKeys = new Set();
  for (const candidate of candidates) {
    if (candidate.explicitId) activeExplicit.add(candidate.explicitId);
    if (candidate.fileKey) activeFileKeys.add(candidate.fileKey);
  }
  const byName = new Map(candidates.map((candidate) => [candidate.name, candidate]));
  let changed = false;
  for (const [oldName, old] of previousIdentities) {
    if (!old || !isSafeBoardId(old.id)) continue;
    if (activeExplicit.has(old.id)) continue;
    if (old.fileKey && activeFileKeys.has(old.fileKey)) continue;
    const current = byName.get(oldName);
    const replaced = current && old.fileKey && current.fileKey && old.fileKey !== current.fileKey;
    const removed = !current;
    if (replaced || removed) {
      memoryRetired?.add(old.id);
      if (!Object.hasOwn(ledger.retired, old.id)) {
        ledger.retired[old.id] = 1;
        changed = true;
      }
    }
  }
  return changed;
}

export function mergeRetiredMemory(ledger, memoryRetired) {
  let changed = false;
  for (const id of memoryRetired || []) {
    if (isSafeBoardId(id) && !Object.hasOwn(ledger.retired, id)) {
      ledger.retired[id] = 1;
      changed = true;
    }
  }
  return changed;
}
