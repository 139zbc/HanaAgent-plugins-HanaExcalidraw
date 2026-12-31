/**
 * Who wrote a board, when the writer is an agent.
 *
 * A board's `hana.updatedBy` only says `agent` or `user`, and the host does not
 * hand an App the calling agent's display name in the tool context. The name has
 * to be asked for through the host's own Agent directory.
 *
 * 1.4.13 first tried to read `agents/<id>/config.yaml` off disk next to the
 * session path. That works in a plain Node process and is refused outright in
 * the real host: an App child runs under the Node permission model with
 * fs-read limited to its install directory and its own data directory, so the
 * read always failed with ERR_ACCESS_DENIED and every board fell back to "AI".
 * The failure was silent by design, which is why it survived 601 green tests.
 *
 * So the name comes from `sdk.agents.list({ scope: "all" })`, the host's own
 * projection, matched by the Agent id taken from the calling session path.
 * Every failure here is still silent: an unavailable directory only means the
 * writer stays anonymous, never that a write fails.
 */

const MAX_AGENT_NAME = 60;

/** One line, printable, bounded. Returns null for anything that is not a name. */
export function cleanAgentName(value) {
  if (typeof value !== "string") return null;
  const name = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return name ? name.slice(0, MAX_AGENT_NAME) : null;
}

/**
 * The Agent id a session path belongs to, or null when it has another shape.
 *
 * The host derives the id as the first path segment below its agents directory
 * (`agents/<id>/…`), so every session layout it writes resolves the same way:
 * `sessions/`, `subagent-sessions/`, `phone/sessions/`, `workflow-sessions/` and
 * any later one. Matching a fixed list of directory names instead would silently
 * fall back to "AI" for every layout added after this code was written.
 *
 * The last `/agents/` wins, because a path may contain that word earlier without
 * naming an Agent directory. The id must be a plain segment, never a traversal.
 */
export function agentIdFromSessionPath(sessionPath) {
  if (typeof sessionPath !== "string" || !sessionPath) return null;
  const normalized = sessionPath.replace(/\\/g, "/");
  const marker = normalized.lastIndexOf("/agents/");
  if (marker < 0) return null;
  const rest = normalized.slice(marker + "/agents/".length);
  const segments = rest.split("/");
  const id = segments[0];
  // An Agent directory has a real entry below it; `.../agents/<id>` and
  // `.../agents/<id>/` name the directory itself, not a session inside it.
  if (!id || !segments[1]) return null;
  if (id === "." || id === "..") return null;
  return id;
}

/**
 * The display name of the agent behind one tool invocation, or null.
 *
 * A host that supplies `context.agentName` directly wins; otherwise the calling
 * session's Agent is looked up in the host directory. Never throws, and never
 * touches the filesystem.
 */
export async function resolveAgentName(sdk, context) {
  const direct = cleanAgentName(context?.agentName);
  if (direct) return direct;
  // The host names the Agent directly on some channels (isolated-environment tools);
  // otherwise the id comes from the calling session's own path.
  const agentId =
    (typeof context?.agentId === "string" && context.agentId.trim() ? context.agentId.trim() : null) ??
    agentIdFromSessionPath(context?.sessionPath);
  if (!agentId) return null;
  const list = sdk?.agents?.list;
  if (typeof list !== "function") return null;
  try {
    const result = await list.call(sdk.agents, { scope: "all" });
    const agents = Array.isArray(result?.agents) ? result.agents : [];
    const entry = agents.find((agent) => agent?.id === agentId);
    return cleanAgentName(entry?.name);
  } catch {
    // Missing grant, revoked permission, retired agent, unavailable directory:
    // all of them mean the same thing here — this board stays anonymous.
    return null;
  }
}
