// The read-only host offers a single feed. Never call an owner endpoint here.
let watch, pending, away = false;
function stopPolling() {
  clearTimeout(watch);
  pending?.abort();
  pending = null;
}
function retryViewer() {
  stopPolling();
  return poll();
}
function viewerLost() {
  lost();
  if (frame || $('viewerRetry')) return;
  showStart();
  $('startTitle').textContent = 'Waiting for the viewer';
  $('start').querySelector('p').textContent = 'Check that the viewer is running on the host. This page will reconnect.';
  const retry = btn('solid','Retry');
  retry.id = 'viewerRetry';
  retry.onclick = retryViewer;
  $('start').querySelector('.welcomeActions').append(retry);
}
async function poll() {
  clearTimeout(watch);
  if (pending || document.hidden || away) return;
  const request = pending = new AbortController();
  const timeout = setTimeout(() => request.abort(), 9000);
  try {
    const res = await fetch('/api/viewer', {
      credentials:'omit', cache:'no-store', redirect:'error', signal:request.signal
    });
    if (!res.ok) throw Error('Viewer returned HTTP ' + res.status);
    const view = await res.json();
    // A response queued before pagehide must never refill a cleared display.
    if (pending === request && !request.signal.aborted) receive(view);
  } catch (error) {
    if (pending !== request) return;
    console.warn('Viewer refresh failed', error.name);
    viewerLost();
  } finally {
    clearTimeout(timeout);
    if (pending === request) {
      pending = null;
      if (!document.hidden && !away) watch = setTimeout(poll, online ? 1700 : 3500);
    }
  }
}
const currentHost = {
  refresh:retryViewer,
  help() {
    return p('This read-only viewer shows routes, progress and outcomes. Message text, private rooms and agent controls stay on the host.');
  },
  start() {
    document.addEventListener('visibilitychange', () => document.hidden ? stopPolling() : poll());
    window.addEventListener('online', retryViewer);
    window.addEventListener('offline', () => {
      if (away || document.hidden) return;
      stopPolling();
      viewerLost();
      watch = setTimeout(poll, 3500);
    });
    window.addEventListener('pagehide', () => { away = true; stopPolling(); clearDisplay(); });
    window.addEventListener('pageshow', e => { if (away || e.persisted) { away = false; poll(); } });
    poll();
  }
};
