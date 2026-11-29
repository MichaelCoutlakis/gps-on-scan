# GPS on Scan (prototype)

*You are here, on any map.*

Take a photo of a paper map or info-board map, mark a few points you can identify,
and see your GPS position on it. Fully offline once loaded. Runs in the browser on
iPhone and Android with no app store and no developer mode.

Plain HTML/CSS/JS with no build step, no framework and no dependencies, so every
piece of the PWA is visible.

## Run it locally

```
npm start          # http://localhost:8080
npm test           # checks for the calibration maths
```

In desktop Chrome you can fake GPS under DevTools → ⋮ → More tools → **Sensors** → Location.

## How to use it

1. **Add map photo**: use the camera or pick from the gallery.
2. **Calibrate**: tap a spot you can identify (hut, junction, peak), then either
   - **"I'm standing here"**: uses your current GPS. This works offline, so you can calibrate as you walk, or
   - type its latitude and longitude, e.g. read from a topo map's grid. Each box takes decimal
     degrees (`-33.9628`) or degrees/minutes/seconds (`33°57'46"S`), and **±** flips N/S or E/W
     (the iPhone number keypad has no minus key, so the boxes use the normal keyboard).
     **📋 Paste coordinates** fills both boxes from a copied pair such as `-33.9628, 18.4098`,
     and pasting a pair into either box does the same.
3. With 2 points the map is calibrated. A 3rd point onwards gives an error estimate in metres,
   and red lines show how far off each point is (a wrongly placed point stands out).
4. **◎ Me** follows your position. **☀ Screen on** stops the phone from sleeping.
   Tap anywhere on the map to see its coordinates and how far it is from you.

### Fit models

| Model | Min points | Handles |
|---|---|---|
| Scale + rotate | 2 | photo taken straight on |
| Affine | 3 | also uneven stretch/shear |
| Perspective (homography) | 4 | also a board photographed at an angle, so no separate "straighten" step |

*Auto* uses the simplest model that still leaves spare points to measure the error
(2–3 points → scale + rotate, 4–5 → affine, 6+ → perspective). An exact fit always
reports 0 m error, which tells you nothing. The maths is in [js/geo.js](js/geo.js).

## Files

| File | What it is |
|---|---|
| [index.html](index.html) | The page. Includes the iOS-specific `<meta>`/`<link>` tags |
| [manifest.webmanifest](manifest.webmanifest) | Makes it installable: name, icons, `display: standalone` |
| [sw.js](sw.js) | **Service worker**: caches the app files, so it runs with no network |
| [js/app.js](js/app.js) | UI, GPS (`watchPosition`), wake lock, install prompt, update prompt |
| [js/db.js](js/db.js) | IndexedDB: stores the photos and calibration points on the phone |
| [js/viewer.js](js/viewer.js) | Canvas pan / pinch-zoom / tap |
| [js/geo.js](js/geo.js) | Calibration maths |
| [serve.mjs](serve.mjs) | Dev server with no dependencies |

## PWA notes

**Secure context.** Service workers, geolocation and the camera only work over `https://`
or on `http://localhost`. Opening `index.html` from disk, or from `http://192.168.x.x`
on your phone, won't work.

**Offline = service worker + cache.** On the first visit `sw.js` downloads every file in
its `ASSETS` list. After that, all requests are answered from the cache. If you add a file
to the app, add it to `ASSETS` too, or it will be missing offline.

**Updating is the main gotcha.** Because files are served from the cache, editing them
does nothing until you **change `VERSION` in `sw.js`**. The browser then installs the
new worker in the background, the app shows "A new version is ready → Reload", and
the old cache is deleted. During development you can skip this with DevTools →
Application → Service workers → *Update on reload*.

**User data lives in IndexedDB**, which is separate from the app-file cache, so updates
don't touch it. The app calls `navigator.storage.persist()` to ask not to be evicted.
Safari may clear data for *websites* not used for a few weeks, but apps added to the home
screen are treated as their own app and are much safer. A real version should still have
export/import as a backup.

**Installing**
- *Android (Chrome)*: an **Install** button appears (the `beforeinstallprompt` event), or ⋮ → *Add to Home screen*.
- *iPhone (Safari)*: there's no prompt. Share → **Add to Home Screen**. The app shows a hint for this.
- Open it once from the home screen **while online** before you go. Then you can fly-mode test it.

**Limits of a web app here**
- No background GPS: the screen has to stay on (hence the wake lock button).
- iOS may ask for location permission again more often than a native app would.
- Without network the first GPS fix is slower (no assisted GPS). The fix itself needs no network.

## Trying it on your phone

Your phone needs to reach the app over HTTPS. The easiest options:

1. **GitHub Pages** (recommended): push this folder to a GitHub repo → Settings → Pages →
   deploy from branch. You get `https://<user>.github.io/<repo>/`. Every path in the app is
   relative, so a sub-folder works.
2. Any static host with HTTPS (Netlify drop, Cloudflare Pages…): just upload the folder.
3. A tunnel to your PC (e.g. `cloudflared tunnel --url http://localhost:8080`): fine for a
   quick look, but the URL changes each time, and to the phone a new URL is a new app with empty storage.

(Chrome's USB "port forwarding" would also work, but needs USB debugging, i.e. developer mode on the phone.)

## Ideas not done yet

- Average several GPS fixes when adding an "I'm standing here" point
- Compass / heading arrow (`DeviceOrientationEvent`; iOS needs a permission tap)
- Export / import a map + calibration as a file (backup, sharing with friends)
- Grid-reference input (UTM, national grids) via proj4js
- Track recording; an arrow at the edge of the screen when you're off the map
- Double-tap to zoom, rotate the map to match the compass

## License

[MIT](LICENSE)
