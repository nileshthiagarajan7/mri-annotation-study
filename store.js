// Storage layer: Postgres when DATABASE_URL is set (Railway), otherwise a local JSON file for development.
const fs = require('fs');
const path = require('path');

function createPgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: url,
    ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
  });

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
        CREATE TABLE IF NOT EXISTS responses (
          pid        TEXT NOT NULL REFERENCES participants(pid),
          scan_id    TEXT NOT NULL,
          data       JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (pid, scan_id)
        );
      `);
    },

    async getParticipant(pid) {
      const { rows } = await pool.query('SELECT * FROM participants WHERE pid = $1', [pid]);
      if (!rows.length) return null;
      const done = await pool.query('SELECT scan_id FROM responses WHERE pid = $1', [pid]);
      return { ...rows[0], done: done.rows.map((r) => r.scan_id) };
    },

    async createParticipant(p) {
      await pool.query(
        `INSERT INTO participants (pid, study_id, session_id, scans, user_agent)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (pid) DO NOTHING`,
        [p.pid, p.study_id, p.session_id, JSON.stringify(p.scans), p.user_agent]
      );
    },

    // How many participants have been assigned each scan, for balanced assignment.
    async assignmentCounts() {
      const { rows } = await pool.query(
        `SELECT s AS scan_id, count(*)::int AS n
         FROM participants, jsonb_array_elements_text(scans) AS s GROUP BY s`
      );
      return Object.fromEntries(rows.map((r) => [r.scan_id, r.n]));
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

  return {
    kind: `file (${file})`,

    async init() {},

    async getParticipant(pid) {
      const p = db.participants[pid];
      if (!p) return null;
      const done = Object.values(db.responses).filter((r) => r.pid === pid).map((r) => r.scan_id);
      return { ...p, done };
    },

    async createParticipant(p) {
      if (db.participants[p.pid]) return;
      db.participants[p.pid] = { ...p, started_at: new Date().toISOString(), completed_at: null };
      save();
    },

    async assignmentCounts() {
      const counts = {};
      for (const p of Object.values(db.participants)) for (const s of p.scans) counts[s] = (counts[s] || 0) + 1;
      return counts;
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
