(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  // Outside Prolific (local testing) a random TEST_ id is used so test data is easy to filter out.
  const pid = params.get('PROLIFIC_PID') || 'TEST_' + Math.random().toString(36).slice(2, 10);
  const studyId = params.get('STUDY_ID') || '';
  const sessionId = params.get('SESSION_ID') || '';

  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const overlay = document.createElement('canvas'); // the marked pixels, drawn over the scan
  const overlayCtx = overlay.getContext('2d');

  const MARK_RGB = [255, 59, 48];
  const MARK_ALPHA = 115; // of 255
  const MAX_HISTORY = 50;

  // What gets saved is a pixel mask: pixel (x, y) is 1 if the participant marked it as tumor.
  //   mask = brush paint  ∪  every circle/box that has no brush paint inside it.
  // A circle/box with brush paint inside becomes a dashed guide and is not counted, so the brush
  // always wins. What is shaded on screen is exactly what is saved.
  const state = {
    scans: [],     // scans still to annotate
    offset: 0,     // scans already finished in an earlier visit
    total: 0,
    index: 0,
    img: null,
    W: 0,
    H: 0,
    paint: null,   // Uint8Array(W * H), 1 = brushed
    shapes: [],    // { type: 'circle', cx, cy, r } | { type: 'rect', x, y, w, h }, image pixel coordinates
    history: [],   // undo snapshots of { paint, shapes }
    tool: 'brush',
    size: 6,       // brush/eraser diameter in image pixels
    drag: null,    // the pointer action in progress
    hover: null,   // pointer position, for the brush cursor
    scanStart: 0,
  };

  function show(name) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === 'screen-' + name));
  }

  function message(title, body) {
    $('msg-title').textContent = title;
    $('msg-body').textContent = body;
    show('message');
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  // ---------- Flow ----------

  async function start() {
    try {
      const r = await api('/api/start', { pid, studyId, sessionId });
      if (r.status === 'completed') {
        return message('Already completed', 'Our records show you have already completed this study. Thank you!');
      }
      state.total = r.scans.length;
      state.offset = r.done.length;
      state.scans = r.scans.filter((s) => !r.done.includes(s.id));
      if (!state.total) return message('Study unavailable', 'No scans are available right now. Please return the study on Prolific.');
      if (!state.scans.length) return finish();
      show(r.done.length ? 'instructions' : 'consent');
    } catch (e) {
      message('Something went wrong', 'Could not start the study (' + e.message + '). Please refresh the page.');
    }
  }

  async function finish() {
    try {
      const r = await api('/api/complete', { pid });
      $('done-link').href = r.redirect;
      show('done');
      setTimeout(() => location.assign(r.redirect), 1500);
    } catch (e) {
      message('Something went wrong', 'Could not record completion (' + e.message + '). Please refresh the page.');
    }
  }

  $('btn-consent').onclick = () => show('instructions');
  $('btn-decline').onclick = () =>
    message('No problem', 'You have chosen not to take part. Please return this study on Prolific.');
  $('btn-begin').onclick = () => {
    show('task');
    loadScan();
  };

  // ---------- Loading ----------

  function imageReady(img) {
    if (img.complete && img.naturalWidth) return Promise.resolve();
    return new Promise((resolve, reject) => {
      img.addEventListener('load', resolve, { once: true });
      img.addEventListener('error', reject, { once: true });
    });
  }

  async function loadScan() {
    const scan = state.scans[state.index];
    Object.assign(state, { shapes: [], history: [], drag: null, paint: null, img: null });

    $('progress').textContent = `Image ${state.offset + state.index + 1} of ${state.total}`;
    $('no-tumor').checked = false;
    document.querySelectorAll('input[name=confidence]').forEach((r) => (r.checked = false));
    $('task-error').textContent = '';
    $('btn-next').disabled = false;

    const img = new Image();
    img.src = scan.slices[0];
    try {
      await imageReady(img);
      state.img = img;
      state.W = overlay.width = img.naturalWidth;
      state.H = overlay.height = img.naturalHeight;
      state.paint = new Uint8Array(state.W * state.H);
      fitCanvas();
    } catch {
      $('task-error').textContent = 'Could not load this image. Please refresh the page.';
    }
    state.scanStart = performance.now();
    render();
  }

  // Size the canvas to fill the viewer, at screen resolution so outlines stay sharp. Everything is
  // drawn and stored in image pixel coordinates; render() maps them onto the canvas.
  function fitCanvas() {
    const maxW = canvas.parentElement.clientWidth;
    const maxH = window.innerHeight * 0.72;
    const scale = Math.min(maxW / state.W, maxH / state.H);
    const w = Math.floor(state.W * scale), h = Math.floor(state.H * scale);
    const dpr = window.devicePixelRatio || 1;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  window.addEventListener('resize', () => state.img && (fitCanvas(), render()));

  // Image pixels per screen pixel, so handles and hit areas feel the same size at any zoom.
  const pxPerScreen = () => state.W / canvas.getBoundingClientRect().width;

  // ---------- Geometry & mask ----------

  const inside = (s, x, y) =>
    s.type === 'circle' ? (x - s.cx) ** 2 + (y - s.cy) ** 2 <= s.r ** 2 : x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + s.h;

  // Calls fn(index) for every pixel whose centre is inside the shape.
  function eachPixelIn(s, fn) {
    const [bx0, by0, bx1, by1] =
      s.type === 'circle' ? [s.cx - s.r, s.cy - s.r, s.cx + s.r, s.cy + s.r] : [s.x, s.y, s.x + s.w, s.y + s.h];
    const x0 = Math.max(0, Math.floor(bx0)), x1 = Math.min(state.W - 1, Math.ceil(bx1));
    const y0 = Math.max(0, Math.floor(by0)), y1 = Math.min(state.H - 1, Math.ceil(by1));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (inside(s, x + 0.5, y + 0.5)) fn(y * state.W + x);
  }

  function hasPaintInside(s) {
    let found = false;
    eachPixelIn(s, (i) => (found = found || state.paint[i] === 1));
    return found;
  }

  function computeMask() {
    const mask = state.paint.slice();
    const counted = state.shapes.map((s) => !hasPaintInside(s));
    state.shapes.forEach((s, k) => counted[k] && eachPixelIn(s, (i) => (mask[i] = 1)));
    return { mask, counted };
  }

  // Run-length encoding, row-major, starting with a run of 0s: [zeros, ones, zeros, ...].
  function encodeRle(mask) {
    const runs = [];
    let current = 0;
    let n = 0;
    for (const v of mask) {
      if (v !== current) {
        runs.push(n);
        n = 0;
        current = v;
      }
      n++;
    }
    runs.push(n);
    return runs;
  }

  function stamp(x, y, value) {
    const r = state.size / 2;
    const x0 = Math.max(0, Math.floor(x - r)), x1 = Math.min(state.W - 1, Math.ceil(x + r));
    const y0 = Math.max(0, Math.floor(y - r)), y1 = Math.min(state.H - 1, Math.ceil(y + r));
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) if ((px + 0.5 - x) ** 2 + (py + 0.5 - y) ** 2 <= r * r) state.paint[py * state.W + px] = value;
    }
  }

  function strokeTo([ax, ay], [bx, by], value) {
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.5));
    for (let i = 1; i <= steps; i++) stamp(ax + ((bx - ax) * i) / steps, ay + ((by - ay) * i) / steps, value);
  }

  const rectCorners = (s) => [
    [s.x, s.y],
    [s.x + s.w, s.y],
    [s.x + s.w, s.y + s.h],
    [s.x, s.y + s.h],
  ];

  // What the pointer is over, topmost shape first: a resize handle, a shape's outline, or its inside.
  function hitShape([x, y], wanted) {
    const tol = 7 * pxPerScreen();
    for (let k = state.shapes.length - 1; k >= 0; k--) {
      const s = state.shapes[k];
      if (s.type === 'circle') {
        const d = Math.hypot(x - s.cx, y - s.cy);
        if (Math.abs(d - s.r) <= tol && (wanted === 'edge' || wanted === 'resize')) return { shape: s, k };
        if (d < s.r && wanted === 'inside') return { shape: s, k };
      } else {
        const corners = rectCorners(s);
        const c = corners.findIndex(([cx, cy]) => Math.hypot(x - cx, y - cy) <= tol);
        if (c >= 0 && wanted === 'resize') return { shape: s, k, corner: c };
        const inOuter = x >= s.x - tol && x <= s.x + s.w + tol && y >= s.y - tol && y <= s.y + s.h + tol;
        const inInner = x > s.x + tol && x < s.x + s.w - tol && y > s.y + tol && y < s.y + s.h - tol;
        if (wanted === 'edge' && inOuter && !inInner) return { shape: s, k };
        if (wanted === 'inside' && inside(s, x, y)) return { shape: s, k };
      }
    }
    return null;
  }

  // ---------- Rendering ----------

  let frame = 0;
  const requestRender = () => frame || (frame = requestAnimationFrame(() => ((frame = 0), render())));

  function render() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!state.img) return;
    const k = canvas.width / state.W;
    ctx.setTransform(k, 0, 0, k, 0, 0); // draw in image pixel coordinates
    ctx.imageSmoothingEnabled = false; // show scan and mask pixels as crisp squares
    ctx.drawImage(state.img, 0, 0);

    const { mask, counted } = computeMask();
    const pixels = overlayCtx.createImageData(state.W, state.H);
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      pixels.data.set(MARK_RGB, i * 4);
      pixels.data[i * 4 + 3] = MARK_ALPHA;
    }
    overlayCtx.putImageData(pixels, 0, 0);
    ctx.drawImage(overlay, 0, 0);

    const px = pxPerScreen();
    const shapeTool = state.tool === 'circle' || state.tool === 'rect';
    state.shapes.forEach((s, k) => {
      ctx.save();
      ctx.beginPath();
      if (s.type === 'circle') ctx.arc(s.cx, s.cy, s.r, 0, Math.PI * 2);
      else ctx.rect(s.x, s.y, s.w, s.h);
      ctx.lineWidth = 2 * px;
      ctx.strokeStyle = `rgb(${MARK_RGB})`;
      if (!counted[k]) {
        // Guide: has brush paint inside, so only the paint counts.
        ctx.setLineDash([6 * px, 4 * px]);
        ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      }
      ctx.stroke();
      if (shapeTool) {
        const handles = s.type === 'circle'
          ? [[s.cx + s.r, s.cy], [s.cx - s.r, s.cy], [s.cx, s.cy + s.r], [s.cx, s.cy - s.r]]
          : rectCorners(s);
        ctx.setLineDash([]);
        ctx.fillStyle = '#fff';
        ctx.lineWidth = 1.5 * px;
        ctx.strokeStyle = `rgb(${MARK_RGB})`;
        for (const [hx, hy] of handles) {
          ctx.fillRect(hx - 4 * px, hy - 4 * px, 8 * px, 8 * px);
          ctx.strokeRect(hx - 4 * px, hy - 4 * px, 8 * px, 8 * px);
        }
      }
      ctx.restore();
    });

    // Brush/eraser outline under the pointer.
    if (state.hover && (state.tool === 'brush' || state.tool === 'eraser')) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(state.hover[0], state.hover[1], state.size / 2, 0, Math.PI * 2);
      ctx.lineWidth = 1.5 * px;
      ctx.strokeStyle = state.tool === 'eraser' ? 'rgba(255,255,255,0.9)' : `rgb(${MARK_RGB})`;
      if (state.tool === 'eraser') ctx.setLineDash([3 * px, 3 * px]);
      ctx.stroke();
      ctx.restore();
    }
  }

  // ---------- Editing ----------

  const snapshot = () => ({ paint: state.paint.slice(), shapes: state.shapes.map((s) => ({ ...s })) });
  function pushHistory(snap) {
    state.history.push(snap);
    if (state.history.length > MAX_HISTORY) state.history.shift();
  }

  const round = (v) => Math.round(v * 10) / 10;

  function toImage(e) {
    const r = canvas.getBoundingClientRect();
    return [((e.clientX - r.left) * state.W) / r.width, ((e.clientY - r.top) * state.H) / r.height];
  }

  function updateCursor(p) {
    let cursor = 'crosshair';
    if (state.tool === 'brush' || state.tool === 'eraser') cursor = 'none';
    if (state.tool === 'eraser' && hitShape(p, 'edge')) cursor = 'pointer';
    if (state.tool === 'circle' || state.tool === 'rect') {
      const h = hitShape(p, 'resize');
      if (h) cursor = h.shape.type === 'circle' ? 'ew-resize' : h.corner % 2 ? 'nesw-resize' : 'nwse-resize';
      else if (hitShape(p, 'inside')) cursor = 'move';
    }
    canvas.style.cursor = cursor;
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !state.paint) return;
    canvas.setPointerCapture(e.pointerId);
    const p = toImage(e);
    const before = snapshot();
    const tool = state.tool;

    if (tool === 'eraser') {
      // Clicking a circle/box outline with the eraser deletes that shape.
      const edge = hitShape(p, 'edge');
      if (edge) {
        state.shapes.splice(edge.k, 1);
        pushHistory(before);
        return render();
      }
    }
    if (tool === 'brush' || tool === 'eraser') {
      const value = tool === 'brush' ? 1 : 0;
      if (value) $('no-tumor').checked = false;
      stamp(p[0], p[1], value);
      state.drag = { kind: 'paint', value, last: p, before };
      return render();
    }

    // Circle / Box tool: resize from a handle, move from inside, otherwise draw a new shape.
    const handle = hitShape(p, 'resize');
    if (handle) {
      const s = handle.shape;
      if (s.type === 'circle') state.drag = { kind: 'resize', shape: s, before };
      else {
        const [ax, ay] = rectCorners(s)[(handle.corner + 2) % 4]; // opposite corner stays put
        state.drag = { kind: 'resize', shape: s, before, anchor: [ax, ay], w0: s.w, h0: s.h };
      }
      return;
    }
    const hit = hitShape(p, 'inside');
    if (hit) {
      state.drag = { kind: 'move', shape: hit.shape, start: p, orig: { ...hit.shape }, before };
      canvas.style.cursor = 'grabbing';
      return;
    }
    $('no-tumor').checked = false;
    const shape = tool === 'circle' ? { type: 'circle', cx: round(p[0]), cy: round(p[1]), r: 0 } : { type: 'rect', x: round(p[0]), y: round(p[1]), w: 0, h: 0 };
    state.shapes.push(shape);
    state.drag = { kind: 'create', shape, start: p, before };
    render();
  });

  canvas.addEventListener('pointermove', (e) => {
    const p = toImage(e);
    state.hover = p;
    const d = state.drag;
    if (!d) {
      updateCursor(p);
      if (state.tool === 'brush' || state.tool === 'eraser') requestRender();
      return;
    }
    const s = d.shape;
    if (d.kind === 'paint') {
      strokeTo(d.last, p, d.value);
      d.last = p;
    } else if (d.kind === 'create') {
      if (s.type === 'circle') s.r = round(Math.hypot(p[0] - s.cx, p[1] - s.cy));
      else {
        const [sx, sy] = d.start;
        Object.assign(s, { x: round(Math.min(sx, p[0])), y: round(Math.min(sy, p[1])), w: round(Math.abs(p[0] - sx)), h: round(Math.abs(p[1] - sy)) });
      }
    } else if (d.kind === 'move') {
      const [dx, dy] = [p[0] - d.start[0], p[1] - d.start[1]];
      if (s.type === 'circle') Object.assign(s, { cx: round(d.orig.cx + dx), cy: round(d.orig.cy + dy) });
      else Object.assign(s, { x: round(d.orig.x + dx), y: round(d.orig.y + dy) });
    } else if (d.kind === 'resize') {
      if (s.type === 'circle') s.r = round(Math.max(2, Math.hypot(p[0] - s.cx, p[1] - s.cy)));
      else {
        // Keep the aspect ratio: scale both sides by the larger of the two stretches.
        const [ax, ay] = d.anchor;
        const scale = Math.max(Math.abs(p[0] - ax) / d.w0, Math.abs(p[1] - ay) / d.h0, 2 / Math.min(d.w0, d.h0));
        const w = d.w0 * scale, h = d.h0 * scale;
        const right = ax <= s.x + 1e-6; // anchor on the left means the box grows to the right
        const down = ay <= s.y + 1e-6;
        Object.assign(s, { w: round(w), h: round(h), x: round(right ? ax : ax - w), y: round(down ? ay : ay - h) });
      }
    }
    requestRender();
  });

  function endDrag() {
    const d = state.drag;
    if (!d) return;
    state.drag = null;
    const s = d.shape;
    if (d.kind === 'create') {
      const big = s.type === 'circle' ? s.r >= 2 : s.w >= 2 && s.h >= 2;
      if (big) pushHistory(d.before);
      else state.shapes = state.shapes.filter((x) => x !== s);
    } else if (d.kind === 'paint') {
      pushHistory(d.before);
    } else if (JSON.stringify(d.before.shapes) !== JSON.stringify(state.shapes)) {
      pushHistory(d.before);
    }
    if (state.hover) updateCursor(state.hover);
    render();
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('pointerleave', () => {
    state.hover = null;
    if (!state.drag) render();
  });

  document.querySelectorAll('.tool').forEach((b) =>
    b.addEventListener('click', () => {
      state.tool = b.dataset.tool;
      document.querySelectorAll('.tool').forEach((t) => t.classList.toggle('active', t === b));
      render();
    })
  );
  $('size').addEventListener('input', (e) => (state.size = +e.target.value));

  function undo() {
    const snap = state.history.pop();
    if (!snap) return;
    state.paint = snap.paint;
    state.shapes = snap.shapes;
    render();
  }
  $('btn-undo').onclick = undo;
  document.addEventListener('keydown', (e) => {
    if ($('screen-task').classList.contains('active') && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undo();
    }
  });

  const hasMarks = () => state.paint && (state.shapes.length > 0 || state.paint.includes(1));

  $('btn-clear').onclick = () => {
    if (!hasMarks()) return;
    pushHistory(snapshot());
    state.paint.fill(0);
    state.shapes = [];
    render();
  };

  $('no-tumor').addEventListener('change', (e) => {
    if (!e.target.checked || !hasMarks()) return;
    if (confirm('This will remove all marks you made on this image. Continue?')) {
      state.paint.fill(0);
      state.shapes = [];
      state.history = [];
      render();
    } else {
      e.target.checked = false;
    }
  });

  // ---------- Submit ----------

  $('btn-next').onclick = async () => {
    const err = (m) => ($('task-error').textContent = m);
    if (!state.paint) return err('This image did not load. Please refresh the page.');
    const noTumor = $('no-tumor').checked;
    const conf = document.querySelector('input[name=confidence]:checked');
    const { mask, counted } = computeMask();
    if (!noTumor && !mask.includes(1)) return err('Please mark the tumor, or tick “I don’t see a tumor”.');
    if (!conf) return err('Please rate your confidence.');

    const scan = state.scans[state.index];
    $('btn-next').disabled = true;
    err('');
    try {
      await api('/api/annotation', {
        pid,
        scanId: scan.id,
        noTumor,
        confidence: +conf.value,
        imageWidth: state.W,
        imageHeight: state.H,
        timeSpentMs: Math.round(performance.now() - state.scanStart),
        mask: encodeRle(noTumor ? new Uint8Array(mask.length) : mask),
        shapes: noTumor ? [] : state.shapes.map((s, k) => ({ ...s, counted: counted[k] })),
      });
    } catch (e) {
      $('btn-next').disabled = false;
      return err('Could not save (' + e.message + '). Check your connection and try again.');
    }

    state.index++;
    if (state.index < state.scans.length) loadScan();
    else finish();
  };

  start();
})();
