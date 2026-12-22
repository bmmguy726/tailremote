const parentOrigin = new URLSearchParams(location.search).get('workspaceParent');
if (window.parent !== window && parentOrigin) {
  let busy = false;
  const post = (message) => window.parent.postMessage(message, parentOrigin);
  async function statusAndPreview(includePreview) {
    if (busy) return;
    busy = true;
    try {
      const response = await fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('Status unavailable');
      const status = await response.json();
      const display = status.displays?.find(d => d.primary) || status.displays?.[0];
      post({ type: 'workspace-status', name: status.name, display: display?.id,
        ready: !!(display && status.screenRecording && !status.sameDevice),
        sameDevice: !!status.sameDevice });
      if (includePreview && display && status.screenRecording && !status.sameDevice) {
        const shot = await fetch('/api/display-preview?display=' + encodeURIComponent(display.id), {
          method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(8000),
        });
        if (shot.ok) {
          const blob = await shot.blob();
          if (['image/png', 'image/jpeg'].includes(blob.type) && blob.size <= 4 * 1024 * 1024)
            post({ type: 'workspace-photo', blob });
        }
      }
    } catch {
      post({ type: 'workspace-unavailable' });
    } finally {
      busy = false;
    }
  }
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== parentOrigin) return;
    if (event.data?.type === 'workspace-refresh') statusAndPreview(true);
  });
  statusAndPreview(false);
}
