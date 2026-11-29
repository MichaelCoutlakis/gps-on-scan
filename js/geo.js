// Calibration maths: fit a transform from ground coordinates to photo pixels using
// control points (spots where both the pixel position and the lat/lon are known).
//
// 1. Lat/lon are projected into a local flat frame in metres (x = east, y = south),
//    centred on the points. Over the size of a hiking map (tens of km) the error from
//    treating the Earth as flat is negligible next to GPS error.
//    y points south so that, like the image, the frame is "y-down". That keeps a
//    2-point fit a pure rotate + scale with no mirror flip.
// 2. One of three models is fitted with least squares:
//      similarity  (2+ points): scale, rotation, shift. Photo taken straight on.
//      affine      (3+ points): also uneven stretch and shear.
//      homography  (4+ points): also perspective, e.g. a board photographed at an angle.
//    With the homography, a separate "straighten the photo" step isn't needed: the
//    tilt is part of the fit.
// 3. Every model is stored as a 3×3 matrix H, so mapping either way is the same code.
//
// Points are normalised (centred, scaled to ~1) before fitting. This is Hartley's trick
// for numerical stability; without it, metres and pixels in the thousands make the
// equations badly conditioned.

const R = 6378137; // WGS84 equatorial radius, metres
const D2R = Math.PI / 180;

export const MODEL_LABELS = {
  similarity: 'scale + rotate',
  affine: 'affine',
  homography: 'perspective',
};
const MIN_POINTS = { similarity: 2, affine: 3, homography: 4 };
const PARAMS = { similarity: 4, affine: 6, homography: 8 };

// ── Local flat frame ──────────────────────────────────────────────

function localFrame(points) {
  const lat0 = points.reduce((s, p) => s + p.lat, 0) / points.length;
  const lon0 = points.reduce((s, p) => s + p.lon, 0) / points.length;
  const k = Math.cos(lat0 * D2R);
  return {
    fwd: (lat, lon) => [(lon - lon0) * D2R * R * k, -(lat - lat0) * D2R * R],
    inv: (x, y) => [lat0 - y / (D2R * R), lon0 + x / (D2R * R * k)],
  };
}

// ── 3×3 matrix helpers (row-major arrays of 9) ────────────────────

function mul(A, B) {
  const C = new Array(9).fill(0);
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 3; c++)
      for (let k = 0; k < 3; k++) C[r * 3 + c] += A[r * 3 + k] * B[k * 3 + c];
  return C;
}

function inv(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [
    A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
    B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det,
  ];
}

export function apply(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

// Similarity transform that centres points on 0 with mean distance √2.
function normaliser(pts) {
  const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const md = pts.reduce((s, p) => s + Math.hypot(p[0] - cx, p[1] - cy), 0) / pts.length;
  if (!(md > 1e-9)) return null; // all points in the same place
  const s = Math.SQRT2 / md;
  return [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1];
}

// ── Linear least squares: minimise |A·x − b|² via the normal equations ──

function leastSquares(rows, rhs) {
  const n = rows[0].length;
  const M = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  rows.forEach((row, r) => {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) M[i][j] += row[i] * row[j];
      M[i][n] += row[i] * rhs[r];
    }
  });
  // Gaussian elimination with partial pivoting
  const scale = Math.max(...M.map((r, i) => Math.abs(r[i]))) || 1;
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-10 * scale) return null; // degenerate, e.g. points in a line
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

// Fit `model` mapping src[i] → dst[i] (both already normalised). Returns a 3×3 matrix.
function fitModel(model, src, dst) {
  const rows = [];
  const rhs = [];
  src.forEach(([u, v], i) => {
    const [x, y] = dst[i];
    if (model === 'similarity') {
      // x = a·u − b·v + c ;  y = b·u + a·v + d
      rows.push([u, -v, 1, 0]); rhs.push(x);
      rows.push([v, u, 0, 1]); rhs.push(y);
    } else if (model === 'affine') {
      rows.push([u, v, 1, 0, 0, 0]); rhs.push(x);
      rows.push([0, 0, 0, u, v, 1]); rhs.push(y);
    } else {
      // Homography with h33 = 1 (Direct Linear Transform, linearised):
      // x·(g·u + h·v + 1) = a·u + b·v + c, and likewise for y
      rows.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); rhs.push(x);
      rows.push([0, 0, 0, u, v, 1, -u * y, -v * y]); rhs.push(y);
    }
  });
  const p = leastSquares(rows, rhs);
  if (!p) return null;
  if (model === 'similarity') return [p[0], -p[1], p[2], p[1], p[0], p[3], 0, 0, 1];
  if (model === 'affine') return [p[0], p[1], p[2], p[3], p[4], p[5], 0, 0, 1];
  return [...p, 1];
}

// ── Public: fit a transform to calibration points ─────────────────

/**
 * @param points [{x, y, lat, lon}] x/y in image pixels
 * @param model  'auto' | 'similarity' | 'affine' | 'homography'
 */
export function fitTransform(points, model = 'auto') {
  const n = points.length;
  if (n < 2) return { ok: false, reason: `Add ${2 - n} more point${n === 1 ? '' : 's'} to calibrate.` };

  // Auto picks the simplest model that still leaves spare points to measure the error with
  // (an exact fit always reports 0 m, which tells you nothing). Pick a model by hand to override.
  const chosen = model === 'auto'
    ? (n >= 6 ? 'homography' : n >= 4 ? 'affine' : 'similarity')
    : model;
  if (n < MIN_POINTS[chosen]) {
    return { ok: false, reason: `The ${MODEL_LABELS[chosen]} fit needs ${MIN_POINTS[chosen]} points.` };
  }

  const frame = localFrame(points);
  const ground = points.map((p) => frame.fwd(p.lat, p.lon));
  const pixels = points.map((p) => [p.x, p.y]);

  const Tg = normaliser(ground);
  const Tp = normaliser(pixels);
  if (!Tg || !Tp) return { ok: false, reason: 'The points are too close together.' };
  const TpInv = inv(Tp);

  const Hn = fitModel(chosen, ground.map((g) => apply(Tg, ...g)), pixels.map((p) => apply(Tp, ...p)));
  if (!Hn) return { ok: false, reason: 'The points are in a straight line. Add one off to the side.' };

  const H = mul(TpInv, mul(Hn, Tg)); // ground (m) → pixel
  const Hinv = inv(H);               // pixel → ground (m)
  if (!Hinv) return { ok: false, reason: 'The points are in a straight line. Add one off to the side.' };

  // A homography can "fold" the plane: the points must all land on the same side of its horizon.
  if (chosen === 'homography') {
    const w = ground.map(([x, y]) => H[6] * x + H[7] * y + H[8]);
    if (!w.every((v) => v > 0) && !w.every((v) => v < 0)) {
      return { ok: false, reason: 'The perspective fit failed. Check the points, or choose a simpler fit.' };
    }
  }

  // Residual: how far (in metres) each point's pixel lands from its stated coordinate.
  const residuals = points.map((p, i) => {
    const [gx, gy] = apply(Hinv, p.x, p.y);
    return Math.hypot(gx - ground[i][0], gy - ground[i][1]);
  });
  const rms = Math.sqrt(residuals.reduce((s, r) => s + r * r, 0) / n);
  const dof = 2 * n - PARAMS[chosen]; // 0 = exact fit, so no way to judge accuracy

  return {
    ok: true,
    model: chosen,
    residuals,
    rms,
    dof,
    toPixel: (lat, lon) => apply(H, ...frame.fwd(lat, lon)),
    toLatLon: (px, py) => frame.inv(...apply(Hinv, px, py)),
    metresPerPixel(px, py) {
      const a = apply(Hinv, px, py);
      const b = apply(Hinv, px + 1, py);
      const c = apply(Hinv, px, py + 1);
      return (Math.hypot(b[0] - a[0], b[1] - a[1]) + Math.hypot(c[0] - a[0], c[1] - a[1])) / 2;
    },
  };
}

// ── Coordinate text helpers ───────────────────────────────────────

/** Parses "-33.9628, 18.4098", "-33.9628 18.4098" or 33°57'46"S 18°24'35"E. Returns [lat, lon] or null. */
export function parseLatLon(text) {
  const s = text.trim();
  const dec = s.match(/^(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)$/);
  if (dec) return valid(+dec[1], +dec[2]);

  const re = /(\d+(?:\.\d+)?)\s*°?\s*(?:(\d+(?:\.\d+)?)\s*['′]\s*)?(?:(\d+(?:\.\d+)?)\s*["″]\s*)?([NSEW])/gi;
  let lat = null, lon = null, m;
  while ((m = re.exec(s))) {
    let v = +m[1] + (+m[2] || 0) / 60 + (+m[3] || 0) / 3600;
    const h = m[4].toUpperCase();
    if (h === 'S' || h === 'W') v = -v;
    if (h === 'N' || h === 'S') lat = v; else lon = v;
  }
  return lat !== null && lon !== null ? valid(lat, lon) : null;
}

/**
 * Parses one coordinate: "-33.9628", "33.9628 S", "33°57'46\"S" or "33 57 46.2 S".
 * `axis` is 'lat' or 'lon'. A hemisphere letter must suit the axis (N/S or E/W) and sets
 * the sign. Returns a number, or null if unreadable or out of range.
 */
export function parseCoord(text, axis) {
  const s = text.trim().toUpperCase();
  const m = s.match(/^([-+]?)\s*(\d+(?:\.\d+)?)(?:\s*°\s*|\s+)?(?:(\d+(?:\.\d+)?)\s*['′]?\s*)?(?:(\d+(?:\.\d+)?)\s*["″]?\s*)?([NSEW])?$/);
  if (!m) return null;
  const [, sign, d, min, sec, hemi] = m;
  if (hemi && !(axis === 'lat' ? 'NS' : 'EW').includes(hemi)) return null;
  if (sign && hemi) return null; // "-33 S" is ambiguous
  if ((min && +min >= 60) || (sec && +sec >= 60)) return null;
  let v = +d + (+min || 0) / 60 + (+sec || 0) / 3600;
  if (sign === '-' || hemi === 'S' || hemi === 'W') v = -v;
  return Math.abs(v) <= (axis === 'lat' ? 90 : 180) ? v : null;
}

/** Flips the sign of a coordinate as typed: adds/removes a leading "-", or swaps N↔S / E↔W. */
export function flipSign(text) {
  const s = text.trim();
  if (/[NSEWnsew]\s*$/.test(s)) {
    return s.replace(/[NSEWnsew](?=\s*$)/, (h) => ({ N: 'S', S: 'N', E: 'W', W: 'E' })[h.toUpperCase()]);
  }
  return s.startsWith('-') ? s.slice(1) : `-${s.replace(/^\+/, '')}`;
}

function valid(lat, lon) {
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lat, lon] : null;
}

export const formatLatLon = (lat, lon) => `${lat.toFixed(5)}, ${lon.toFixed(5)}`;

/** Great-circle distance in metres. */
export function distance(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * D2R;
  const dLon = (lon2 - lon1) * D2R;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export const formatDistance = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`);
