// Validates and normalizes a submitted answer so that only well-formed data reaches the database.
//
// The answer for one image is a pixel mask, run-length encoded row-major starting with a run of 0s:
// [zeros, ones, zeros, ...], summing to width * height. Pixel (x, y) has index y * width + x.
// The circles/boxes the participant drew are stored too, each flagged `counted` (false when it had
// brush paint inside and so only served as a guide).

const MAX_SHAPES = 200;
const MAX_DIMENSION = 4096;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);

function validateMask(rle, width, height) {
  if (!Array.isArray(rle) || rle.length < 1 || rle.length > width * height + 1) return { error: 'invalid mask' };
  let total = 0;
  let area = 0;
  for (let k = 0; k < rle.length; k++) {
    const n = rle[k];
    if (!isInt(n) || n < 0) return { error: 'invalid mask' };
    total += n;
    if (k % 2 === 1) area += n;
  }
  if (total !== width * height) return { error: 'mask size does not match the image' };
  return { area };
}

function validateShape(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { error: 'shape must be an object' };
  if (typeof s.counted !== 'boolean') return { error: 'shape.counted must be true or false' };
  if (s.type === 'circle') {
    if (!isNum(s.cx) || !isNum(s.cy) || !isNum(s.r) || s.r < 0) return { error: 'invalid circle' };
    return { value: { type: 'circle', cx: s.cx, cy: s.cy, r: s.r, counted: s.counted } };
  }
  if (s.type === 'rect') {
    if (![s.x, s.y, s.w, s.h].every(isNum) || s.w < 0 || s.h < 0) return { error: 'invalid box' };
    return { value: { type: 'rect', x: s.x, y: s.y, w: s.w, h: s.h, counted: s.counted } };
  }
  return { error: 'unknown shape type' };
}

function validateResponse(body) {
  const { noTumor, confidence, imageWidth, imageHeight, timeSpentMs, mask, shapes } = body;

  if (typeof noTumor !== 'boolean') return { error: 'noTumor must be true or false' };
  if (!isInt(confidence) || confidence < 1 || confidence > 5) return { error: 'confidence must be an integer from 1 to 5' };
  for (const v of [imageWidth, imageHeight]) {
    if (!isInt(v) || v < 1 || v > MAX_DIMENSION) return { error: 'invalid image dimensions' };
  }
  const m = validateMask(mask, imageWidth, imageHeight);
  if (m.error) return m;
  if (!Array.isArray(shapes) || shapes.length > MAX_SHAPES) return { error: 'shapes must be an array' };
  const clean = [];
  for (const s of shapes) {
    const r = validateShape(s);
    if (r.error) return r;
    clean.push(r.value);
  }
  if (noTumor && (m.area || clean.length)) return { error: 'cannot mark "no tumor" and also submit marks' };
  if (!noTumor && !m.area) return { error: 'mark the tumor or choose "no tumor"' };

  return {
    value: {
      noTumor,
      confidence,
      imageWidth,
      imageHeight,
      timeSpentMs: isNum(timeSpentMs) && timeSpentMs >= 0 ? Math.round(timeSpentMs) : null,
      area: m.area,
      mask,
      shapes: clean,
    },
  };
}

// Area, centroid and inclusive bounding box (in pixel indices) of an RLE mask.
function summarizeMask(rle, width) {
  let area = 0, sx = 0, sy = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  let i = 0;
  rle.forEach((n, k) => {
    if (k % 2 === 1) {
      for (let p = i; p < i + n; p++) {
        const x = p % width, y = (p - x) / width;
        area++;
        sx += x;
        sy += y;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    i += n;
  });
  return area ? { area, cx: sx / area, cy: sy / area, x0, y0, x1, y1 } : { area: 0 };
}

module.exports = { validateResponse, validateMask, validateShape, summarizeMask };
