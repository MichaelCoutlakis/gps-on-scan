// Quick checks for the calibration maths. Run with: npm test
import assert from 'node:assert/strict';
import { fitTransform, parseLatLon, parseCoord, flipSign, apply } from '../js/geo.js';

// A made-up "true" mapping from lat/lon to photo pixels around a point in the mountains,
// including perspective, so we can check each model recovers what it should.
const LAT0 = -33.95, LON0 = 18.41;
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LON = 111320 * Math.cos(LAT0 * Math.PI / 180);
const truth = (lat, lon, H) => {
  const e = (lon - LON0) * M_PER_DEG_LON;
  const s = -(lat - LAT0) * M_PER_DEG_LAT;
  return apply(H, e, s);
};
const rot = 0.3, sc = 0.8; // 0.8 px per metre, rotated ~17°
const SIM = [sc * Math.cos(rot), -sc * Math.sin(rot), 2000, sc * Math.sin(rot), sc * Math.cos(rot), 1500, 0, 0, 1];
const PERSP = [...SIM.slice(0, 6), 0.00004, -0.00003, 1];

const coords = [[-33.94, 18.40], [-33.96, 18.42], [-33.945, 18.43], [-33.958, 18.395], [-33.95, 18.41], [-33.952, 18.425]];
const pts = (H) => coords.map(([lat, lon]) => { const [x, y] = truth(lat, lon, H); return { x, y, lat, lon }; });

function check(name, fn) {
  try { fn(); console.log(`ok   ${name}`); } catch (e) { console.log(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
}
const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

check('2 points → similarity, recovers an unseen point', () => {
  const f = fitTransform(pts(SIM).slice(0, 2));
  assert.equal(f.model, 'similarity');
  assert.equal(f.dof, 0);
  const [x, y] = f.toPixel(-33.947, 18.405);
  const [tx, ty] = truth(-33.947, 18.405, SIM);
  close(x, tx, 0.5, 'x'); close(y, ty, 0.5, 'y'); // flat-earth approx error is tiny
});

check('6 points → homography recovers perspective, residuals ~0', () => {
  const f = fitTransform(pts(PERSP));
  assert.equal(f.model, 'homography');
  assert.ok(f.rms < 0.5, `rms ${f.rms}`);
  const [x, y] = f.toPixel(-33.955, 18.415);
  const [tx, ty] = truth(-33.955, 18.415, PERSP);
  close(x, tx, 1, 'x'); close(y, ty, 1, 'y');
});

check('similarity on a perspective photo shows a non-zero error', () => {
  const f = fitTransform(pts(PERSP), 'similarity');
  assert.ok(f.rms > 20, `rms ${f.rms}`);
});

check('round trip pixel → lat/lon → pixel', () => {
  const f = fitTransform(pts(PERSP));
  const [lat, lon] = f.toLatLon(1234, 987);
  const [x, y] = f.toPixel(lat, lon);
  close(x, 1234, 1e-6, 'x'); close(y, 987, 1e-6, 'y');
});

check('metres per pixel ≈ 1/0.8 for the similarity map', () => {
  const f = fitTransform(pts(SIM));
  close(f.metresPerPixel(2000, 1500), 1.25, 0.01, 'm/px');
});

check('noisy points give an RMS near the noise level', () => {
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  const noisy = pts(SIM).map((p) => ({ ...p, x: p.x + rnd() * 4, y: p.y + rnd() * 4 })); // ±4 px ≈ ±5 m
  const f = fitTransform(noisy, 'affine');
  assert.ok(f.rms > 0.5 && f.rms < 8, `rms ${f.rms}`);
});

check('collinear points are rejected', () => {
  const line = [0, 1, 2].map((i) => ({ x: 100 * i, y: 100 * i, lat: -33.9 - 0.001 * i, lon: 18.4 + 0.001 * i }));
  assert.equal(fitTransform(line, 'affine').ok, false);
});

check('too few points', () => {
  assert.equal(fitTransform([]).ok, false);
  assert.equal(fitTransform(pts(SIM).slice(0, 3), 'homography').ok, false);
});

check('parse coordinate formats', () => {
  assert.deepEqual(parseLatLon('-33.9628, 18.4098'), [-33.9628, 18.4098]);
  assert.deepEqual(parseLatLon('-33.9628 18.4098'), [-33.9628, 18.4098]);
  const [lat, lon] = parseLatLon(`33°57'46"S 18°24'35"E`);
  close(lat, -33.96278, 1e-4, 'lat'); close(lon, 18.40972, 1e-4, 'lon');
  assert.equal(parseLatLon('hello'), null);
  assert.equal(parseLatLon('95, 10'), null);
});

check('parse a single coordinate', () => {
  assert.equal(parseCoord('-33.9628', 'lat'), -33.9628);
  assert.equal(parseCoord('+18.4098', 'lon'), 18.4098);
  assert.equal(parseCoord('33.9628 S', 'lat'), -33.9628);
  close(parseCoord(`33°57'46"S`, 'lat'), -33.96278, 1e-4, 'dms');
  close(parseCoord('18 24 35 E', 'lon'), 18.40972, 1e-4, 'spaced dms');
  close(parseCoord(`18°24.5'W`, 'lon'), -18.40833, 1e-4, 'decimal minutes');
  assert.equal(parseCoord('33 S', 'lon'), null, 'S is not a longitude');
  assert.equal(parseCoord('-33 S', 'lat'), null, 'sign and hemisphere');
  assert.equal(parseCoord('91', 'lat'), null);
  assert.equal(parseCoord('179.9', 'lon'), 179.9);
  assert.equal(parseCoord('33 61', 'lat'), null, '61 minutes');
  assert.equal(parseCoord('', 'lat'), null);
  assert.equal(parseCoord('abc', 'lat'), null);
});

check('flip sign', () => {
  assert.equal(flipSign('33.96'), '-33.96');
  assert.equal(flipSign('-33.96'), '33.96');
  assert.equal(flipSign(`33°57'46"S`), `33°57'46"N`);
  assert.equal(flipSign('18 24 35 e'), '18 24 35 W');
  assert.equal(flipSign(''), '-');
});
