// The editor can be in IME composition or a gesture before the first saved draft.
// Poll only its local state. Never keep the incoming scene while the user edits.
export function editing(state) {
  return !!(state?.editingTextElement || state?.cursorButton === 'down' || state?.isResizing ||
    state?.isRotating || state?.resizingElement || state?.newElement || state?.multiElement);
}

export function createRemoteGate(schedule = setTimeout, cancel = clearTimeout) {
  let timer;
  function clear() { cancel(timer); timer = undefined; }
  return {
    clear,
    defer(valid, busy, refresh) {
      clear();
      if (!busy()) return false;
      const resume = () => {
        timer = undefined;
        if (!valid()) return;
        if (busy()) timer = schedule(resume, 150);
        else refresh();
      };
      timer = schedule(resume, 150);
      return true;
    },
  };
}
