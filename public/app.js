(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  // Outside Prolific (local testing) a random TEST_ id is used so test data is easy to filter out.
  const pid = params.get('PROLIFIC_PID') || 'TEST_' + Math.random().toString(36).slice(2, 10);
  const studyId = params.get('STUDY_ID') || '';
  const sessionId = params.get('SESSION_ID') || '';

  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');

  const state = {
    scans: [],      // scans still to annotate
    offset: 0,      // scans already finished in an earlier visit
    total: 0,
    index: 0,
    slice: 0,
    images: [],
    annotations: [], // shapes in image pixel coordinates, each tagged with its slice index
    drawing: null,
    moving: null,    // { ann, from, start } while a circle or box is being dragged
    history: [],     // undo stack: { kind: 'add' | 'move' | 'clear', ... }
    tool: 'brush',
    color: '#ff3b30',
    size: 3,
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

  // ---------- Scan loading & rendering ----------

  function imageReady(img) {
    if (img.complete && img.naturalWidth) return Promise.resolve();
    return new Promise((resolve, reject) => {
      img.addEventListener('load', resolve, { once: true });
      img.addEventListener('error', reject, { once: true });
    });
  }

  async function loadScan() {
    const scan = state.scans[state.index];
    state.annotations = [];
    state.drawing = null;
    state.moving = null;
    state.history = [];
    state.images = scan.slices.map((src) => {
      const img = new Image();
      img.src = src;
      return img;
    });
    state.slice = Math.floor(scan.slices.length / 2);

    $('progress').textContent = `Scan ${state.offset + state.index + 1} of ${state.total}`;
    $('no-tumor').checked = false;
    document.querySelectorAll('input[name=confidence]').forEach((r) => (r.checked = false));
    $('task-error').textContent = '';
    $('btn-next').disabled = false;
    $('slice').max = scan.slices.length - 1;
    $('slice-nav').style.display = scan.slices.length > 1 ? '' : 'none';

    try {
      const img = state.images[state.slice];
      await imageReady(img);
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      fitCanvas();
    } catch {
      $('task-error').textContent = 'Could not load this scan. Please refresh the page.';
    }
    state.scanStart = performance.now();
    render();
  }

  // Scale the canvas up (or down) to fill the viewer; marks are still stored in image pixels.
  function fitCanvas() {
    const maxW = canvas.parentElement.clientWidth;
    const maxH = window.innerHeight * 0.72;
    const scale = Math.min(maxW / canvas.width, maxH / canvas.height);
    canvas.style.width = `${Math.floor(canvas.width * scale)}px`;
    canvas.style.height = `${Math.floor(canvas.height * scale)}px`;
  }
  window.addEventListener('resize', () => state.images.length && fitCanvas());

  function drawShape(a) {
    ctx.save();
    ctx.strokeStyle = a.color;
    ctx.lineWidth = a.size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    if (a.type === 'freehand') {
      a.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      if (a.points.length === 1) ctx.lineTo(a.points[0][0] + 0.01, a.points[0][1]);
    } else if (a.type === 'circle') {
      ctx.arc(a.cx, a.cy, a.r, 0, Math.PI * 2);
    } else if (a.type === 'rect') {
      ctx.rect(a.x, a.y, a.w, a.h);
    }
    ctx.stroke();
    ctx.restore();
  }

  function render() {
    const img = state.images[state.slice];
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (img && img.complete && img.naturalWidth) {
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    } else if (img) {
      const slice = state.slice;
      imageReady(img).then(() => state.slice === slice && render()).catch(() => {});
    }
    for (const a of state.annotations) if (a.slice === state.slice) drawShape(a);
    if (state.drawing) drawShape(state.drawing);

    $('slice').value = state.slice;
    $('slice-label').textContent = `Slice ${state.slice + 1} / ${state.images.length}`;
    const marked = [...new Set(state.annotations.map((a) => a.slice + 1))].sort((a, b) => a - b);
    if (state.images.length === 1) $('marked-slices').textContent = '';
    else $('marked-slices').textContent = marked.length ? `Marks on slice(s): ${marked.join(', ')}` : 'No marks yet.';
  }

  function setSlice(i) {
    const next = Math.max(0, Math.min(state.images.length - 1, i));
    if (next === state.slice) return;
    finishMove();
    state.slice = next;
    state.drawing = null;
    render();
  }

  $('slice').addEventListener('input', (e) => setSlice(+e.target.value));
  $('prev-slice').onclick = () => setSlice(state.slice - 1);
  $('next-slice').onclick = () => setSlice(state.slice + 1);
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      setSlice(state.slice + Math.sign(e.deltaY));
    },
    { passive: false }
  );
  document.addEventListener('keydown', (e) => {
    if (!$('screen-task').classList.contains('active') || e.target.tagName === 'INPUT') return;
    if (e.key === 'ArrowUp') setSlice(state.slice - 1);
    else if (e.key === 'ArrowDown') setSlice(state.slice + 1);
    else return;
    e.preventDefault();
  });

  // ---------- Drawing ----------

  const round = (v) => Math.round(v * 10) / 10;

  function toImage(e) {
    const r = canvas.getBoundingClientRect();
    return [round(((e.clientX - r.left) * canvas.width) / r.width), round(((e.clientY - r.top) * canvas.height) / r.height)];
  }

  // Topmost circle or box on the current slice under (x, y), with a few screen pixels of slack.
  function hitTest(x, y) {
    const tol = (6 * canvas.width) / canvas.getBoundingClientRect().width;
    for (let i = state.annotations.length - 1; i >= 0; i--) {
      const a = state.annotations[i];
      if (a.slice !== state.slice) continue;
      if (a.type === 'circle' && Math.hypot(x - a.cx, y - a.cy) <= a.r + tol) return a;
      if (a.type === 'rect' && x >= a.x - tol && x <= a.x + a.w + tol && y >= a.y - tol && y <= a.y + a.h + tol) return a;
    }
    return null;
  }

  const position = (a) => (a.type === 'circle' ? { cx: a.cx, cy: a.cy } : { x: a.x, y: a.y });

  function finishMove() {
    const m = state.moving;
    if (!m) return;
    state.moving = null;
    canvas.style.cursor = '';
    const to = position(m.ann);
    if (Object.keys(to).some((k) => to[k] !== m.from[k])) state.history.push({ kind: 'move', ann: m.ann, from: m.from });
    render();
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    const [x, y] = toImage(e);
    // With the Circle or Box tool, pressing on an existing circle or box drags it instead of drawing.
    const hit = state.tool !== 'brush' && hitTest(x, y);
    if (hit) {
      state.moving = { ann: hit, from: position(hit), start: [x, y] };
      canvas.style.cursor = 'grabbing';
      return;
    }
    $('no-tumor').checked = false;
    const base = { slice: state.slice, color: state.color, size: state.size, t: Math.round(performance.now() - state.scanStart) };
    if (state.tool === 'brush') state.drawing = { type: 'freehand', points: [[x, y]], ...base };
    else if (state.tool === 'circle') state.drawing = { type: 'circle', cx: x, cy: y, r: 0, ...base };
    else state.drawing = { type: 'rect', x, y, w: 0, h: 0, ...base, _sx: x, _sy: y };
    render();
  });

  canvas.addEventListener('pointermove', (e) => {
    const [x, y] = toImage(e);
    const m = state.moving;
    if (m) {
      const [dx, dy] = [x - m.start[0], y - m.start[1]];
      if (m.ann.type === 'circle') Object.assign(m.ann, { cx: round(m.from.cx + dx), cy: round(m.from.cy + dy) });
      else Object.assign(m.ann, { x: round(m.from.x + dx), y: round(m.from.y + dy) });
      render();
      return;
    }
    const d = state.drawing;
    if (!d) {
      canvas.style.cursor = state.tool !== 'brush' && hitTest(x, y) ? 'move' : '';
      return;
    }
    if (d.type === 'freehand') d.points.push([x, y]);
    else if (d.type === 'circle') d.r = round(Math.hypot(x - d.cx, y - d.cy));
    else {
      d.x = Math.min(d._sx, x);
      d.y = Math.min(d._sy, y);
      d.w = round(Math.abs(x - d._sx));
      d.h = round(Math.abs(y - d._sy));
    }
    render();
  });

  function endStroke() {
    if (state.moving) return finishMove();
    const d = state.drawing;
    if (!d) return;
    state.drawing = null;
    delete d._sx;
    delete d._sy;
    const big = d.type === 'freehand' || (d.type === 'circle' ? d.r >= 2 : d.w >= 2 && d.h >= 2);
    if (big) {
      state.annotations.push(d);
      state.history.push({ kind: 'add', ann: d });
    }
    render();
  }
  canvas.addEventListener('pointerup', endStroke);
  canvas.addEventListener('pointercancel', endStroke);

  document.querySelectorAll('.tool').forEach((b) =>
    b.addEventListener('click', () => {
      state.tool = b.dataset.tool;
      document.querySelectorAll('.tool').forEach((t) => t.classList.toggle('active', t === b));
    })
  );

  function setColor(c, activeEl) {
    state.color = c;
    document.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s === activeEl));
  }
  document.querySelectorAll('.swatch').forEach((s) => s.addEventListener('click', () => setColor(s.dataset.color, s)));
  $('color-custom').addEventListener('input', (e) => setColor(e.target.value, null));
  $('size').addEventListener('input', (e) => (state.size = +e.target.value));

  // Undo reverses the last add, move or clear, and jumps to the slice it happened on.
  $('btn-undo').onclick = () => {
    const op = state.history.pop();
    if (!op) return;
    if (op.kind === 'add') state.annotations = state.annotations.filter((a) => a !== op.ann);
    else if (op.kind === 'move') Object.assign(op.ann, op.from);
    else if (op.kind === 'clear') state.annotations.push(...op.removed);
    state.slice = op.kind === 'clear' ? op.slice : op.ann.slice;
    render();
  };
  $('btn-clear').onclick = () => {
    const removed = state.annotations.filter((a) => a.slice === state.slice);
    if (!removed.length) return;
    state.annotations = state.annotations.filter((a) => a.slice !== state.slice);
    state.history.push({ kind: 'clear', removed, slice: state.slice });
    render();
  };

  $('no-tumor').addEventListener('change', (e) => {
    if (!e.target.checked || !state.annotations.length) return;
    if (confirm('This will remove all marks you made on this image. Continue?')) {
      state.annotations = [];
      state.history = [];
      render();
    } else {
      e.target.checked = false;
    }
  });

  // ---------- Submit ----------

  $('btn-next').onclick = async () => {
    const err = (m) => ($('task-error').textContent = m);
    const noTumor = $('no-tumor').checked;
    const conf = document.querySelector('input[name=confidence]:checked');
    if (!noTumor && !state.annotations.length) return err('Please mark the tumor, or tick “I don’t see a tumor”.');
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
        annotations: noTumor ? [] : state.annotations,
        imageWidth: canvas.width,
        imageHeight: canvas.height,
        numSlices: scan.slices.length,
        timeSpentMs: Math.round(performance.now() - state.scanStart),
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
