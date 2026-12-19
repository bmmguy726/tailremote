import test from 'node:test';
import assert from 'node:assert/strict';
import { crossingTarget, installDisplayCanvas, projectDisplays } from '../web/display-canvas.js';

const display = (id, x, y, width, height) => ({
  id, width, height, pixelWidth: width, pixelHeight: height,
  desktopX: x, desktopY: y, desktopWidth: width, desktopHeight: height,
});

const main = display('main', 0, 0, 2560, 1440);
const right = display('right', 2560, 0, 1920, 1080);
const upper = display('upper', 640, -800, 1280, 800);
const displays = [main, right, upper];

test('neighbors use host geometry while the active display keeps its exact rectangle', () => {
  const frame = { left: 5, top: 180, width: 640, height: 360 };
  const [live, east, north] = projectDisplays(displays, main, frame);
  assert.deepEqual(live, { display: main, ...frame });
  assert.deepEqual(east, { display: right, left: 651, top: 180, width: 480, height: 270 });
  assert.deepEqual(north, { display: upper, left: 165, top: -26, width: 320, height: 200 });
});

test('an exact-fit trackpad can cross a display edge even without visible previews', () => {
  const frame = { left: 0, top: 0, width: 800, height: 450 };
  const target = crossingTarget(displays, main, frame, { x: 1.01, y: 0.25, relative: true });
  assert.equal(target.display.id, right.id);
  assert.ok(target.position.x < 0.02);
  assert.ok(Math.abs(target.position.y - 1 / 3) < 1e-9);
  assert.equal(crossingTarget(displays, main, frame, { x: 0.5, y: -0.01, relative: true }).display.id, upper.id);
  assert.equal(crossingTarget(displays, main, frame, { x: -0.01, y: 0.5, relative: true }), null);
  assert.equal(crossingTarget(displays, main, frame, { x: 1, y: 0.5, relative: true }), null);
});

test('hardware navigation enters the visible preview, respects the gap, and supports a full-screen edge', () => {
  const frame = { left: 100, top: 0, width: 400, height: 225 };
  const point = (clientX, clientY, edge = false) => ({
    clientX, clientY, x: (clientX - frame.left) / frame.width, y: clientY / frame.height, edge,
  });
  assert.equal(crossingTarget(displays, main, frame, point(503, 100)), null);
  assert.equal(crossingTarget(displays, main, frame, point(510, 100)).display.id, 'right');
  assert.equal(crossingTarget(displays, main, frame, { ...point(499, 100, true), x: 1.001 }).display.id, 'right');
  const mirrored = display('mirror', 0, 0, 2560, 1440);
  assert.equal(crossingTarget([main, mirrored], main, frame, point(120, 100)), null);
});

test('partially stacked monitors choose the screen alongside the pointer', () => {
  const topRight = display('top', 2560, -480, 1920, 1000);
  const bottomRight = display('bottom', 2560, 520, 1920, 1000);
  const frame = { left: 0, top: 0, width: 640, height: 360 };
  const candidates = [main, topRight, bottomRight];
  assert.equal(crossingTarget(candidates, main, frame, { x: 1.01, y: 0.2, relative: true }).display.id, 'top');
  assert.equal(crossingTarget(candidates, main, frame, { x: 1.01, y: 0.8, relative: true }).display.id, 'bottom');
});

test('inactive displays load once, the last live frame is retained, and switching waits for a new video frame', { timeout: 3000 }, async () => {
  const originalFetch = globalThis.fetch;
  const originalDocument = globalThis.document;
  const calls = [];
  const positions = [];
  const children = [];
  let copies = 0;
  let frameCallback;
  let current = main;
  let previewsLoaded;
  const previewsReady = new Promise((resolve) => { previewsLoaded = resolve; });
  const classes = new Set();
  const stage = { scrollLeft: 0, scrollTop: 0, addEventListener() {} };
  const layer = {
    style: {},
    append(element) {
      children.push(element);
      if (children.length === 2) previewsLoaded();
    },
  };
  const zoom = {
    frame: { left: 0, top: 0, width: 640, height: 360 },
    viewport: { left: 0, top: 0, width: 800, height: 360 },
    setPendingSize() { this.onLayoutChange?.(); },
  };
  const video = {
    readyState: 2, videoWidth: 2560, videoHeight: 1440,
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
    requestVideoFrameCallback(callback) { frameCallback = callback; return 1; },
    cancelVideoFrameCallback() {},
  };
  globalThis.document = {
    createElement(tag) {
      const element = {
        tag, style: {}, remove() { children.splice(children.indexOf(this), 1); },
        getContext() { return { drawImage() { copies++; } }; },
      };
      return element;
    },
  };
  globalThis.fetch = async (url, options) => {
    calls.push([new URL(url, 'https://host').searchParams.get('display'), options.method]);
    return {
      ok: true, headers: new Headers({ 'content-type': 'image/png' }),
      blob: async () => new Blob(['preview'], { type: 'image/png' }),
    };
  };
  const canvas = installDisplayCanvas({
    stage, layer, video, zoom,
    getHost: () => ({ displays }), getDisplay: () => current,
    canNavigate: () => true,
    onSelect(next, position) {
      canvas.begin(current, next, 1, position);
      current = next;
      canvas.setActive(next, 1);
      canvas.switched(1);
    },
    onPosition: (position, notify) => positions.push({ position, notify }),
  });
  try {
    canvas.setActive(main);
    assert.equal(calls.length, 0);
    canvas.firstFrame();
    await previewsReady;
    assert.deepEqual(calls, [['right', 'POST'], ['upper', 'POST']]);
    assert.equal(children.length, 2);
    canvas.refresh();
    canvas.firstFrame();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 2);

    assert.equal(canvas.navigate({ x: 1.01, y: 0.25, relative: true }), true);
    assert.equal(current.id, right.id);
    assert.equal(copies, 1);
    assert.ok(classes.has('canvas-switching'));
    assert.equal(canvas.switching, false, 'pointer input is available immediately after switch acknowledgement');
    assert.equal(positions.at(-1).notify, true);
    frameCallback();
    assert.ok(!classes.has('canvas-switching'));
    assert.equal(children.filter((child) => !child.hidden).length, 2, 'only inactive screens show their stills');
    assert.equal(calls.length, 2, 'switching does not request another snapshot');
  } finally {
    canvas.reset();
    globalThis.fetch = originalFetch;
    globalThis.document = originalDocument;
  }
});
