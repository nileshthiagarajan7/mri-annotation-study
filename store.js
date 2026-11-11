// Storage layer: Postgres when DATABASE_URL is set (Railway), otherwise a local JSON file for development.
//
// Each participant has a list of tasks, one per scan: { scanId, slice }. "Coverage" of a (scan, slice)
// pair is how many participants either already saved an answer for it, or were assigned it within the
// last `reservationMs` and may still be working on it. New participants get the least-covered pairs.
const fs = require('fs');
const path = require('path');

const taskKey = (scanId, slice) => `${scanId}#${slice}`;

function createPgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: url,
    ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
  });

  async function getParticipant(pid, db = pool) {
    const { rows } = await db.query('SELECT * FROM participants WHERE pid = $1', [pid]);
    if (!rows.length) return null;
    const done = await db.query('SELECT scan_id FROM responses WHERE pid = $1', [pid]);
    return { ...rows[0], tasks: rows[0].tasks || [], done: done.rows.map((r) => r.scan_id) };
  }

  return {
    kind: 'postgres',

    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS participants (
          pid          TEXT PRIMARY KEY,
          study_id     TEXT,
          session_id   TEXT,
          scans        JSONB NOT NULL,
          user_agent   TEXT,
          started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          completed_at TIMESTAMPTZ
        );
        ALTER TABLE participants ADD COLUMN IF NOT EXISTS tasks JSONB;
        CREATE TABLE IF NOT EXISTS responses (
          pid        TEXT NOT NULL REFERENCES participants(pid),
          scan_id    TEXT NOT NULL,
          data       JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (pid, scan_id)
        );
      `);
    },

    getParticipant: (pid) => getParticipant(pid),

    async coverage(reservationMs, db = pool) {
      const { rows } = await db.query(
        `SELECT t->>'scanId' AS scan_id, (t->>'slice')::int AS slice, count(*)::int AS n
         FROM participants p, jsonb_array_elements(p.tasks) AS t
         WHERE p.tasks IS NOT NULL
           AND (EXISTS (SELECT 1 FROM responses r WHERE r.pid = p.pid AND r.scan_id = t->>'scanId')
                OR p.started_at > now() - make_interval(secs => $1::double precision / 1000))
         GROUP BY 1, 2`,
        [reservationMs]
      );
      return Object.fromEntries(rows.map((r) => [taskKey(r.scan_id, r.slice), r.n]));
    },

    // Reads coverage and inserts the participant under one lock, so two people starting at the
    // same moment can't be handed the same slice.
    async createParticipant(p, chooseTasks, reservationMs) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(724001)');
        if (!(await getParticipant(p.pid, client))) {
          const tasks = chooseTasks(await this.coverage(reservationMs, client));
          await client.query(
            `INSERT INTO participants (pid, study_id, session_id, scans, tasks, user_agent)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [p.pid, p.study_id, p.session_id, JSON.stringify(tasks.map((t) => t.scanId)), JSON.stringify(tasks), p.user_agent]
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    async saveResponse(pid, scanId, data) {
      await pool.query(
        `INSERT INTO responses (pid, scan_id, data) VALUES ($1, $2, $3)
         ON CONFLICT (pid, scan_id) DO UPDATE SET data = EXCLUDED.data, created_at = now()`,
        [pid, scanId, JSON.stringify(data)]
      );
    },

    async complete(pid) {
      await pool.query('UPDATE participants SET completed_at = now() WHERE pid = $1 AND completed_at IS NULL', [pid]);
    },

    async exportAll() {
      const { rows } = await pool.query(
        `SELECT p.pid, p.study_id, p.session_id, p.started_at, p.completed_at,
                r.scan_id, r.data, r.created_at
         FROM responses r JOIN participants p USING (pid)
         ORDER BY p.started_at, r.created_at`
      );
      return rows;
    },

    async close() {
      await pool.end();
    },
  };
}

function createFileStore(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let db = { participants: {}, responses: {} };
  if (fs.existsSync(file)) db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const save = () => fs.writeFileSync(file, JSON.stringify(db, null, 2));
  const key = (pid, scanId) => `${pid}::${scanId}`;
  const hasResponse = (pid, scanId) => Boolean(db.responses[key(pid, scanId)]);

  function coverageSync(reservationMs) {
    const cutoff = Date.now() - reservationMs;
    const counts = {};
    for (const p of Object.values(db.participants)) {
      const recent = Date.parse(p.started_at) > cutoff;
      for (const t of p.tasks || []) {
        const k = taskKey(t.scanId, t.slice);
        if (recent || hasResponse(p.pid, t.scanId)) counts[k] = (counts[k] || 0) + 1;
      }
    }
    return counts;
  }

  return {
    kind: `file (${file})`,

    async init() {},

    async getParticipant(pid) {
      const p = db.participants[pid];
      if (!p) return null;
      const done = Object.values(db.responses).filter((r) => r.pid === pid).map((r) => r.scan_id);
      return { ...p, tasks: p.tasks || [], done };
    },

    coverage: async (reservationMs) => coverageSync(reservationMs),

    // No await between reading coverage and writing, so concurrent requests can't interleave.
    async createParticipant(p, chooseTasks, reservationMs) {
      if (db.participants[p.pid]) return;
      const tasks = chooseTasks(coverageSync(reservationMs));
      db.participants[p.pid] = { ...p, scans: tasks.map((t) => t.scanId), tasks, started_at: new Date().toISOString(), completed_at: null };
      save();
    },

    async saveResponse(pid, scanId, data) {
      db.responses[key(pid, scanId)] = { pid, scan_id: scanId, data, created_at: new Date().toISOString() };
      save();
    },

    async complete(pid) {
      const p = db.participants[pid];
      if (p && !p.completed_at) {
        p.completed_at = new Date().toISOString();
        save();
      }
    },

    async exportAll() {
      return Object.values(db.responses).map((r) => {
        const p = db.participants[r.pid] || {};
        return { ...r, study_id: p.study_id, session_id: p.session_id, started_at: p.started_at, completed_at: p.completed_at };
      });
    },

    async close() {},
  };
}

module.exports = function createStore({
  databaseUrl = process.env.DATABASE_URL,
  file = path.join(__dirname, 'data', 'local-db.json'),
} = {}) {
  return databaseUrl ? createPgStore(databaseUrl) : createFileStore(file);
};

module.exports.taskKey = taskKey;
