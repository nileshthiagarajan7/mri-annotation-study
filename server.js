const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const createStore = require('./store');
const { taskKey } = createStore;
const { validateResponse } = require('./validate');

const IMAGE_EXT = /\.(png|jpe?g|webp|svg)$/i;

// Each subfolder of the scans dir is one scan; its images (sorted naturally) are the slices.
function discoverScans(scansDir) {
  if (!fs.existsSync(scansDir)) return [];
  return fs
    .readdirSync(scansDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const slices = fs
        .readdirSync(path.join(scansDir, d.name))
        .filter((f) => IMAGE_EXT.test(f))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map((f) => `/scans/${encodeURIComponent(d.name)}/${encodeURIComponent(f)}`);
      return { id: d.name, slices };
    })
    .filter((s) => s.slices.length > 0);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const cleanId = (v) => (typeof v === 'string' ? v.trim().slice(0, 128) : '');

function adminAuth(adminPassword) {
  return function requireAdmin(req, res, next) {
    const [scheme, encoded] = (req.headers.authorization || '').split(' ');
    const password =
      scheme === 'Basic' && encoded ? Buffer.from(encoded, 'base64').toString().split(':').slice(1).join(':') : '';
    const a = Buffer.from(password);
    const b = Buffer.from(adminPassword);
    const ok = adminPassword && a.length === b.length && crypto.timingSafeEqual(a, b);
    if (ok) return next();
    res
      .set('WWW-Authenticate', 'Basic realm="admin"')
      .status(401)
      .send(adminPassword ? 'Unauthorized' : 'Set ADMIN_PASSWORD to enable exports');
  };
}

// Summary geometry for each annotation, in image pixel coordinates; z is the 0-based slice index.
function summarize(a) {
  if (a.type === 'freehand' && Array.isArray(a.points) && a.points.length) {
    const xs = a.points.map((p) => p[0]);
    const ys = a.points.map((p) => p[1]);
    const cx = xs.reduce((s, v) => s + v, 0) / xs.length;
    const cy = ys.reduce((s, v) => s + v, 0) / ys.length;
    return { cx, cy, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  }
  if (a.type === 'circle') return { cx: a.cx, cy: a.cy, x0: a.cx - a.r, y0: a.cy - a.r, x1: a.cx + a.r, y1: a.cy + a.r };
  if (a.type === 'rect') return { cx: a.x + a.w / 2, cy: a.y + a.h / 2, x0: a.x, y0: a.y, x1: a.x + a.w, y1: a.y + a.h };
  return {};
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString() : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function createApp({
  store,
  scans,
  completionCode = 'REPLACE_ME',
  adminPassword = '',
  scansPerParticipant = 5,
  reservationMs = 120 * 60 * 1000,
}) {
  const scansById = Object.fromEntries(scans.map((s) => [s.id, s]));

  // Each participant gets one slice from each of up to `scansPerParticipant` scans. Slices are handed
  // out least-covered first (see store.coverage), so every slice of a scan gets one person before any
  // slice gets a second. Scans whose least-covered slice is least covered go first. Ties are random.
  function chooseTasks(coverage) {
    const options = shuffle(scans).map((scan) => {
      const counts = scan.slices.map((_, z) => coverage[taskKey(scan.id, z)] || 0);
      const min = Math.min(...counts);
      const total = counts.reduce((a, b) => a + b, 0);
      const candidates = counts.flatMap((n, z) => (n === min ? [z] : []));
      return { scanId: scan.id, min, total, slice: candidates[crypto.randomInt(candidates.length)] };
    });
    options.sort((a, b) => a.min - b.min || a.total - b.total);
    return shuffle(options.slice(0, scansPerParticipant).map(({ scanId, slice }) => ({ scanId, slice })));
  }

  const taskFor = (p, scanId) => p.tasks.find((t) => t.scanId === scanId && scansById[scanId]?.slices[t.slice]);

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.post('/api/start', async (req, res) => {
    const pid = cleanId(req.body.pid);
    if (!pid) return res.status(400).json({ error: 'Missing participant ID' });

    let p = await store.getParticipant(pid);
    if (p?.completed_at) return res.json({ status: 'completed' });
    if (!p) {
      await store.createParticipant(
        {
          pid,
          study_id: cleanId(req.body.studyId),
          session_id: cleanId(req.body.sessionId),
          user_agent: (req.headers['user-agent'] || '').slice(0, 512),
        },
        chooseTasks,
        reservationMs
      );
      p = await store.getParticipant(pid);
    }
    // The client only ever receives the one slice it should annotate for each scan.
    const assigned = p.tasks
      .filter((t) => taskFor(p, t.scanId))
      .map((t) => ({ id: t.scanId, slices: [scansById[t.scanId].slices[t.slice]] }));
    res.json({ status: 'ok', scans: assigned, done: p.done });
  });

  app.post('/api/annotation', async (req, res) => {
    const pid = cleanId(req.body.pid);
    const scanId = cleanId(req.body.scanId);
    const p = pid && (await store.getParticipant(pid));
    if (!p) return res.status(404).json({ error: 'Unknown participant' });
    const task = taskFor(p, scanId);
    if (!task) return res.status(400).json({ error: 'Scan not assigned to participant' });
    if (p.completed_at) return res.status(409).json({ error: 'Already completed' });

    // The participant sees a single image, so marks arrive on slice 0. Store the real slice index.
    const result = validateResponse(req.body, 1);
    if (result.error) return res.status(400).json({ error: result.error });
    const value = {
      ...result.value,
      slice: task.slice,
      numSlices: scansById[scanId].slices.length,
      annotations: result.value.annotations.map((a) => ({ ...a, slice: task.slice })),
    };
    await store.saveResponse(pid, scanId, value);
    res.json({ status: 'ok' });
  });

  app.post('/api/complete', async (req, res) => {
    const pid = cleanId(req.body.pid);
    const p = pid && (await store.getParticipant(pid));
    if (!p) return res.status(404).json({ error: 'Unknown participant' });
    const missing = p.tasks.filter((t) => taskFor(p, t.scanId) && !p.done.includes(t.scanId));
    if (missing.length) return res.status(400).json({ error: 'Not all scans annotated' });
    await store.complete(pid);
    res.json({ redirect: `https://app.prolific.com/submissions/complete?cc=${encodeURIComponent(completionCode)}` });
  });

  const requireAdmin = adminAuth(adminPassword);

  // Full raw data, including every freehand point.
  app.get('/admin/export.json', requireAdmin, async (req, res) => {
    res.attachment('annotations.json').json(await store.exportAll());
  });

  // One row per annotation (or one row per scan marked "no tumor"), with centroid x/y and slice z.
  // z_slice is the slice the participant was shown, so "no tumor" rows have it too.
  app.get('/admin/export.csv', requireAdmin, async (req, res) => {
    const header = [
      'pid', 'study_id', 'session_id', 'scan_id', 'no_tumor', 'confidence', 'time_spent_ms',
      'image_width', 'image_height', 'num_slices', 'annotation_index', 'type', 'color', 'stroke_size',
      'z_slice', 'centroid_x', 'centroid_y', 'bbox_x0', 'bbox_y0', 'bbox_x1', 'bbox_y1', 'geometry_json', 'saved_at',
    ];
    const lines = [header.join(',')];
    for (const r of await store.exportAll()) {
      const d = r.data;
      const base = [r.pid, r.study_id, r.session_id, r.scan_id, d.noTumor, d.confidence, d.timeSpentMs, d.imageWidth, d.imageHeight, d.numSlices];
      const anns = Array.isArray(d.annotations) && d.annotations.length ? d.annotations : [null];
      anns.forEach((a, i) => {
        const g = a ? summarize(a) : {};
        const row = a
          ? [...base, i, a.type, a.color, a.size, a.slice, g.cx, g.cy, g.x0, g.y0, g.x1, g.y1, JSON.stringify(a), r.created_at]
          : [...base, '', '', '', '', d.slice, '', '', '', '', '', '', '', r.created_at];
        lines.push(row.map(csvCell).join(','));
      });
    }
    res.attachment('annotations.csv').type('text/csv').send(lines.join('\n'));
  });

  app.get('/healthz', (req, res) => res.send('ok'));

  return app;
}

async function main() {
  const PORT = process.env.PORT || 3000;
  const completionCode = process.env.PROLIFIC_COMPLETION_CODE || 'REPLACE_ME';
  const scansPerParticipant = parseInt(process.env.SCANS_PER_PARTICIPANT || '5', 10);
  const reservationMinutes = parseFloat(process.env.SLICE_RESERVATION_MINUTES || '120');
  const scans = discoverScans(path.join(__dirname, 'public', 'scans'));

  const store = createStore();
  await store.init();

  const app = createApp({
    store,
    scans,
    completionCode,
    adminPassword: process.env.ADMIN_PASSWORD || '',
    scansPerParticipant,
    reservationMs: reservationMinutes * 60 * 1000,
  });

  app.listen(PORT, () => {
    console.log(`Listening on :${PORT} | storage: ${store.kind} | ${scans.length} scans | ${scansPerParticipant} per participant`);
    if (!scans.length) console.warn('No scans found in public/scans. Run `npm run demo-scans` or add your own.');
    if (completionCode === 'REPLACE_ME') console.warn('PROLIFIC_COMPLETION_CODE is not set.');
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { createApp, discoverScans, summarize, csvCell };
