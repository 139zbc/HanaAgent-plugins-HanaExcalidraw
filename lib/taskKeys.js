/**
 * 1.4.1 task-queue keys that the app process and the pages have to agree on.
 *
 * Kept in a module with no Node imports (no `fs`, no `node:crypto`), because the
 * card bundle imports this file too. `lib/boardTasks.js` is the backend queue and
 * pulls in `boardStore.js`; a page must never import that.
 *
 * The wake record is the only thing the queue writes to storage, and it carries
 * nothing but a timestamp and a task id: a task's state lives in the backend's
 * memory only, so a backend restart can never replay an old request (compare the
 * deprecated `ui:renderRequest` / `ui:mermaidRequest` slots, which the pages
 * replayed on mount and which are no longer written by the tools).
 */

/** Written by the backend whenever a page has something to do or a card to refresh. */
export const TASK_WAKE_KEY = "ui:taskWake";
