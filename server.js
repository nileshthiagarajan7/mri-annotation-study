const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const createStore = require('./store');
const { taskKey } = createStore;
const { validateResponse, summarizeMask } = require('./validate');

const IMAGE_EXT = /\.(png|jpe?g|webp|svg)$/i;

// Width and height from a PNG header, or null for other formats.
function pngSize(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(24);
    fs.readSync(fd, buf, 0, 24, 0);
    if (buf.readUInt32BE(0) !== 0x89504e47) return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } finally {
    fs.closeSync(fd);
  }
}

// Each subfolder of the scans dir is one scan; its images (sorted naturally) are the slices.
// `sizes` holds each slice's pixel size (PNG only), used to check that saved masks match the image.
function discoverScans(scansDir) {
  if (!fs.existsSync(scansDir)) return [];
  return fs
    .readdirSync(scansDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const files = fs
        .readdirSync(path.join(scansDir, d.name))
        .filter((f) => IMAGE_EXT.test(f))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      return {
        id: d.name,
        slices: files.map((f) => `/scans/${encodeURIComponent(d.name)}/${encodeURIComponent(f)}`),
        sizes: files.map((f) => pngSize(path.join(scansDir, d.name, f))),
      };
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

    const result = validateResponse(req.body);
    if (result.error) return res.status(400).json({ error: result.error });
    const size = scansById[scanId].sizes?.[task.slice];
    if (size && (size.width !== result.value.imageWidth || size.height !== result.value.imageHeight)) {
      return res.status(400).json({ error: 'mask size does not match the image' });
    }
    // Store the real slice index of the image the participant saw.
    await store.saveResponse(pid, scanId, { ...result.value, slice: task.slice, numSlices: scansById[scanId].slices.length });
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

  // One row per answer (one image shown to one participant). The mask is the pixels marked as tumor;
  // centroid and bounding box are in pixel indices; z_slice is the slice that was shown.
  app.get('/admin/export.csv', requireAdmin, async (req, res) => {
    const header = [
      'pid', 'study_id', 'session_id', 'scan_id', 'z_slice', 'no_tumor', 'confidence', 'time_spent_ms',
      'image_width', 'image_height', 'num_slices', 'area_px', 'centroid_x', 'centroid_y',
      'bbox_x0', 'bbox_y0', 'bbox_x1', 'bbox_y1', 'mask_rle', 'shapes_json', 'saved_at',
    ];
    const lines = [header.join(',')];
    for (const r of await store.exportAll()) {
      const d = r.data;
      // Answers saved before masks existed have `annotations` instead; export those shapes as-is.
      const m = Array.isArray(d.mask) ? summarizeMask(d.mask, d.imageWidth) : null;
      const row = [
        r.pid, r.study_id, r.session_id, r.scan_id, d.slice, d.noTumor, d.confidence, d.timeSpentMs,
        d.imageWidth, d.imageHeight, d.numSlices, m?.area, m?.cx, m?.cy, m?.x0, m?.y0, m?.x1, m?.y1,
        m ? d.mask.join(' ') : '', JSON.stringify(d.shapes ?? d.annotations ?? []), r.created_at,
      ];
      lines.push(row.map(csvCell).join(','));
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

module.exports = { createApp, discoverScans, csvCell };
