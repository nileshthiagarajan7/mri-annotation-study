const fs = require('fs');
const os = require('os');
const path = require('path');
const createStore = require('../store');
const { createApp } = require('../server');

// Scan list in the same shape discoverScans() produces, without touching public/scans.
function fakeScans(count, slices = 10) {
  return Array.from({ length: count }, (_, i) => ({
    id: `scan-${String(i).padStart(2, '0')}`,
    slices: Array.from({ length: slices }, (_, z) => `/scans/scan-${i}/${String(z).padStart(3, '0')}.png`),
  }));
}

const BACKENDS = [{ name: 'file store', url: null }];
if (process.env.TEST_DATABASE_URL) BACKENDS.push({ name: 'postgres', url: process.env.TEST_DATABASE_URL });

async function startServer({ backend, scans = fakeScans(8), ...opts }) {
  let store;
  let tmpDir;
  if (backend.url) {
    store = createStore({ databaseUrl: backend.url });
    await store.init();
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: backend.url });
    await pool.query('TRUNCATE responses, participants');
    await pool.end();
  } else {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mri-test-'));
    store = createStore({ databaseUrl: '', file: path.join(tmpDir, 'db.json') });
    await store.init();
  }

  const app = createApp({ store, scans, completionCode: 'CODE123', adminPassword: 'secret-pw', scansPerParticipant: 3, ...opts });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const post = async (url, body) => {
    const res = await fetch(base + url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const get = (url, headers = {}) => fetch(base + url, { headers });

  const close = async () => {
    await new Promise((r) => server.close(r));
    await store.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { base, post, get, close, store, scans };
}

const adminHeader = (pw = 'secret-pw') => ({ Authorization: 'Basic ' + Buffer.from(`admin:${pw}`).toString('base64') });

// A valid submission for a scan: a single box. Participants see one image, so marks are on slice 0.
function submission(pid, scanId, overrides = {}) {
  return {
    pid,
    scanId,
    noTumor: false,
    confidence: 4,
    imageWidth: 256,
    imageHeight: 256,
    numSlices: 10,
    timeSpentMs: 12345,
    annotations: [{ type: 'rect', x: 10, y: 20, w: 30, h: 40, slice: 0, color: '#ff3b30', size: 3, t: 500 }],
    ...overrides,
  };
}

module.exports = { BACKENDS, startServer, fakeScans, adminHeader, submission };
