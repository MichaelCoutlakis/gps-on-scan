import * as db from './db.js';
import { fitTransform, parseLatLon, parseCoord, flipSign, formatLatLon, distance, formatDistance, MODEL_LABELS } from './geo.js';
import { Viewer } from './viewer.js';

const $ = (id) => document.getElementById(id);

const state = {
  map: null,          // the open map record (see db.js)
  img: null,          // decoded HTMLImageElement of the open map
  imgUrl: null,
  fit: null,          // result of fitTransform()
  calibrating: false,
  pending: null,      // {x, y} image point waiting for coordinates
  selected: null,     // index of an existing point being edited
  fix: null,          // last GPS fix {lat, lon, acc, time}
  watchId: null,
  follow: false,
  wantWake: false,
  wakeLock: null,
};

const viewer = new Viewer($('viewer'), {
  onTap: handleTap,
  onDraw: drawOverlay,
  onUserMove: () => { if (state.follow) { state.follow = false; updateButtons(); } },
});

// ════════════════════════════════════════════════════════════════════
//  Service worker (offline support + update prompt)
// ════════════════════════════════════════════════════════════════════

if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;

  navigator.serviceWorker.register('./sw.js').then((reg) => {
    const offerUpdate = (worker) =>
      toast('A new version is ready.', 0, 'Reload', () => worker.postMessage('SKIP_WAITING'));

    if (reg.waiting && hadController) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(worker);
        if (worker.state === 'activated') updateStatus();
      });
    });
    // Check for a new version whenever the app comes back to the foreground (fails silently offline).
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch((err) => console.warn('Service worker registration failed', err));

  // The new worker took over: reload so the page runs the new code.
  // (Skipped on the very first install, when there was no old version.)
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) location.reload();
  });
}

// ════════════════════════════════════════════════════════════════════
//  Install prompt
// ════════════════════════════════════════════════════════════════════

const isStandalone = () =>
  matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

let installEvent = null;
// Chrome/Edge/Samsung Internet fire this when the app is installable.
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  $('install-btn').hidden = false;
});
$('install-btn').addEventListener('click', async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice;
  installEvent = null;
  $('install-btn').hidden = true;
});
window.addEventListener('appinstalled', () => { $('install-hint').hidden = true; });

if (isIos && !isStandalone()) {
  // iOS has no install prompt: the user has to do it from the Share menu.
  $('install-hint').hidden = false;
  $('install-hint').innerHTML =
    '<b>Install for offline use:</b> tap the Share button <span aria-hidden="true">⬆︎</span>, then ' +
    '<b>Add to Home Screen</b>. Open it from there before you head out.';
}

// ════════════════════════════════════════════════════════════════════
//  List screen
// ════════════════════════════════════════════════════════════════════

let thumbUrls = [];

async function renderList() {
  const maps = (await db.getAllMaps()).sort((a, b) => b.created - a.created);
  thumbUrls.forEach(URL.revokeObjectURL);
  thumbUrls = [];

  const ul = $('map-list');
  ul.replaceChildren();
  $('empty').hidden = maps.length > 0;

  for (const m of maps) {
    const fit = fitTransform(m.points, m.model);
    const url = URL.createObjectURL(m.thumb);
    thumbUrls.push(url);

    const li = document.createElement('li');
    li.innerHTML = `
      <img alt="">
      <div><div class="name"></div><div class="muted small meta"></div></div>
      <button class="del" aria-label="Delete map">🗑</button>`;
    li.querySelector('img').src = url;
    li.querySelector('.name').textContent = m.name;
    li.querySelector('.meta').textContent = fit.ok
      ? `${m.points.length} points · ${fit.dof > 0 ? `≈${Math.round(fit.rms)} m error` : 'calibrated'}`
      : 'Not calibrated yet';
    li.addEventListener('click', () => openMap(m.id));
    li.querySelector('.del').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete "${m.name}"? This can't be undone.`)) return;
      await db.deleteMap(m.id);
      renderList();
      updateStatus();
    });
    ul.append(li);
  }
}

async function updateStatus() {
  const parts = [];
  parts.push(navigator.onLine ? 'Online' : 'Offline');
  if (navigator.serviceWorker?.controller) parts.push('works offline ✓');
  else if ('serviceWorker' in navigator) parts.push('preparing offline copy…');
  else parts.push('offline not supported in this browser');
  if (navigator.storage?.estimate) {
    const { usage } = await navigator.storage.estimate();
    parts.push(`${(usage / 1e6).toFixed(1)} MB stored`);
  }
  if (navigator.storage?.persisted && await navigator.storage.persisted()) parts.push('persistent');
  $('status-line').textContent = parts.join(' · ');
}
addEventListener('online', updateStatus);
addEventListener('offline', updateStatus);

$('file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    toast('Saving photo…');
    const map = await importPhoto(file);
    await db.putMap(map);
    // Ask the browser not to evict our data under storage pressure.
    // (Chrome decides by itself; Safari grants it more readily to home-screen apps.)
    navigator.storage?.persist?.().catch(() => {});
    hideToast();
    await renderList();
    updateStatus();
    openMap(map.id);
  } catch (err) {
    console.error(err);
    toast(`Couldn't read that image (${err.message}).`, 5000);
  }
});

async function importPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode(); // browsers apply the photo's EXIF rotation here
    // Big phone photos are downscaled: 4096 px is plenty to read a map, and stays under
    // iOS Safari's canvas size limit (~16.7 MP).
    const full = await resizeToJpeg(img, 4096, 0.88);
    const thumb = await resizeToJpeg(img, 256, 0.8);
    const now = new Date();
    return {
      id: crypto.randomUUID(),
      name: `Map ${now.toLocaleDateString()} ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      created: now.getTime(),
      image: full.blob,
      width: full.width,
      height: full.height,
      thumb: thumb.blob,
      points: [],
      model: 'auto',
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function resizeToJpeg(img, maxDim, quality) {
  const s = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
  const width = Math.round(img.naturalWidth * s);
  const height = Math.round(img.naturalHeight * s);
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  c.getContext('2d').drawImage(img, 0, 0, width, height);
  return new Promise((resolve, reject) =>
    c.toBlob((blob) => (blob ? resolve({ blob, width, height }) : reject(new Error('encode failed'))),
      'image/jpeg', quality));
}

// ════════════════════════════════════════════════════════════════════
//  Map screen
// ════════════════════════════════════════════════════════════════════

async function openMap(id, { push = true } = {}) {
  const map = await db.getMap(id);
  if (!map) { showList(); return; }

  state.map = map;
  state.calibrating = map.points.length < 2; // jump straight into calibration for new maps
  state.pending = null;
  state.follow = false;

  if (state.imgUrl) URL.revokeObjectURL(state.imgUrl);
  state.imgUrl = URL.createObjectURL(map.image);
  const img = new Image();
  img.src = state.imgUrl;
  await img.decode();
  state.img = img;

  $('map-title').textContent = map.name;
  $('model-select').value = map.model;
  $('list-screen').hidden = true;
  $('map-screen').hidden = false;
  // Real history entry, so the Android back button / back gesture returns to the list.
  if (push) history.pushState({ map: id }, '', `#map=${id}`);

  viewer.setImage(img);
  refit();
  startGps();
}

function showList() {
  stopGps();
  setWake(false);
  state.map = null;
  state.img = null;
  if (state.imgUrl) URL.revokeObjectURL(state.imgUrl);
  state.imgUrl = null;
  $('map-screen').hidden = true;
  $('list-screen').hidden = false;
  renderList();
  updateStatus();
}

$('back-btn').addEventListener('click', () => {
  if (history.state?.map) history.back();
  else { history.replaceState(null, '', location.pathname); showList(); }
});
addEventListener('popstate', (e) => {
  if (e.state?.map) openMap(e.state.map, { push: false });
  else showList();
});

$('map-title').addEventListener('click', async () => {
  const name = prompt('Map name', state.map.name)?.trim();
  if (!name) return;
  state.map.name = name;
  $('map-title').textContent = name;
  await db.putMap(state.map);
});

async function saveMap() {
  await db.putMap(state.map);
}

function refit() {
  state.fit = fitTransform(state.map.points, state.map.model);
  updatePanels();
  updateChip();
  viewer.redraw();
}

function updatePanels() {
  const n = state.map.points.length;
  const fit = state.fit;

  $('calib-panel').hidden = !state.calibrating;
  $('hint-panel').hidden = state.calibrating || fit.ok;
  $('hint-panel').textContent = 'Not calibrated yet. Tap 📍 Calibrate to add reference points.';

  let text;
  if (n === 0) {
    text = 'Tap a spot you can identify on the map (a junction, hut, peak…), then say where it is.';
  } else if (!fit.ok) {
    text = `${n} point${n === 1 ? '' : 's'}. ${fit.reason}`;
  } else if (fit.dof === 0) {
    text = `${n} points · ${MODEL_LABELS[fit.model]} · exact fit. Add another point to check the accuracy.`;
  } else {
    text = `${n} points · ${MODEL_LABELS[fit.model]} · error ≈ ${Math.round(fit.rms)} m (RMS). ` +
      'Red lines show how far off each point is.';
  }
  $('calib-text').textContent = text;
  updateButtons();
}

function updateButtons() {
  $('calib-btn').classList.toggle('active', state.calibrating);
  $('calib-btn').textContent = state.calibrating ? '✓ Done' : '📍 Calibrate';
  $('locate-btn').classList.toggle('active', state.follow);
  $('wake-btn').classList.toggle('active', !!state.wakeLock);
  $('wake-btn').hidden = !('wakeLock' in navigator);
}

$('calib-btn').addEventListener('click', () => {
  state.calibrating = !state.calibrating;
  state.pending = null;
  updatePanels();
  viewer.redraw();
});

$('model-select').addEventListener('change', async (e) => {
  state.map.model = e.target.value;
  await saveMap();
  refit();
});

$('locate-btn').addEventListener('click', () => {
  if (!state.fix) { toast('Waiting for a GPS fix…'); return; }
  if (!state.fit?.ok) { toast('Calibrate the map first (needs 2+ points).'); return; }
  state.follow = true;
  centreOnFix();
  updateButtons();
});

function centreOnFix() {
  const [x, y] = state.fit.toPixel(state.fix.lat, state.fix.lon);
  viewer.centerOn(x, y);
}

// ── Taps ────────────────────────────────────────────

function hitPoint(sx, sy) {
  const pts = state.map.points;
  for (let i = pts.length - 1; i >= 0; i--) {
    const [px, py] = viewer.imageToScreen(pts[i].x, pts[i].y);
    if (Math.hypot(px - sx, py - sy) < 22) return i;
  }
  return -1;
}

function handleTap({ ix, iy, sx, sy }) {
  const inImage = ix >= 0 && iy >= 0 && ix <= state.img.width && iy <= state.img.height;

  if (state.calibrating) {
    const hit = hitPoint(sx, sy);
    if (hit >= 0) { openPointDialog(hit); return; }
    if (!inImage) return;
    state.pending = { x: ix, y: iy };
    viewer.redraw();
    openPointDialog(null);
    return;
  }

  // Normal mode: tap anywhere to see its coordinates and distance from you.
  if (state.fit?.ok && inImage) {
    const [lat, lon] = state.fit.toLatLon(ix, iy);
    let msg = formatLatLon(lat, lon);
    if (state.fix) msg += ` · ${formatDistance(distance(state.fix.lat, state.fix.lon, lat, lon))} from you`;
    toast(msg, 4000);
  }
}

// ── Point dialog ────────────────────────────────────

const dialog = $('point-dialog');

function openPointDialog(index) {
  state.selected = index;
  $('pd-error').hidden = true;
  const isNew = index === null;
  $('pd-new').hidden = !isNew;
  $('pd-existing').hidden = isNew;

  if (isNew) {
    $('pd-title').textContent = `New calibration point (#${state.map.points.length + 1})`;
    $('pd-info').textContent = '';
    for (const id of ['pd-lat', 'pd-lon']) {
      $(id).value = '';
      $(id).removeAttribute('aria-invalid');
    }
    const gps = $('pd-gps');
    gps.disabled = !state.fix;
    gps.textContent = state.fix
      ? `I'm standing here (GPS ±${Math.round(state.fix.acc)} m)`
      : "I'm standing here (waiting for GPS…)";
  } else {
    const p = state.map.points[index];
    const res = state.fit?.ok && state.fit.dof > 0 ? ` · off by ${Math.round(state.fit.residuals[index])} m` : '';
    $('pd-title').textContent = `Point #${index + 1}`;
    $('pd-info').textContent =
      `${formatLatLon(p.lat, p.lon)} · ${p.source === 'gps' ? `from GPS ±${Math.round(p.acc)} m` : 'typed in'}${res}`;
  }
  dialog.showModal();
}

dialog.addEventListener('close', () => {
  state.pending = null;
  state.selected = null;
  viewer.redraw();
});

async function addPoint(lat, lon, source, acc) {
  state.map.points.push({ x: state.pending.x, y: state.pending.y, lat, lon, source, acc });
  dialog.close();
  await saveMap();
  refit();
}

$('pd-gps').addEventListener('click', () => {
  if (!state.fix) return;
  // A better version would average several fixes while you stand still.
  addPoint(state.fix.lat, state.fix.lon, 'gps', state.fix.acc);
});

// ── Typed coordinates: two boxes, ± buttons, paste ──

const COORD_HELP = 'Use decimal degrees (-33.9628) or degrees, minutes and seconds (33°57\'46"S).';

function showCoordError(msg) {
  $('pd-error').textContent = msg;
  $('pd-error').hidden = !msg;
}

const fmtCoord = (v) => String(+v.toFixed(6));

/** Puts a "lat, lon" pair into both boxes. Returns false if the text isn't a pair. */
function fillPair(text) {
  const ll = parseLatLon(text);
  if (!ll) return false;
  $('pd-lat').value = fmtCoord(ll[0]);
  $('pd-lon').value = fmtCoord(ll[1]);
  for (const id of ['pd-lat', 'pd-lon']) $(id).removeAttribute('aria-invalid');
  showCoordError('');
  return true;
}

$('pd-enter').addEventListener('click', () => {
  // A pair typed into one box (and the other left empty) is split rather than rejected.
  if (!$('pd-lon').value.trim()) fillPair($('pd-lat').value);
  if (!$('pd-lat').value.trim()) fillPair($('pd-lon').value);

  const lat = parseCoord($('pd-lat').value, 'lat');
  const lon = parseCoord($('pd-lon').value, 'lon');
  $('pd-lat').toggleAttribute('aria-invalid', lat === null);
  $('pd-lon').toggleAttribute('aria-invalid', lon === null);
  if (lat === null || lon === null) {
    const which = lat === null && lon === null ? 'either coordinate' : lat === null ? 'the latitude' : 'the longitude';
    showCoordError(`Couldn't read ${which}. ${COORD_HELP}`);
    return;
  }
  addPoint(lat, lon, 'typed');
});

for (const id of ['pd-lat', 'pd-lon']) {
  // Enter would otherwise "submit" the dialog via its Cancel button.
  $(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('pd-enter').click(); }
  });
  // Pasting a whole "lat, lon" pair into either box fills both.
  $(id).addEventListener('paste', (e) => {
    if (fillPair(e.clipboardData?.getData('text') ?? '')) e.preventDefault();
  });
  $(id).addEventListener('input', () => $(id).removeAttribute('aria-invalid'));
}

for (const btn of document.querySelectorAll('.sign-btn')) {
  btn.addEventListener('click', () => {
    const input = $(btn.dataset.for);
    input.value = flipSign(input.value);
    input.removeAttribute('aria-invalid');
  });
}

// Reading the clipboard needs a tap from the user. iOS then shows its own "Paste" bubble
// to confirm, and Android Chrome may ask for permission once.
$('pd-paste').hidden = !navigator.clipboard?.readText;
$('pd-paste').addEventListener('click', async () => {
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    showCoordError("Couldn't read the clipboard. Long-press a box and paste instead.");
    return;
  }
  if (!fillPair(text)) {
    const shown = text.trim().slice(0, 40);
    showCoordError(shown
      ? `The clipboard holds "${shown}", which isn't a pair of coordinates.`
      : 'The clipboard is empty.');
  }
});

$('pd-delete').addEventListener('click', async () => {
  state.map.points.splice(state.selected, 1);
  dialog.close();
  await saveMap();
  refit();
});

// ── Drawing on top of the photo ─────────────────────

function drawOverlay(ctx, v) {
  if (!state.map) return;
  const fit = state.fit;

  // Calibration points (always shown while calibrating, faint otherwise)
  ctx.globalAlpha = state.calibrating ? 1 : 0.5;
  state.map.points.forEach((p, i) => {
    const [sx, sy] = v.imageToScreen(p.x, p.y);
    if (fit?.ok && fit.dof > 0) {
      // Line from where you tapped to where the fitted transform puts that coordinate
      const [qx, qy] = v.imageToScreen(...fit.toPixel(p.lat, p.lon));
      ctx.strokeStyle = '#e53935';
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(qx, qy); ctx.stroke();
    }
    ctx.fillStyle = '#f57c00';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(sx, sy, 11, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(i + 1), sx, sy + 0.5);
  });
  ctx.globalAlpha = 1;

  // Spot just tapped, waiting for coordinates
  if (state.pending) {
    const [sx, sy] = v.imageToScreen(state.pending.x, state.pending.y);
    ctx.strokeStyle = '#f57c00';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(sx - 16, sy); ctx.lineTo(sx + 16, sy);
    ctx.moveTo(sx, sy - 16); ctx.lineTo(sx, sy + 16);
    ctx.stroke();
  }

  // You are here
  if (fit?.ok && state.fix) {
    const [px, py] = fit.toPixel(state.fix.lat, state.fix.lon);
    const [sx, sy] = v.imageToScreen(px, py);
    const r = (state.fix.acc / fit.metresPerPixel(px, py)) * v.scale;
    if (Number.isFinite(r)) {
      ctx.fillStyle = 'rgba(26, 115, 232, 0.15)';
      ctx.strokeStyle = 'rgba(26, 115, 232, 0.6)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(sx, sy, Math.max(r, 9), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
    ctx.fillStyle = '#1a73e8';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(sx, sy, 8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
}

// ════════════════════════════════════════════════════════════════════
//  GPS
// ════════════════════════════════════════════════════════════════════

function startGps() {
  if (!('geolocation' in navigator)) { setChip('No GPS', 'bad'); return; }
  if (state.watchId !== null) return;
  setChip('GPS…');
  // enableHighAccuracy = use the GNSS chip, not just Wi-Fi/cell positioning.
  // No network is needed for this; the first fix just takes longer without it.
  state.watchId = navigator.geolocation.watchPosition(onFix, onGpsError, {
    enableHighAccuracy: true,
    maximumAge: 0,
  });
}

function stopGps() {
  if (state.watchId !== null) navigator.geolocation.clearWatch(state.watchId);
  state.watchId = null;
}

function onFix(pos) {
  const { latitude, longitude, accuracy } = pos.coords;
  state.fix = { lat: latitude, lon: longitude, acc: accuracy, time: pos.timestamp };
  updateChip();
  if (state.follow && state.fit?.ok) centreOnFix();
  viewer.redraw();
}

function onGpsError(err) {
  if (err.code === err.PERMISSION_DENIED) setChip('GPS blocked', 'bad');
  else setChip('No GPS signal', 'bad');
}

function updateChip() {
  const f = state.fix;
  if (!f) return;
  const cls = f.acc <= 15 ? 'good' : f.acc <= 50 ? 'ok' : 'bad';
  let text = `±${Math.round(f.acc)} m`;
  if (state.fit?.ok && state.img) {
    const [x, y] = state.fit.toPixel(f.lat, f.lon);
    if (!(x >= 0 && y >= 0 && x <= state.img.width && y <= state.img.height)) text = `Off map · ${text}`;
  }
  setChip(text, cls);
}

function setChip(text, cls = '') {
  const chip = $('gps-chip');
  chip.textContent = text;
  chip.className = `chip ${cls}`;
}

// ════════════════════════════════════════════════════════════════════
//  Keep the screen on (a web app can't track GPS with the screen off)
// ════════════════════════════════════════════════════════════════════

async function setWake(on) {
  state.wantWake = on;
  if (on && !state.wakeLock && 'wakeLock' in navigator) {
    try {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; updateButtons(); });
    } catch (err) {
      state.wantWake = false;
      toast(`Couldn't keep the screen on: ${err.message}`, 4000);
    }
  } else if (!on && state.wakeLock) {
    await state.wakeLock.release();
    state.wakeLock = null;
  }
  updateButtons();
}

$('wake-btn').addEventListener('click', () => setWake(!state.wakeLock));
// The OS drops the wake lock when the app is hidden; take it back when we return.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.wantWake && state.map) setWake(true);
});

// ════════════════════════════════════════════════════════════════════
//  Toast
// ════════════════════════════════════════════════════════════════════

let toastTimer = 0;

function toast(text, ms = 2500, actionLabel, action) {
  clearTimeout(toastTimer);
  $('toast-text').textContent = text;
  const btn = $('toast-btn');
  btn.hidden = !actionLabel;
  btn.textContent = actionLabel || '';
  btn.onclick = () => { hideToast(); action?.(); };
  $('toast').hidden = false;
  if (ms) toastTimer = setTimeout(hideToast, ms);
}

function hideToast() {
  $('toast').hidden = true;
}

// ════════════════════════════════════════════════════════════════════
//  Start
// ════════════════════════════════════════════════════════════════════

renderList();
updateStatus();
const deepLink = location.hash.match(/^#map=(.+)$/);
if (deepLink) {
  // Put the list underneath in history, so "back" goes to the list rather than out of the app.
  history.replaceState(null, '', location.pathname);
  openMap(deepLink[1]);
}
