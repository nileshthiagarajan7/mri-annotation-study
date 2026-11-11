// Generates two fake "scans" (SVG slice stacks) so the app can be tried without real data.
// Delete public/scans/demo-* before running the real study.
const fs = require('fs');
const path = require('path');

const SIZE = 256;
const SLICES = 12;

function slice(z, tumor) {
  const t = (z - SLICES / 2) / (SLICES / 2);
  const head = Math.round(100 * Math.sqrt(Math.max(0, 1 - t * t * 0.6)));
  let blob = '';
  if (tumor) {
    const d = Math.abs(z - tumor.z);
    if (d <= tumor.depth) {
      const r = Math.round(tumor.r * Math.sqrt(1 - (d / (tumor.depth + 1)) ** 2));
      blob = `<circle cx="${tumor.x}" cy="${tumor.y}" r="${r}" fill="#d8d8d8" filter="url(#b)"/>`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs><filter id="b"><feGaussianBlur stdDeviation="3"/></filter></defs>
  <rect width="${SIZE}" height="${SIZE}" fill="#000"/>
  <ellipse cx="128" cy="128" rx="${head}" ry="${Math.round(head * 1.2)}" fill="#555" filter="url(#b)"/>
  <ellipse cx="128" cy="128" rx="${Math.round(head * 0.85)}" ry="${Math.round(head * 1.05)}" fill="#777" filter="url(#b)"/>
  <line x1="128" y1="${128 - head}" x2="128" y2="${128 + head}" stroke="#444" stroke-width="3" filter="url(#b)"/>
  ${blob}
</svg>`;
}

const scans = {
  'demo-01': { x: 160, y: 105, z: 6, r: 16, depth: 3 },
  'demo-02': null,
};

for (const [id, tumor] of Object.entries(scans)) {
  const dir = path.join(__dirname, '..', 'public', 'scans', id);
  fs.mkdirSync(dir, { recursive: true });
  for (let z = 0; z < SLICES; z++) fs.writeFileSync(path.join(dir, `${String(z).padStart(3, '0')}.svg`), slice(z, tumor));
}
console.log(`Wrote ${Object.keys(scans).length} demo scans to public/scans/`);
