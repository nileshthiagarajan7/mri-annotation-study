// Validates and normalizes a submitted scan response so that only well-formed data reaches the database.
// One malformed annotation would otherwise break the CSV export for every participant.

const MAX_ANNOTATIONS = 1000;
const MAX_POINTS = 50000;
const MAX_DIMENSION = 20000;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);

function validateAnnotation(a, numSlices) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { error: 'annotation must be an object' };
  if (!isInt(a.slice) || a.slice < 0 || a.slice >= numSlices) return { error: 'annotation slice out of range' };
  if (a.color !== undefined && (typeof a.color !== 'string' || a.color.length > 32)) return { error: 'invalid color' };
  if (a.size !== undefined && (!isNum(a.size) || a.size < 0 || a.size > 1000)) return { error: 'invalid size' };
  if (a.t !== undefined && (!isNum(a.t) || a.t < 0)) return { error: 'invalid t' };

  const base = { slice: a.slice, color: a.color, size: a.size, t: a.t };

  if (a.type === 'freehand') {
    if (!Array.isArray(a.points) || !a.points.length) return { error: 'freehand needs at least one point' };
    if (a.points.length > MAX_POINTS) return { error: 'too many points' };
    for (const p of a.points) {
      if (!Array.isArray(p) || p.length !== 2 || !isNum(p[0]) || !isNum(p[1])) return { error: 'invalid point' };
    }
    return { value: { type: 'freehand', points: a.points.map(([x, y]) => [x, y]), ...base } };
  }
  if (a.type === 'circle') {
    if (!isNum(a.cx) || !isNum(a.cy) || !isNum(a.r) || a.r < 0) return { error: 'invalid circle' };
    return { value: { type: 'circle', cx: a.cx, cy: a.cy, r: a.r, ...base } };
  }
  if (a.type === 'rect') {
    if (![a.x, a.y, a.w, a.h].every(isNum) || a.w < 0 || a.h < 0) return { error: 'invalid rect' };
    return { value: { type: 'rect', x: a.x, y: a.y, w: a.w, h: a.h, ...base } };
  }
  return { error: 'unknown annotation type' };
}

// numSlices comes from the server's own scan list, not from the client.
function validateResponse(body, numSlices) {
  const { noTumor, confidence, annotations, imageWidth, imageHeight, timeSpentMs } = body;

  if (typeof noTumor !== 'boolean') return { error: 'noTumor must be true or false' };
  if (!isInt(confidence) || confidence < 1 || confidence > 5) return { error: 'confidence must be an integer from 1 to 5' };
  if (!Array.isArray(annotations)) return { error: 'annotations must be an array' };
  if (annotations.length > MAX_ANNOTATIONS) return { error: 'too many annotations' };
  if (noTumor && annotations.length) return { error: 'cannot mark "no tumor" and also submit marks' };
  if (!noTumor && !annotations.length) return { error: 'mark the tumor or choose "no tumor"' };
  for (const v of [imageWidth, imageHeight]) {
    if (!isInt(v) || v < 1 || v > MAX_DIMENSION) return { error: 'invalid image dimensions' };
  }

  const clean = [];
  for (const a of annotations) {
    const r = validateAnnotation(a, numSlices);
    if (r.error) return r;
    clean.push(r.value);
  }

  return {
    value: {
      noTumor,
      confidence,
      imageWidth,
      imageHeight,
      numSlices,
      timeSpentMs: isNum(timeSpentMs) && timeSpentMs >= 0 ? Math.round(timeSpentMs) : null,
      annotations: clean,
    },
  };
}

module.exports = { validateResponse, validateAnnotation };
