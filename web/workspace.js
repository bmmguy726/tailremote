const devices = new Map();
const nav = document.querySelector('#computers');
const desktop = document.querySelector('#desktop');
const message = document.querySelector('#message');
const bridges = document.querySelector('#bridges');
const origin = location.origin;
let active = null;
let desired = null;
let changing = false;
let viewer = null;
let retireAck = null;
let discovered = false;

function deviceOrigin(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && url.port === '7443' && url.hostname.endsWith('.ts.net') &&
        !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash)
      return url.origin;
  } catch {}
  return null;
}

function peerURL(device, path) {
  const url = new URL(path, device.origin);
  url.searchParams.set('workspaceParent', origin);
  return url.href;
}

function addDevice(url) {
  const address = deviceOrigin(url);
  if (!address || devices.has(address)) return;
  const button = document.createElement('button');
  button.className = 'computer';
  button.disabled = true;
  button.hidden = true;
  const image = document.createElement('img');
  image.alt = '';
  const label = document.createElement('span');
  label.textContent = new URL(address).hostname.split('.')[0];
  button.append(image, label);
  nav.append(button);
  const bridge = document.createElement('iframe');
  bridge.title = 'Device preview';
  bridge.sandbox = 'allow-scripts allow-same-origin';
  const device = { origin: address, button, image, label, bridge, display: null, ready: false, photo: null, lastStatusAt: 0 };
  devices.set(address, device);
  button.addEventListener('click', () => select(device));
  bridge.src = peerURL(device, '/workspace-peer.html');
  bridges.append(bridge);
}

function rememberPhoto(device, blob) {
  if (!(blob instanceof Blob) || !['image/png', 'image/jpeg'].includes(blob.type) ||
      blob.size > 4 * 1024 * 1024) return;
  if (device.photo) URL.revokeObjectURL(device.photo);
  device.photo = URL.createObjectURL(blob);
  device.image.src = device.photo;
}

function refresh(device) {
  if (device === active || device === desired || !device.bridge.contentWindow) return;
  if (Date.now() - device.lastStatusAt > 90000) {
    device.bridge.src = peerURL(device, '/workspace-peer.html');
    return;
  }
  device.bridge.contentWindow.postMessage({ type: 'workspace-refresh' }, device.origin);
}

function maybeSelect() {
  if (!discovered || active || desired) return;
  const preferred = devices.get(origin);
  if (preferred?.ready) select(preferred);
  else {
    const first = [...devices.values()].find(device => device.ready);
    if (first) select(first);
  }
}

async function retireViewer() {
  if (!viewer || !active) return;
  const old = active;
  const frame = viewer;
  await new Promise(resolve => {
    const timeout = setTimeout(done, 1500);
    function done() {
      clearTimeout(timeout);
      retireAck = null;
      resolve();
    }
    retireAck = done;
    frame.contentWindow?.postMessage({ type: 'workspace-stop' }, old.origin);
  });
  frame.remove();
  viewer = null;
  old.button.removeAttribute('aria-current');
  active = null;
  refresh(old);
}

async function select(device) {
  if (!device.ready) return;
  desired = device;
  if (changing) return;
  changing = true;
  try {
    while (desired && desired !== active) {
      await retireViewer();
      const next = desired;
      if (!next?.ready) break;
      active = next;
      active.button.setAttribute('aria-current', 'true');
      const frame = document.createElement('iframe');
      frame.title = next.label.textContent;
      frame.allow = 'autoplay; clipboard-read; clipboard-write; fullscreen';
      frame.allowFullscreen = true;
      frame.src = peerURL(next, '/display/' + encodeURIComponent(next.display));
      viewer = frame;
      message.hidden = true;
      desktop.append(frame);
    }
  } finally {
    changing = false;
  }
}

window.addEventListener('message', event => {
  const device = devices.get(event.origin);
  if (!device || !event.data) return;
  if (viewer?.contentWindow === event.source && device === active && event.data.type === 'workspace-stopped') {
    if (event.data.blob) rememberPhoto(device, event.data.blob);
    retireAck?.();
    return;
  }
  if (device.bridge.contentWindow !== event.source) return;
  if (event.data.type === 'workspace-status') {
    const wasReady = device.ready;
    device.lastStatusAt = Date.now();
    device.ready = !!event.data.ready && typeof event.data.display === 'string';
    device.display = event.data.display;
    device.button.hidden = !!event.data.sameDevice;
    device.button.disabled = !device.ready;
    if (typeof event.data.name === 'string') device.label.textContent = event.data.name;
    maybeSelect();
    if (device.ready && !wasReady) refresh(device);
  } else if (event.data.type === 'workspace-photo') {
    if (device !== active) rememberPhoto(device, event.data.blob);
  } else if (event.data.type === 'workspace-unavailable') {
    device.lastStatusAt = Date.now();
    device.ready = false;
    device.button.disabled = true;
  }
});

async function discover() {
  try {
    const response = await fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('Host unavailable');
    const status = await response.json();
    if (!status.sameDevice) {
      addDevice(origin);
      const self = devices.get(origin);
      const display = status.displays?.find(d => d.primary) || status.displays?.[0];
      if (self && display && status.screenRecording) {
        self.ready = true;
        self.display = display.id;
        self.button.hidden = false;
        self.button.disabled = false;
        self.label.textContent = status.name || self.label.textContent;
      }
    }
    for (const peer of status.workspacePeers || []) addDevice(peer);
    discovered = true;
    maybeSelect();
    if (!devices.size) message.textContent = 'No other TailRemote computers are online.';
    else setTimeout(() => {
      if (!active && !desired) message.textContent = 'Waiting for an available TailRemote computer…';
    }, 8000);
  } catch {
    if (!devices.size) message.textContent = 'Unable to discover TailRemote computers.';
  }
}
discover();
setInterval(() => {
  if (document.hidden) return;
  discover();
  for (const device of devices.values()) refresh(device);
}, 60000);
window.addEventListener('pagehide', () => {
  for (const device of devices.values()) if (device.photo) URL.revokeObjectURL(device.photo);
});
