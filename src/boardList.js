/**
 * One line of facts about a board, shared by the two lists that show boards.
 *
 * The Function Panel and the preview card's picker are separate documents that
 * render the same `/boards/summary` rows. Keeping the wording here is what makes
 * a board read the same in both places; a second copy in the picker drifted into
 * browser-default buttons that looked nothing like the panel's rows.
 */

const TYPE_LABEL = {
  rectangle: "框",
  ellipse: "椭圆",
  diamond: "判定",
  arrow: "箭头",
  line: "线",
  text: "文字",
  freedraw: "手绘",
};

/** At most two kinds in a row's subtitle; the tail was never readable anyway. */
const MAX_SUBTITLE_TYPES = 2;

export function shapeSummary(types = {}) {
  const keys = Object.keys(types);
  if (!keys.length) return "空画板";
  const ranked = keys.sort((a, b) => types[b] - types[a]);
  const head = ranked.slice(0, MAX_SUBTITLE_TYPES).map((k) => `${TYPE_LABEL[k] || k} ${types[k]}`).join(" · ");
  const rest = ranked.length - MAX_SUBTITLE_TYPES;
  return rest > 0 ? `${head} · +${rest}` : head;
}

export function ago(ts) {
  if (!ts) return "";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return `${Math.round(s / 86400)} 天前`;
}

/**
 * The subtitle under a board's title: who last wrote it and when, or why the
 * row cannot be trusted. An agent-written board names the agent that wrote it
 * (`updatedByName`, recorded by the tool that saved the scene); boards written
 * before names were recorded fall back to the old generic 「AI」.
 */
export function boardSubtitle(board) {
  if (board?.unavailable) return "暂不可用 · 上次读取的摘要";
  const agentName = typeof board?.updatedByName === "string" ? board.updatedByName.trim() : "";
  const who = board?.updatedBy === "agent" ? (agentName || "AI") : "我";
  const when = ago(board?.updatedAt);
  return when ? `${who} · ${when}` : who;
}
