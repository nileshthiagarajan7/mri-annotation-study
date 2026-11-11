const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { BACKENDS, startServer, fakeScans, adminHeader, submission } = require('./helpers');

// Minimal RFC 4180 parser so the tests check the CSV the way a spreadsheet would read it.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(cell), (cell = '');
    else if (c === '\n') row.push(cell), rows.push(row), (row = []), (cell = '');
    else cell += c;
  }
  row.push(cell);
  rows.push(row);
  const [header, ...data] = rows;
  return data.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

async function finishAll(t, pid) {
  const start = await t.post('/api/start', { pid });
  for (const scan of start.body.scans) {
    const r = await t.post('/api/annotation', submission(pid, scan.id));
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  return start.body.scans;
}

for (const backend of BACKENDS) {
  describe(`[${backend.name}]`, () => {
    let t;
    beforeEach(async () => {
      t = await startServer({ backend });
    });
    afterEach(async () => {
      await t.close();
    });

    describe('assignment', () => {
      it('assigns one slice from each of SCANS_PER_PARTICIPANT distinct scans', async () => {
        const r = await t.post('/api/start', { pid: 'P1', studyId: 'S', sessionId: 'X' });
        assert.equal(r.status, 200);
        assert.equal(r.body.scans.length, 3);
        assert.equal(new Set(r.body.scans.map((s) => s.id)).size, 3);
        assert.deepEqual(r.body.done, []);
        const { tasks } = await t.store.getParticipant('P1');
        for (const s of r.body.scans) {
          const task = tasks.find((x) => x.scanId === s.id);
          assert.deepEqual(s.slices, [t.scans.find((x) => x.id === s.id).slices[task.slice]], 'only the assigned slice is sent');
        }
      });

      it('covers every slice once before any slice gets a second person', async () => {
        await t.close();
        t = await startServer({ backend, scans: fakeScans(2, 3), scansPerParticipant: 2 });
        const seen = new Set();
        for (let i = 0; i < 3; i++) {
          await t.post('/api/start', { pid: `P${i}` });
          for (const x of (await t.store.getParticipant(`P${i}`)).tasks) seen.add(`${x.scanId}#${x.slice}`);
        }
        assert.equal(seen.size, 6, 'all 6 (scan, slice) pairs assigned once');
        await t.post('/api/start', { pid: 'P3' });
        assert.deepEqual(Object.values(await t.store.coverage(60_000)).sort(), [1, 1, 1, 1, 2, 2]);
      });

      it('never gives two simultaneous participants the same slice', async () => {
        await t.close();
        t = await startServer({ backend, scans: fakeScans(1, 20), scansPerParticipant: 1 });
        await Promise.all(Array.from({ length: 20 }, (_, i) => t.post('/api/start', { pid: `P${i}` })));
        const slices = [];
        for (let i = 0; i < 20; i++) slices.push((await t.store.getParticipant(`P${i}`)).tasks[0].slice);
        assert.equal(new Set(slices).size, 20);
      });

      it('holds a slice for someone still working on it', async () => {
        await t.close();
        t = await startServer({ backend, scans: fakeScans(1, 2), scansPerParticipant: 1 });
        await t.post('/api/start', { pid: 'A' });
        await t.post('/api/start', { pid: 'B' });
        const [a, b] = [(await t.store.getParticipant('A')).tasks[0].slice, (await t.store.getParticipant('B')).tasks[0].slice];
        assert.notEqual(a, b);
      });

      it('releases an abandoned slice after the reservation expires, but keeps saved ones', async () => {
        await t.close();
        t = await startServer({ backend, scans: fakeScans(1, 2), scansPerParticipant: 1, reservationMs: 0 });
        const a = await t.post('/api/start', { pid: 'A' });
        await t.post('/api/annotation', submission('A', a.body.scans[0].id)); // A saved: stays covered
        await t.post('/api/start', { pid: 'B' }); // B gets the other slice, then abandons
        const sliceA = (await t.store.getParticipant('A')).tasks[0].slice;
        const sliceB = (await t.store.getParticipant('B')).tasks[0].slice;
        assert.notEqual(sliceB, sliceA);
        await t.post('/api/start', { pid: 'C' });
        assert.equal((await t.store.getParticipant('C')).tasks[0].slice, sliceB);
      });

      it('balances which scans people get', async () => {
        // 8 scans x 3 per participant; after 8 participants every scan has exactly 3 people.
        for (let i = 0; i < 8; i++) await t.post('/api/start', { pid: `P${i}` });
        const perScan = {};
        for (let i = 0; i < 8; i++) for (const x of (await t.store.getParticipant(`P${i}`)).tasks) perScan[x.scanId] = (perScan[x.scanId] || 0) + 1;
        assert.deepEqual(Object.values(perScan), Array(8).fill(3));
      });

      it('handles a participant asking for more scans than exist', async () => {
        await t.close();
        t = await startServer({ backend, scans: fakeScans(2), scansPerParticipant: 5 });
        const r = await t.post('/api/start', { pid: 'P1' });
        assert.equal(r.body.scans.length, 2);
      });

      it('requires a participant ID', async () => {
        assert.equal((await t.post('/api/start', {})).status, 400);
        assert.equal((await t.post('/api/start', { pid: '   ' })).status, 400);
        assert.equal((await t.post('/api/start', { pid: 42 })).status, 400);
      });
    });

    describe('resuming', () => {
      it('returns the same scans and progress on a second visit', async () => {
        const first = await t.post('/api/start', { pid: 'P1' });
        await t.post('/api/annotation', submission('P1', first.body.scans[0].id));
        const second = await t.post('/api/start', { pid: 'P1' });
        assert.deepEqual(second.body.scans, first.body.scans);
        assert.deepEqual(second.body.done, [first.body.scans[0].id]);
      });

      it('reports completed participants as completed', async () => {
        await finishAll(t, 'P1');
        await t.post('/api/complete', { pid: 'P1' });
        assert.deepEqual((await t.post('/api/start', { pid: 'P1' })).body, { status: 'completed' });
      });

      it('creates one participant when two starts race', async () => {
        const [a, b] = await Promise.all([t.post('/api/start', { pid: 'P1' }), t.post('/api/start', { pid: 'P1' })]);
        assert.deepEqual(a.body.scans, b.body.scans);
      });
    });

    describe('saving annotations', () => {
      it('rejects unknown participants and unassigned scans', async () => {
        const start = await t.post('/api/start', { pid: 'P1' });
        const assigned = new Set(start.body.scans.map((s) => s.id));
        const other = t.scans.find((s) => !assigned.has(s.id)).id;

        assert.equal((await t.post('/api/annotation', submission('NOPE', start.body.scans[0].id))).status, 404);
        assert.equal((await t.post('/api/annotation', submission('P1', other))).status, 400);
      });

      it('overwrites an earlier answer for the same scan', async () => {
        const scanId = (await t.post('/api/start', { pid: 'P1' })).body.scans[0].id;
        await t.post('/api/annotation', submission('P1', scanId, { confidence: 2 }));
        await t.post('/api/annotation', submission('P1', scanId, { confidence: 5 }));
        const rows = await t.store.exportAll();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].data.confidence, 5);
      });

      it('rejects saves after completion', async () => {
        const scans = await finishAll(t, 'P1');
        await t.post('/api/complete', { pid: 'P1' });
        assert.equal((await t.post('/api/annotation', submission('P1', scans[0].id))).status, 409);
      });

      it('stores numSlices from the server, not the client', async () => {
        const scanId = (await t.post('/api/start', { pid: 'P1' })).body.scans[0].id;
        await t.post('/api/annotation', submission('P1', scanId, { numSlices: 999 }));
        assert.equal((await t.store.exportAll())[0].data.numSlices, 10);
      });

      it('records the real slice index of the image the participant saw', async () => {
        const scanId = (await t.post('/api/start', { pid: 'P1' })).body.scans[0].id;
        const { slice } = (await t.store.getParticipant('P1')).tasks.find((x) => x.scanId === scanId);
        await t.post('/api/annotation', submission('P1', scanId));
        assert.equal((await t.store.exportAll())[0].data.slice, slice);
      });

      it('stores the mask, its area and the shapes', async () => {
        const scanId = (await t.post('/api/start', { pid: 'P1' })).body.scans[0].id;
        await t.post('/api/annotation', submission('P1', scanId));
        const { data } = (await t.store.exportAll())[0];
        assert.deepEqual(data.mask, [32, 3, 7, 3, 55]);
        assert.equal(data.area, 6);
        assert.deepEqual(data.shapes, [{ type: 'rect', x: 2, y: 3, w: 3, h: 2, counted: true }]);
      });

      it('drops unexpected fields from shapes', async () => {
        const scanId = (await t.post('/api/start', { pid: 'P1' })).body.scans[0].id;
        const shapes = [{ type: 'circle', cx: 5, cy: 6, r: 7, counted: false, evil: 'x'.repeat(1000) }];
        await t.post('/api/annotation', submission('P1', scanId, { shapes }));
        assert.equal((await t.store.exportAll())[0].data.shapes[0].evil, undefined);
      });

      it('accepts brush-only answers and "no tumor" with an empty mask', async () => {
        const [a, b] = (await t.post('/api/start', { pid: 'P1' })).body.scans;
        assert.equal((await t.post('/api/annotation', submission('P1', a.id, { shapes: [] }))).status, 200);
        assert.equal((await t.post('/api/annotation', submission('P1', b.id, { noTumor: true, mask: [100], shapes: [] }))).status, 200);
      });

      it('rejects a mask that does not match the real image size', async () => {
        await t.close();
        const scans = fakeScans(1, 3).map((s) => ({ ...s, sizes: s.slices.map(() => ({ width: 240, height: 240 })) }));
        t = await startServer({ backend, scans, scansPerParticipant: 1 });
        const scanId = (await t.post('/api/start', { pid: 'P1' })).body.scans[0].id;
        const r = await t.post('/api/annotation', submission('P1', scanId));
        assert.equal(r.status, 400);
        assert.match(r.body.error, /size/);
      });

      const bad = {
        'mask not an array': { mask: 'nope' },
        'empty mask array': { mask: [] },
        'mask with negative run': { mask: [-1, 101] },
        'mask with fractional run': { mask: [32.5, 67.5] },
        'mask too short for the image': { mask: [32, 3, 7, 3, 54] },
        'mask too long for the image': { mask: [32, 3, 7, 3, 56] },
        'mask with only zeros and not noTumor': { mask: [100], shapes: [] },
        'shapes not an array': { shapes: 'nope' },
        'shape without counted flag': { shapes: [{ type: 'rect', x: 2, y: 3, w: 3, h: 2 }] },
        'unknown shape type': { shapes: [{ type: 'polygon', counted: true }] },
        'circle missing radius': { shapes: [{ type: 'circle', cx: 1, cy: 1, counted: true }] },
        'box with negative width': { shapes: [{ type: 'rect', x: 1, y: 1, w: -3, h: 3, counted: true }] },
        'null shape': { shapes: [null] },
        'confidence 0': { confidence: 0 },
        'confidence 6': { confidence: 6 },
        'confidence missing': { confidence: undefined },
        'noTumor with marked pixels': { noTumor: true, shapes: [] },
        'noTumor with shapes': { noTumor: true, mask: [100] },
        'zero image width': { imageWidth: 0 },
      };
      for (const [name, overrides] of Object.entries(bad)) {
        it(`rejects ${name}`, async () => {
          const scanId = (await t.post('/api/start', { pid: 'P1' })).body.scans[0].id;
          const r = await t.post('/api/annotation', submission('P1', scanId, overrides));
          assert.equal(r.status, 400, JSON.stringify(r.body));
          assert.equal((await t.store.exportAll()).length, 0);
        });
      }
    });

    describe('completion', () => {
      it('is blocked until every scan is annotated', async () => {
        const start = await t.post('/api/start', { pid: 'P1' });
        await t.post('/api/annotation', submission('P1', start.body.scans[0].id));
        assert.equal((await t.post('/api/complete', { pid: 'P1' })).status, 400);
      });

      it('returns the Prolific redirect with the completion code', async () => {
        await finishAll(t, 'P1');
        const r = await t.post('/api/complete', { pid: 'P1' });
        assert.equal(r.status, 200);
        assert.equal(r.body.redirect, 'https://app.prolific.com/submissions/complete?cc=CODE123');
      });

      it('rejects unknown participants', async () => {
        assert.equal((await t.post('/api/complete', { pid: 'NOPE' })).status, 404);
      });
    });

    describe('admin exports', () => {
      it('requires the admin password', async () => {
        for (const url of ['/admin/export.csv', '/admin/export.json']) {
          assert.equal((await t.get(url)).status, 401);
          assert.equal((await t.get(url, adminHeader('wrong'))).status, 401);
          assert.equal((await t.get(url, adminHeader('sëcret-pw'))).status, 401); // same length, multibyte
          assert.equal((await t.get(url, adminHeader())).status, 200);
        }
      });

      it('is disabled when no admin password is set', async () => {
        await t.close();
        t = await startServer({ backend, adminPassword: '' });
        assert.equal((await t.get('/admin/export.csv', { Authorization: 'Basic ' + Buffer.from('a:').toString('base64') })).status, 401);
      });

      it('writes one row per answer with mask area, centroid and bounding box', async () => {
        const scanId = (await t.post('/api/start', { pid: 'P1', studyId: 'S1', sessionId: 'X1' })).body.scans[0].id;
        const z = String((await t.store.getParticipant('P1')).tasks.find((x) => x.scanId === scanId).slice);
        await t.post('/api/annotation', submission('P1', scanId));

        const rows = parseCsv(await (await t.get('/admin/export.csv', adminHeader())).text());
        assert.equal(rows.length, 1);
        const [r] = rows;
        assert.equal(r.pid, 'P1');
        assert.equal(r.study_id, 'S1');
        assert.equal(r.scan_id, scanId);
        assert.equal(r.z_slice, z);
        assert.equal(r.confidence, '4');
        assert.equal(r.num_slices, '10');
        // Block x 2..4, y 3..4: area 6, centroid (3, 3.5), inclusive bbox (2,3)-(4,4).
        assert.deepEqual([r.area_px, r.centroid_x, r.centroid_y, r.bbox_x0, r.bbox_y0, r.bbox_x1, r.bbox_y1], ['6', '3', '3.5', '2', '3', '4', '4']);
        assert.equal(r.mask_rle, '32 3 7 3 55');
        assert.deepEqual(JSON.parse(r.shapes_json), [{ type: 'rect', x: 2, y: 3, w: 3, h: 2, counted: true }]);
      });

      it('handles a mask that starts with marked pixels', async () => {
        const scanId = (await t.post('/api/start', { pid: 'P1' })).body.scans[0].id;
        await t.post('/api/annotation', submission('P1', scanId, { mask: [0, 2, 98], shapes: [] }));
        const [r] = parseCsv(await (await t.get('/admin/export.csv', adminHeader())).text());
        assert.deepEqual([r.area_px, r.centroid_x, r.centroid_y, r.bbox_x0, r.bbox_x1], ['2', '0.5', '0', '0', '1']);
      });

      it('writes an empty-geometry row for "no tumor" with the slice filled in', async () => {
        const scanId = (await t.post('/api/start', { pid: 'P1' })).body.scans[0].id;
        await t.post('/api/annotation', submission('P1', scanId, { noTumor: true, mask: [100], shapes: [] }));
        const z = String((await t.store.getParticipant('P1')).tasks.find((x) => x.scanId === scanId).slice);
        const rows = parseCsv(await (await t.get('/admin/export.csv', adminHeader())).text());
        assert.equal(rows.length, 1);
        assert.equal(rows[0].no_tumor, 'true');
        assert.equal(rows[0].z_slice, z);
        assert.equal(rows[0].area_px, '0');
        assert.equal(rows[0].centroid_x, '');
      });

      it('still exports answers saved in the old shapes-only format', async () => {
        const scanId = (await t.post('/api/start', { pid: 'OLD' })).body.scans[0].id;
        const annotations = [{ type: 'circle', cx: 118, cy: 98.1, r: 12, slice: 77 }];
        await t.store.saveResponse('OLD', scanId, { noTumor: false, confidence: 5, imageWidth: 240, imageHeight: 240, numSlices: 155, annotations });
        const res = await t.get('/admin/export.csv', adminHeader());
        assert.equal(res.status, 200);
        const [r] = parseCsv(await res.text());
        assert.equal(r.area_px, '');
        assert.deepEqual(JSON.parse(r.shapes_json), annotations);
      });

      it('escapes commas, quotes and newlines', async () => {
        const pid = 'P,"1"\nx';
        const scanId = (await t.post('/api/start', { pid, studyId: 'a,b' })).body.scans[0].id;
        await t.post('/api/annotation', submission(pid, scanId));
        const rows = parseCsv(await (await t.get('/admin/export.csv', adminHeader())).text());
        assert.equal(rows.length, 1);
        assert.equal(rows[0].pid, pid);
        assert.equal(rows[0].study_id, 'a,b');
      });

      it('exports full raw data as JSON', async () => {
        await finishAll(t, 'P1');
        await t.post('/api/complete', { pid: 'P1' });
        const data = await (await t.get('/admin/export.json', adminHeader())).json();
        assert.equal(data.length, 3);
        assert.ok(data.every((r) => r.pid === 'P1' && r.completed_at));
      });
    });

    it('serves /healthz', async () => {
      const res = await t.get('/healthz');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'ok');
    });
  });
}
