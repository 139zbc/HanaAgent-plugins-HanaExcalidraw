import { createHash, randomUUID } from 'node:crypto';
import { compactScene } from './boardFormat.js';
import { summarizeCheck } from './boardCheck.js';
import { translateScope } from './boardScope.js';
import { applyPatch } from './boardPatch.js';
import { commitPatch, isSafeBoardId } from './boardStore.js';
import { previewForChange } from './previewChange.js';
import { resolveAgentName } from './agentIdentity.js';

const stores = new WeakMap();
// Tokens are counted per board and per kind: 8 read tokens plus 8 preview tickets
// per board, 128 in the whole process. At the global bound one token gives way,
// taken from whichever kind holds more, so a flood of read tokens cannot squeeze
// out the preview tickets that are left.
const PER_BOARD_LIMIT = 8, TOTAL_LIMIT = 128, TOKEN_TTL = 300000;
const operationFields = {
  translate: ['scope', 'dx', 'dy'],
  add: ['element'], update: ['id', 'set'], remove: ['id'], move: ['id', 'x', 'y'],
  resize: ['id', 'w', 'h'], reorder: ['id', 'beforeId', 'afterId'], bind: ['id', 'end', 'targetId'],
};
function validateOperations(ops) {
  for (const [opIndex, item] of ops.entries()) {
    if (!item || typeof item.op !== 'string' || !Object.hasOwn(operationFields, item.op))
      throw error('INVALID_OPERATION', 'invalid-operation', '不支持的操作，请核对 op 字段。', { opIndex });
    const unexpected = Object.keys(item).find(key => key !== 'op' && !operationFields[item.op].includes(key));
    if (unexpected) throw error('INVALID_FIELD', 'invalid-field', `${item.op} 不接受字段 ${unexpected}。`, {opIndex});
  }
}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// `code` stays as callers already read it; `reason` is the stable identifier of
// what went wrong, one kebab-case value per failure.
const error = (code, reason, message, extra) => Object.assign(new Error(message), {code, reason, ...extra});
const conflict = (reason, message, ids) => error('REV_CONFLICT', reason, message + '。请重新 board_get 核对，勿强写。', {ids});
const result = (message, details) => ({ content: [{type: 'text', text: `${message}\n${JSON.stringify(details)}`}], details });

// Keep only bounded digests of the selected objects and their binding neighbourhood.
function tokens(sdk) {
  if (!stores.has(sdk)) stores.set(sdk, new Map());
  const cache = stores.get(sdk);
  for (const [key, item] of cache) if (item.expires <= Date.now()) cache.delete(key);
  return cache;
}
// Make room under the global bound by dropping exactly one token: the kind that
// holds more gives up its oldest entry, and on a tie the kind this request is
// adding to does.
function evict(cache, kind) {
  const counts = {read: 0, preview: 0};
  for (const item of cache.values()) counts[item.kind] += 1;
  const victim = counts.read === counts.preview ? kind : counts.read > counts.preview ? 'read' : 'preview';
  for (const [key, item] of cache) if (item.kind === victim) {
    cache.delete(key);
    return;
  }
}
function remember(sdk, board, kind, data) {
  const cache = tokens(sdk);
  const same = [...cache.keys()].filter(key => {
    const item = cache.get(key);
    return item.id === board.id && item.kind === kind;
  });
  if (same.length >= PER_BOARD_LIMIT) cache.delete(same[0]);
  if (cache.size >= TOTAL_LIMIT) evict(cache, kind);
  const key = randomUUID();
  cache.set(key, {kind, id: board.id, rev: board.rev, createdAt: board.createdAt, expires: Date.now()+TOKEN_TTL, ...data});
  return key;
}
// A preview ticket is single-use: taken inside the board queue once the batch has
// passed every check, and put back only when the write never happened.
function take(sdk, key) {
  const cache = tokens(sdk);
  const item = cache.get(key);
  if (!item) return null;
  cache.delete(key);
  return [key, item];
}
// Put a taken ticket back only while it is alive and both bounds still allow it.
function restore(sdk, entry) {
  if (!entry) return;
  const [key, item] = entry, cache = tokens(sdk);
  if (item.expires <= Date.now() || cache.has(key)) return;
  const same = [...cache.keys()].filter(k => {
    const held = cache.get(k);
    return held.id === item.id && held.kind === item.kind;
  });
  if (same.length >= PER_BOARD_LIMIT) return;
  if (cache.size >= TOTAL_LIMIT) evict(cache, item.kind);
  cache.set(key, item);
}
function graph(elements) {
  const byId = new Map(), edges = new Map();
  function link(a, b) {
    if (!b) return;
    if (!edges.has(a)) edges.set(a, new Set());
    if (!edges.has(b)) edges.set(b, new Set());
    edges.get(a).add(b);
    edges.get(b).add(a);
  }
  for (const el of elements) {
    if (el.isDeleted) continue;
    byId.set(el.id, el);
    link(el.id, el.containerId);
    link(el.id, el.startBinding?.elementId);
    link(el.id, el.endBinding?.elementId);
    link(el.id, el.frameId);
    if (Array.isArray(el.boundElements)) for (const ref of el.boundElements) link(el.id, ref?.id);
  }
  // Include both endpoints of an affected arrow, and reverse-only references.
  function signature(id) {
    const ids = new Set([id, ...(edges.get(id) ?? [])]);
    for (const near of [...ids]) for (const other of edges.get(near) ?? []) ids.add(other);
    return digest([...ids].sort().map(key=>[key,byId.get(key)]));
  }
  return {edges, byId, signature};
}
export function partialRead(sdk, board, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 128 || ids.some(id=>typeof id !== 'string' || !id.trim() || id.length>256))
    return result('ids 需为 1 到 128 个非空图元 ID，也可以传 JSON 数组文本。', {ok:false,code:'INVALID_IDS',reason:'invalid-ids'});
  const scene = board.scene.elements, {byId, edges, signature} = graph(scene);
  const wanted = new Set(ids), missingIds = [...wanted].filter(id=>!byId.has(id));
  const owners = new Set([...wanted].map(id=>{
    const el = byId.get(id);
    return el?.type === 'text' && byId.has(el.containerId) ? el.containerId : id;
  }));
  const elements = compactScene(scene.filter(el=>owners.has(el.id) ||
    (el.type==='text' && byId.has(el.containerId) && owners.has(el.containerId))));
  const stamps = new Map(elements.map(el=>[el.id, signature(el.id)]));
  const related = elements.map(({id}) => {
    const original = byId.get(id);
    return {id, ids:[...(edges.get(id) ?? [])],
      ...(original?.groupIds?.length ? {groupIds:original.groupIds} : {}),
      ...(original?.frameId ? {frameId:original.frameId} : {})};
  });
  const readToken = remember(sdk,board,'read',{stamps});
  return result(`局部读取「${board.title}」（${board.id}），仅供 board_patch 使用。请勿将局部列表传给 board_write。`,
    {ok:true, partial:true, boardId:board.id, title:board.title, rev:board.rev, elements, related, missingIds, readToken});
}

function verifyRead(sdk, board, input) {
  const {baseRev, ops, mergeMode, readToken} = input;
  const stale = board.rev !== baseRev;
  if (stale && (mergeMode !== 'safe' || board.rev < baseRev)) throw conflict('rev-changed', '版本已变化');
  if (mergeMode !== 'safe' && readToken === undefined) return false;
  const snap = tokens(sdk).get(readToken);
  if (!snap?.stamps || snap.kind!=='read' || snap.id!==board.id || snap.rev!==baseRev || snap.createdAt!==board.createdAt)
    throw conflict('read-token-unusable', '读取凭据缺失、过期或画板不匹配');
  const {signature} = graph(board.scene.elements);
  for (const [i,op] of ops.entries()) {
    if (mergeMode==='safe' && op?.op!=='update') throw error('UNSAFE_OP','unsafe-op','安全合并仅支持 update。请回读后用严格模式。',{opIndex:i});
    if (op?.op==='add') continue;
    if (!snap.stamps.has(op?.id) || snap.stamps.get(op.id)!==signature(op.id))
      throw Object.assign(conflict('dependency-changed','目标或关联对象已变化，或未包含在局部读取中',[op?.id]),{opIndex:i});
  }
  return stale;
}

export function patchTool(sdk, coerce) {
  return {
    name:'board_patch',
    description:'局部编辑画板。先 board_get 取 rev。按序提交 ops，整批成功或不写入，禁止清空。add 用 element 紧凑图元；translate 用 scope:{kind:group/frame,id} 和相对位移 dx,dy，必须单独严格预演，确认后带 previewToken 提交，不可重发；其余用 id，update 用 set:{label/text/s/bg/fs}，label:null 清除绑定标签，clean:false 不复位，remove 删除，move 用绝对 x,y，resize 用 w,h，reorder 用 beforeId 或 afterId，bind 用 end:start/end 和 targetId（null 解绑）。可选 showPreview：成功落盘且确有变化时附一张只读预览卡，卡上可定位本次改动。失败请回读，勿改用全量覆盖。',
    parameters:{type:'object',additionalProperties:false,required:['boardId','baseRev','ops'],properties:{
      boardId:{type:'string'},baseRev:{type:['integer','string'],description:'读取时的非负版本号，不接受 null'},
      ops:{type:['array','string'],items:{type:'object'},description:'非空操作数组或 JSON 数组文本'},
      dryRun:{type:'boolean',description:'只预演，正式提交请带回 previewToken 并保持 ops 和 baseRev 一致'},
      previewToken:{type:'string'},readToken:{type:'string',description:'board_get 指定 ids 后返回的临时凭据，safe 必填'},
      mergeMode:{type:'string',enum:['strict','safe'],description:'默认 strict，safe 仅用于已局部读取且关联对象均未改变的 update'},
      showPreview:{type:'boolean',description:'默认 false。为 true 时，成功写入且确有变化才附一张只读预览卡，卡片记住本次改动的目标并提供定位；预演、无变化与失败都不出卡'}
    }},
    async execute(input) {
      const {boardId, readToken, previewToken, mergeMode='strict'} = input;
      const baseRev = typeof input.baseRev==='string' && /^\d+$/.test(input.baseRev) ? Number(input.baseRev) : input.baseRev;
      const ops = coerce(input.ops);
      const dryRun = input.dryRun === undefined ? false : input.dryRun;
      const showPreview = input.showPreview === undefined ? false : input.showPreview;
      let currentRev;
      try {
        if (typeof boardId!=='string' || !isSafeBoardId(boardId) || !Number.isSafeInteger(baseRev) || baseRev<0 ||
            !Array.isArray(ops) || !ops.length || typeof dryRun!=='boolean' || typeof showPreview!=='boolean' ||
            !['strict','safe'].includes(mergeMode) ||
            (previewToken!==undefined && (typeof previewToken!=='string' || dryRun)))
          throw error('INVALID_ARGUMENT','invalid-argument','请指定 boardId、非负整数 baseRev、非空 ops 数组和合法的可选参数。');
        validateOperations(ops);
        const scopeIndex = ops.findIndex(item => item.op === 'translate');
        const translating = scopeIndex >= 0;
        if (mergeMode === 'safe') {
          const opIndex = ops.findIndex(item => item.op !== 'update');
          if (opIndex >= 0) throw error('UNSAFE_OP','unsafe-op','安全合并仅支持 update。',{opIndex});
        }
        if (translating && (ops.length !== 1 || readToken !== undefined))
          throw error('INVALID_ARGUMENT','invalid-argument','translate 须单独预演和提交，不使用单图元 readToken。',{opIndex:scopeIndex});
        if (translating && !dryRun && !previewToken)
          throw error('PREVIEW_REQUIRED','preview-required','整体移动请先用 dryRun:true 预演，确认范围后带 previewToken 提交。',{opIndex:0});
        let spent = null, saved;
        try {
          saved = await commitPatch(sdk,boardId,{baseRev,dryRun,verifySource:translating,
            updatedByName:dryRun ? undefined : await resolveAgentName(sdk,input.context),
            transform(board, source) {
              // Scope moves are relative. Bind the ticket to every stored byte,
              // including image resources and metadata outside the element list.
              const stamp = () => translating
                ? digest([baseRev, ops, createHash('sha256').update(source).digest('hex')])
                : digest([baseRev, ops, board.scene.elements]);
              currentRev = board.rev;
              const merged = verifyRead(sdk,board,{baseRev,ops,readToken,mergeMode});
              if (previewToken!==undefined) {
                const prev = tokens(sdk).get(previewToken);
                if (!prev?.preview || prev.kind!=='preview' || prev.id!==boardId || prev.rev!==board.rev || prev.createdAt!==board.createdAt ||
                    prev.preview!==stamp()) throw conflict('preview-token-unusable','预演已失效，请重新预演');
              }
              const patch = translating ? translateScope(board.scene.elements,ops[0]) : applyPatch(board.scene.elements,ops);
              const warning = summarizeCheck(patch.health);
              // Spending the ticket here, inside the board queue and after every
              // check passed, is what makes a concurrent replay lose; the catch
              // below puts it back when the batch was rejected or never landed.
              if (previewToken!==undefined && !dryRun) spent = take(sdk,previewToken);
              return {...patch,merged,warning, ...(dryRun ? {previewToken:remember(sdk,board,'preview',{preview:stamp()})} : {})};
            }});
        } catch(e) {
          restore(sdk,spent);
          throw e;
        }
        if (saved.missing) throw error('BOARD_MISSING','board-missing','画板不存在或已删除，请重新 board_list。');
        const {changedIds,affectedIds,removedIds,merged,warning,previewToken:ticket} = saved.patch;
        const warnings = [warning,saved.notificationFailed && '已保存，刷新通知失败，请回读确认，不要重复提交。'].filter(Boolean);
        const details = {ok:true,boardId,baseRev,previousRev:saved.previousRev,rev:dryRun?currentRev:saved.board.rev,dryRun,previewToken:ticket,
          unchanged:!!saved.unchanged,changedIds,affectedIds,removedIds,merged,warnings,
          ...(translating ? {translation:saved.patch.translation} : {})};
        // A preview card is created only for a change that really landed: a
        // rehearsal writes nothing, an unchanged write is not a change, and a
        // rejected batch never gets here. The card's own record is what tells
        // it which edit it belongs to; a card that could not be prepared is
        // reported as a warning and the patch stays successful — repeating a
        // committed patch to get a card is exactly what must never happen.
        if (showPreview && !dryRun && !saved.unchanged) {
          const shown = await previewForChange(sdk, boardId, {
            rev: saved.board.rev, targetIds: changedIds, linkedIds: affectedIds, removedIds,
          });
          if (shown.card) Object.assign(details, {card: shown.card, cardRoute: shown.card.route, focusSaved: shown.focusSaved});
          if (shown.warning) warnings.push(shown.warning);
        }
        return result(dryRun?'预演完成，未写入':saved.unchanged?'内容未变化，未写入':'局部修改已保存', details);
      } catch(e) {
        const external = /文件已被替换或修改|读取期间画板文件已变化/.test(e.message);
        const code = external ? 'FILE_CHANGED' : (e.code || 'PATCH_FAILED');
        const message = e.syscall ? '文件读写失败，请检查画板目录权限和磁盘空间，先回读确认。' : e.message;
        const reason = external ? 'file-changed' : (e.reason || code.toLowerCase().replaceAll('_','-'));
        // opIndex stays as the engine reports it (zero-based, null for a batch-level
        // fault); opNumber is the same position counted from one. Only a fault with
        // no position at all falls back to the single translate op.
        const opIndex = e.opIndex !== undefined ? e.opIndex : ops?.[0]?.op === 'translate' ? 0 : undefined;
        return result(`${code}：${message} 请核对后再试。`,{ok:false,boardId,code,reason,currentRev,conflict:external || code==='REV_CONFLICT',
          opIndex,opNumber:Number.isInteger(opIndex) ? opIndex+1 : undefined,ids:e.ids});
      }
    }
  };
}
