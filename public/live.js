let stop;
export function stopUpdates() { stop?.(); stop = undefined; }
// A connector heartbeat timestamp changes every few seconds. Only whether the printer is online (seen
// in the last 3 minutes) is shown, so compare that instead of the raw time; otherwise every check-in
// re-rendered the page under the owner while they were reading it.
const visible = value => JSON.stringify(value, (key, v) => key === 'heartbeat' ? Boolean(v && Date.now() - Date.parse(v) < 180000) : v);

const PAUSE_SELECTOR = [
  'dialog[open]',
  '.pc-modal-backdrop',
  'button[data-action]:disabled',
  'button[data-shop]:disabled',
  '#nav-toggle[aria-expanded="true"]',
  '.sidebar.is-open',
  '.action-dropdown-menu:not([hidden])'
].join(',');

// Short polling works across instances and mobile browsers; cancels cleanly on tab switch.
export function watchUpdates(load, initial, changed, milliseconds = 5000, { onStop = null } = {}) {
  stopUpdates();
  let cancelled = false;
  let timer = null;
  let activeAbort = null;
  let inFlight = false;
  let signature = visible(initial);

  const scheduleNext = (delay = milliseconds) => {
    if (cancelled) return;
    clearTimeout(timer);
    timer = setTimeout(tick, delay);
  };

  const tick = async () => {
    if (cancelled || inFlight) return;
    try {
      const paused =
        document.hidden ||
        Boolean(document.querySelector(PAUSE_SELECTOR)) ||
        Boolean(document.activeElement?.matches('input,select,textarea'));
      if (!paused) {
        inFlight = true;
        activeAbort?.abort();
        activeAbort = new AbortController();
        const next = await load(activeAbort.signal);
        if (!cancelled) {
          const value = visible(next);
          if (value !== signature) {
            signature = value;
            await changed(next);
          }
        }
      }
    } catch {
      /* Keep the last known state; AbortError or transient failure ignored. */
    } finally {
      inFlight = false;
      activeAbort = null;
    }
    scheduleNext(milliseconds);
  };

  const onVisible = () => {
    if (!cancelled && !document?.hidden) scheduleNext(120);
  };
  document?.addEventListener?.('visibilitychange', onVisible);

  timer = setTimeout(tick, milliseconds);
  stop = () => {
    cancelled = true;
    clearTimeout(timer);
    activeAbort?.abort();
    document?.removeEventListener?.('visibilitychange', onVisible);
    try { onStop?.(); } catch {}
  };
}
