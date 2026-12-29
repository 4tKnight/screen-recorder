# Lesson Recorder

Records your screen, webcam and microphone in the browser and saves an MP4 to a folder you choose.
Everything stays on this computer.

    npm install      # first time only
    npm run dev      # then open http://localhost:5173 in Google Chrome

Use Google Chrome. Safari has two known problems: it squeezes the webcam when no background effect is on,
and it sometimes captures the screen at 640x400.

Always use that same address and browser: recordings and settings belong to them.

- `npm run build` makes a static site in `dist/`. Hosted copies must use https.
- `npm test` drives the built app in Chrome with fake devices (run the build first; needs ffmpeg).

## How it fits together

- `recorder.ts` records separate screen and camera files into the browser's private storage, written
  about once a second so a crash loses very little. The screen file has all the sound.
  `cameraOffsetMs` in `meta.json` lines the two up.
- `compose.ts` draws a finished frame. The editor preview and the export both use it.
- `export.worker.ts` makes the MP4 (H.264 and AAC, 30 fps, up to the chosen resolution) with
  [Mediabunny](https://mediabunny.dev). It never overwrites a file it did not make itself.
- `settings.ts` holds what new recordings start with. `bubble-controls.ts` is shared by the settings
  page and the editor.
- `blur.ts` blurs in plain code, because Safari ignores the canvas's own blur without any error.
- `cutout.ts` separates you from your room for background effects, with Google's MediaPipe. The engine
  and models are in `public/mediapipe` (Apache 2.0), so nothing is fetched from elsewhere. Effects are
  added when the MP4 is made: the original camera file always shows the real room.
- `exporter.ts` queues exports and pauses them while recording. The preview and the list both show its
  progress.
- `style.css` holds the look, which follows the Deebug Institute site. `DESIGN.md` explains it.
