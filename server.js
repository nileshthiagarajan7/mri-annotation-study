const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const createStore = require('./store');

const PORT = process.env.PORT || 3000;
const COMPLETION_CODE = process.env.PROLIFIC_COMPLETION_CODE || 'REPLACE_ME';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SCANS_PER_PARTICIPANT = parseInt(process.env.SCANS_PER_PARTICIPANT || '5', 10);

const SCANS_DIR = path.join(__dirname, 'public', 'scans');
const IMAGE_EXT = /\.(png|jpe?g|webp|svg)$/i;

// Each subfolder of public/scans is one scan; its images (sorted naturally) are the slices.
function discoverScans() {
  if (!fs.existsSync(SCANS_DIR)) return [];
  return fs
    .readdirSync(SCANS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const slices = fs
        .readdirSync(path.join(SCANS_DIR, d.name))
        .filter((f) => IMAGE_EXT.test(f))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map((f) => `/scans/${encodeURIComponent(d.name)}/${encodeURIComponent(f)}`);
      return { id: d.name, slices };
    })
    .filter((s) => s.slices.length > 0);
}

const SCANS = discoverScans();
const SCANS_BY_ID = Object.fromEntries(SCANS.map((s) => [s.id, s]));

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Give each participant the least-assigned scans (random tie-break) so coverage stays even.
async function assignScans(store) {
  const counts = await store.assignmentCounts();
  const picked = shuffle(SCANS.map((s) => s.id))
    .sort((a, b) => (counts[a] || 0) - (counts[b] || 0))
    .slice(0, SCANS_PER_PARTICIPANT);
  return shuffle(picked);
}

const cleanId = (v) => (typeof v === 'string' ? v.trim().slice(0, 128) : '');

function requireAdmin(req, res, next) {
  const [scheme, encoded] = (req.headers.authorization || '').split(' ');
  const password = scheme === 'Basic' && encoded ? Buffer.from(encoded, 'base64').toString().split(':').slice(1).join(':') : '';
  const ok =
    ADMIN_PASSWORD &&
    password.length === ADMIN_PASSWORD.length &&
    crypto.timingSafeEqual(Buffer.from(password), Buffer.from(ADMIN_PASSWORD));
  if (ok) return next();
  res.set('WWW-Authenticate', 'Basic realm="admin"').status(401).send(ADMIN_PASSWORD ? 'Unauthorized' : 'Set ADMIN_PASSWORD to enable exports');
}

// Summary geometry for each annotation, in image pixel coordinates; z is the 0-based slice index.
function summarize(a) {
  let xs, ys;
  if (a.type === 'freehand') {
    xs = a.points.map((p) => p[0]);
    ys = a.points.map((p) => p[1]);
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

async function main() {
  const store = createStore();
  await store.init();

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.post('/api/start', async (req, res) => {
    const pid = cleanId(req.body.pid);
    if (!pid) return res.status(400).json({ error: 'Missing participant ID' });

    let p = await store.getParticipant(pid);
    if (p?.completed_at) return res.json({ status: 'completed' });
    if (!p) {
      await store.createParticipant({
        pid,
        study_id: cleanId(req.body.studyId),
        session_id: cleanId(req.body.sessionId),
        scans: await assignScans(store),
        user_agent: (req.headers['user-agent'] || '').slice(0, 512),
      });
      p = await store.getParticipant(pid);
    }
    const scans = p.scans.map((id) => SCANS_BY_ID[id]).filter(Boolean);
    res.json({ status: 'ok', scans, done: p.done });
  });

  app.post('/api/annotation', async (req, res) => {
    const pid = cleanId(req.body.pid);
    const scanId = cleanId(req.body.scanId);
    const p = pid && (await store.getParticipant(pid));
    if (!p) return res.status(404).json({ error: 'Unknown participant' });
    if (!p.scans.includes(scanId)) return res.status(400).json({ error: 'Scan not assigned to participant' });
    if (p.completed_at) return res.status(409).json({ error: 'Already completed' });

    const { noTumor, confidence, annotations, imageWidth, imageHeight, numSlices, timeSpentMs } = req.body;
    if (!Array.isArray(annotations)) return res.status(400).json({ error: 'annotations must be an array' });
    await store.saveResponse(pid, scanId, {
      noTumor: !!noTumor,
      confidence: Number(confidence) || null,
      imageWidth,
      imageHeight,
      numSlices,
      timeSpentMs,
      annotations,
    });
    res.json({ status: 'ok' });
  });

  app.post('/api/complete', async (req, res) => {
    const pid = cleanId(req.body.pid);
    const p = pid && (await store.getParticipant(pid));
    if (!p) return res.status(404).json({ error: 'Unknown participant' });
    const missing = p.scans.filter((s) => SCANS_BY_ID[s] && !p.done.includes(s));
    if (missing.length) return res.status(400).json({ error: 'Not all scans annotated' });
    await store.complete(pid);
    res.json({ redirect: `https://app.prolific.com/submissions/complete?cc=${encodeURIComponent(COMPLETION_CODE)}` });
  });

  // Full raw data, including every freehand point.
  app.get('/admin/export.json', requireAdmin, async (req, res) => {
    res.attachment('annotations.json').json(await store.exportAll());
  });

  // One row per annotation (or one row per scan marked "no tumor"), with centroid x/y and slice z.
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
      const anns = d.annotations.length ? d.annotations : [null];
      anns.forEach((a, i) => {
        const g = a ? summarize(a) : {};
        const row = a
          ? [...base, i, a.type, a.color, a.size, a.slice, g.cx, g.cy, g.x0, g.y0, g.x1, g.y1, JSON.stringify(a), r.created_at]
          : [...base, '', '', '', '', '', '', '', '', '', '', '', '', r.created_at];
        lines.push(row.map(csvCell).join(','));
      });
    }
    res.attachment('annotations.csv').type('text/csv').send(lines.join('\n'));
  });

  app.get('/healthz', (req, res) => res.send('ok'));

  app.listen(PORT, () => {
    console.log(`Listening on :${PORT} | storage: ${store.kind} | ${SCANS.length} scans | ${SCANS_PER_PARTICIPANT} per participant`);
    if (!SCANS.length) console.warn('No scans found in public/scans. Run `npm run demo-scans` or add your own.');
    if (COMPLETION_CODE === 'REPLACE_ME') console.warn('PROLIFIC_COMPLETION_CODE is not set.');
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
