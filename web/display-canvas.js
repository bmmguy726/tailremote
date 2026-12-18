const GAP = 6;
const PREVIEW_SIZE = 960;
const clamp = (n) => Math.max(0, Math.min(1, n));

function bounds(display) {
  const { desktopX: x, desktopY: y, desktopWidth: width, desktopHeight: height } = display || {};
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function gapOffset(start, length, origin, size) {
  if (start >= origin + size) return GAP;
  if (start + length <= origin) return -GAP;
  return 0;
}

// The current screen keeps its existing viewer rectangle. All other rectangles
// use the same scale and the desktop's actual monitor arrangement.
export function projectDisplays(displays, active, frame) {
  const origin = bounds(active);
  if (!origin || !frame?.width || !frame?.height) return [];
  const sx = frame.width / origin.width;
  const sy = frame.height / origin.height;
  return displays.flatMap((display) => {
    const rect = bounds(display);
    if (!rect) return [];
    const left = frame.left + (rect.x - origin.x) * sx + gapOffset(rect.x, rect.width, origin.x, origin.width);
    const top = frame.top + (rect.y - origin.y) * sy + gapOffset(rect.y, rect.height, origin.y, origin.height);
    return [{ display, left, top, width: rect.width * sx, height: rect.height * sy }];
  });
}

function inside(rect, x, y) {
  return x >= rect.left && x < rect.left + rect.width &&
         y >= rect.top && y < rect.top + rect.height;
}

// Resolve the next screen even when there is no visible preview (for example,
// an exact-fit video on a phone). Prefer screens that overlap the crossed edge.
export function crossingTarget(displays, active, frame, point) {
  const origin = bounds(active);
  if (!origin || !frame) return null;
  const rows = projectDisplays(displays.filter((d) => d.id !== active.id), active, frame);
  const clientX = point.clientX ?? frame.left + point.x * frame.width;
  const clientY = point.clientY ?? frame.top + point.y * frame.height;
  if (!point.relative) {
    const hit = !inside(frame, clientX, clientY) && rows.find((row) => inside(row, clientX, clientY));
    if (hit) return {
      display: hit.display,
      position: { x: clamp((clientX - hit.left) / hit.width), y: clamp((clientY - hit.top) / hit.height) },
    };
    if (!point.edge) return null;
  }
  const dx = point.x < 0 ? point.x : point.x > 1 ? point.x - 1 : 0;
  const dy = point.y < 0 ? point.y : point.y > 1 ? point.y - 1 : 0;
  if (!dx && !dy) return null;
  const horizontal = Math.abs(dx * frame.width) >= Math.abs(dy * frame.height);
  const direction = Math.sign(horizontal ? dx : dy);
  const axis = horizontal ? 'x' : 'y';
  const orth = horizontal ? 'y' : 'x';
  const size = horizontal ? 'width' : 'height';
  const span = horizontal ? 'height' : 'width';
  const edge = origin[axis] + (direction > 0 ? origin[size] : 0);
  const orthPoint = origin[orth] + clamp(point[orth]) * origin[span];
  const desktopPoint = {
    x: origin.x + point.x * origin.width,
    y: origin.y + point.y * origin.height,
  };
  const candidates = rows.flatMap(({ display }) => {
    const rect = bounds(display);
    const nearEdge = rect[axis] + (direction < 0 ? rect[size] : 0);
    const distance = (nearEdge - edge) * direction;
    if (distance < -1) return [];
    const crossDistance = Math.max(0, rect[orth] - orthPoint, orthPoint - (rect[orth] + rect[span]));
    return [{ display, rect, distance, crossDistance }];
  });
  candidates.sort((a, b) => a.crossDistance - b.crossDistance || a.distance - b.distance);
  const next = candidates[0];
  if (!next) return null;
  return {
    display: next.display,
    position: {
      x: clamp((desktopPoint.x - next.rect.x) / next.rect.width),
      y: clamp((desktopPoint.y - next.rect.y) / next.rect.height),
    },
  };
}

function signature(display) {
  return [display.pixelWidth, display.pixelHeight, display.desktopWidth, display.desktopHeight].join(':');
}

export function installDisplayCanvas({ stage, layer, video, zoom, getHost, getDisplay, canNavigate, onSelect, onPosition }) {
  const previews = new Map();
  const requested = new Map();
  let active = null;
  let pending = null;
  let navigating = null;
  let absoluteArmed = true;
  let firstFrame = false;
  let batch = null;
  let generation = 0;

  function displays() {
    const list = getHost()?.displays || [];
    const result = list.map((d) => d.id === active?.id ? active : d);
    if (active && !result.some((d) => d.id === active.id)) result.push(active);
    return result;
  }

  function removePreview(id) {
    const old = previews.get(id);
    if (!old) return;
    old.element.remove();
    if (old.url) URL.revokeObjectURL(old.url);
    previews.delete(id);
  }

  function remember(display, element, url) {
    removePreview(display.id);
    element.hidden = true;
    layer.append(element);
    previews.set(display.id, { element, url, signature: signature(display) });
    render();
  }

  function render() {
    const frame = zoom.frame;
    const viewport = zoom.viewport;
    const rects = frame && active ? projectDisplays(displays(), active, frame) : [];
    const coordinates = new Map(rects.map((rect) => [rect.display.id, rect]));
    layer.style.transform = 'translate(' + (stage.scrollLeft || 0) + 'px,' + (stage.scrollTop || 0) + 'px)';
    for (const [id, entry] of previews) {
      const rect = coordinates.get(id);
      const visible = Boolean(rect && viewport && (id !== active?.id || pending));
      entry.element.hidden = !visible;
      if (!visible) continue;
      const { style } = entry.element;
      style.left = (rect.left - viewport.left) + 'px';
      style.top = (rect.top - viewport.top) + 'px';
      style.width = rect.width + 'px';
      style.height = rect.height + 'px';
    }
  }

  function rememberLive(display) {
    if (!display || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    const scale = Math.min(1, PREVIEW_SIZE / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    try {
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      remember(display, canvas);
      requested.set(display.id, signature(display));
    } catch {
      // A frame may disappear during a reconnection; retain any previous still.
    }
  }

  function refresh() {
    const list = displays();
    for (const [id, entry] of previews) {
      const display = list.find((d) => d.id === id);
      if (!display || signature(display) !== entry.signature) {
        removePreview(id);
        requested.delete(id);
      }
    }
    for (const [id, capturedSignature] of requested) {
      const display = list.find((d) => d.id === id);
      if (!display || signature(display) !== capturedSignature) requested.delete(id);
    }
    render();
    if (firstFrame) loadPreviews();
  }

  async function loadPreviews() {
    if (batch || !active || !bounds(active)) return;
    const owner = { controller: new AbortController(), generation };
    batch = owner;
    try {
      // Fetch one still at a time, after the active stream has produced a frame.
      // A cached screen is never polled or captured again remotely.
      for (;;) {
        if (batch !== owner || generation !== owner.generation) return;
        const next = displays().find((d) => d.id !== active?.id && bounds(d) && !requested.has(d.id));
        if (!next) return;
        requested.set(next.id, signature(next));
        try {
          const response = await fetch('/api/display-preview?display=' + encodeURIComponent(next.id), {
            method: 'POST', cache: 'no-store', signal: owner.controller.signal,
          });
          const type = response.headers.get('content-type')?.split(';')[0];
          if (!response.ok || (type !== 'image/jpeg' && type !== 'image/png')) continue;
          const blob = await response.blob();
          const live = displays().find((d) => d.id === next.id);
          if (batch !== owner || !live || signature(live) !== signature(next) || previews.has(next.id)) continue;
          const url = URL.createObjectURL(blob);
          const image = document.createElement('img');
          image.alt = '';
          image.src = url;
          remember(next, image, url);
        } catch {
          if (owner.controller.signal.aborted) return;
        }
      }
    } finally {
      if (batch === owner) batch = null;
    }
  }

  function complete(transition) {
    if (pending !== transition) return;
    pending = null;
    navigating = null;
    clearTimeout(transition.timer);
    if (transition.frameCallback != null) video.cancelVideoFrameCallback?.(transition.frameCallback);
    zoom.setPendingSize(null);
    video.classList.remove('canvas-switching');
    render();
    if (transition.position && !transition.ready) onPosition(transition.position, true);
    loadPreviews();
  }

  function cancelTransition() {
    if (!pending) return;
    clearTimeout(pending.timer);
    if (pending.frameCallback != null) video.cancelVideoFrameCallback?.(pending.frameCallback);
    pending = null;
  }

  zoom.onLayoutChange = render;
  stage.addEventListener('scroll', render, { passive: true });

  return {
    get switching() { return pending ? !pending.ready : Boolean(navigating); },
    setActive(display, token) {
      if (pending && active?.id === display?.id && token != null && pending.token !== token) {
        clearTimeout(pending.timer);
        if (pending.frameCallback != null) video.cancelVideoFrameCallback?.(pending.frameCallback);
        pending.token = token;
        pending.ready = false;
        pending.reconnecting = false;
      }
      active = display;
      refresh();
    },
    refresh,
    reset() {
      generation++;
      batch?.controller.abort();
      batch = null;
      cancelTransition();
      navigating = null;
      active = null;
      firstFrame = false;
      requested.clear();
      for (const id of previews.keys()) removePreview(id);
      zoom.setPendingSize(null);
      video.classList.remove('canvas-switching');
      absoluteArmed = true;
    },
    begin(previous, next, token, position) {
      if (!bounds(previous) || !bounds(next)) {
        active = next;
        refresh();
        return;
      }
      if (!pending) rememberLive(previous);
      cancelTransition();
      active = next;
      pending = { token, position };
      absoluteArmed = false;
      video.classList.add('canvas-switching');
      const layout = bounds(next);
      let width = next.pixelWidth || next.width;
      let height = next.pixelHeight || next.height;
      if ((width > height) !== (layout.width > layout.height)) [width, height] = [height, width];
      zoom.setPendingSize({ width, height });
      if (position) onPosition(position, false);
      refresh();
    },
    waitForReconnect(token) {
      if (pending?.token === token) pending.reconnecting = true;
    },
    firstFrame() {
      firstFrame = true;
      if (pending?.reconnecting) complete(pending);
      loadPreviews();
    },
    switched(token) {
      const transition = pending;
      if (transition?.token !== token) return;
      transition.ready = true;
      navigating = null;
      if (transition.position) onPosition(transition.position, true);
      // Keep the new screen's still in view until the existing video track
      // produces a frame following the host's successful display switch.
      if (typeof video.requestVideoFrameCallback === 'function') {
        const expected = bounds(active);
        const onFrame = (_, metadata) => {
          if (pending !== transition) return;
          const width = metadata?.width || video.videoWidth;
          const height = metadata?.height || video.videoHeight;
          // Different-aspect old frames may still be queued in the jitter buffer.
          if (expected && width > 0 && height > 0 && Math.abs(width / height - expected.width / expected.height) > 0.04) {
            transition.frameCallback = video.requestVideoFrameCallback(onFrame);
          } else {
            complete(transition);
          }
        };
        transition.frameCallback = video.requestVideoFrameCallback(onFrame);
        transition.timer = setTimeout(() => complete(transition), 800);
      } else {
        complete(transition);
      }
    },
    navigate(point) {
      if (pending?.ready) return false;
      if (pending || navigating) {
        if (pending?.position && point.relative && zoom.frame) {
          pending.position = {
            x: clamp(pending.position.x + (point.dx || 0) / zoom.frame.width),
            y: clamp(pending.position.y + (point.dy || 0) / zoom.frame.height),
          };
          onPosition(pending.position, false);
        }
        return true;
      }
      const frame = zoom.frame;
      const display = getDisplay();
      if (!display || !frame || !canNavigate()) return false;
      if (!point.relative && !absoluteArmed) {
        if (point.x > 0.02 && point.x < 0.98 && point.y > 0.02 && point.y < 0.98) absoluteArmed = true;
        return false;
      }
      const target = crossingTarget(displays(), display, frame, point);
      if (!target) return false;
      const navigation = {};
      navigating = navigation;
      Promise.resolve(onSelect(target.display, target.position)).finally(() => {
        if (navigating === navigation) navigating = null;
      }).catch(() => {});
      return true;
    },
  };
}
