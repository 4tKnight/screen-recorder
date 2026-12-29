// Drives the built app in real Chrome with Chrome's fake camera, mic and screen.
// Scenarios that measure frame timing or use the graphics card heavily run alone: several Chromes encoding at once
// drop frames, which would look like a recorder bug. The rest run two at a time.
// Usage: npm test            (all scenarios)
//        npm test -- crash   (just the named ones)
//        npm test -- long    (export speed and drift, not in the default run)
// Set RECORDER_URL to test a server that is already running.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const out = new URL('./output/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const PORT = 4179;
const url = process.env.RECORDER_URL ?? `http://localhost:${PORT}/`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The native folder picker cannot be automated, so a private folder stands in for it.
// The editor's videos are never put on the page, so keep hold of them.
const hooks = () => {
  window.showDirectoryPicker = async () =>
    (await navigator.storage.getDirectory()).getDirectoryHandle('My lessons', { create: true });
  window.videos = [];
  // Every stage the preview's status bar goes through, in order.
  window.stages = [];
  document.addEventListener('DOMContentLoaded', () => {
    const bar = document.getElementById('progress');
    new MutationObserver(() => window.stages.push(`${bar.dataset.state}:${document.getElementById('editor').hidden ? 'closed' : 'open'}`))
      .observe(bar, { attributes: true, attributeFilter: ['data-state'] });
  });
  const create = document.createElement.bind(document);
  document.createElement = (tag, o) => {
    const el = create(tag, o);
    if (tag === 'video') window.videos.push(el);
    return el;
  };
};

/** A real face, as the background effect needs a person to find. */
function personClip() {
  const path = join(out, 'person.mjpeg');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-i', new URL('./fixtures/portrait.jpg', import.meta.url).pathname,
    '-vf', 'crop=820:461:0:0,scale=1280:720', '-t', '2', '-r', '30', '-q:v', '3', '-pix_fmt', 'yuvj420p', path]);
  return path;
}
async function launch(profile, args = []) {
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: true,
    viewport: { width: 1200, height: 860 },
    acceptDownloads: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', ...args],
  });
  const page = ctx.pages()[0];
  page.setDefaultTimeout(15000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !m.text().startsWith('INFO:') && page.errors.push(m.text()));
  await page.addInitScript(hooks);
  await page.goto(url);
  await page.waitForFunction(() => document.getElementById('camera').options.length > 1);
  return { ctx, page };
}
const state = (page, s) => page.waitForSelector(`body[data-state=${s}]`);
async function start(page, title) {
  await page.fill('#title', title);
  await page.click('#start');
  await state(page, 'recording');
}
async function stop(page) {
  await page.click('#stop');
  await state(page, 'setup');
  await page.waitForSelector('#editor:not([hidden])');
}
const useFolder = async (page) => {
  await page.click('nav a[href="#settings"]');
  await page.click('#folder');
  await page.waitForSelector('#folder-name:text-is("My lessons")');
  await page.click('nav a[href="#record"]');
};
const saved = (page, name) => page.waitForSelector(`.status:text-is("Saved as ${name} in My lessons")`, { timeout: 40000 });
const files = (page) => page.evaluate(async () => {
  const dir = await window.showDirectoryPicker();
  const list = {};
  for await (const [name, h] of dir.entries()) list[name] = (await h.getFile()).size;
  return list;
});
async function fetchMp4(page, name, as) {
  const b64 = await page.evaluate(async (name) => {
    const f = await (await (await window.showDirectoryPicker()).getFileHandle(name)).getFile();
    return new Promise((r) => {
      const fr = new FileReader();
      fr.onload = () => r(fr.result.split(',')[1]);
      fr.readAsDataURL(f);
    });
  }, name);
  const path = join(out, as);
  writeFileSync(path, Buffer.from(b64, 'base64'));
  return path;
}
/** Small RGB copy of the frame showing at a time, for comparing pictures. */
const W = 160, H = 90;
const still = (path, t) => execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', path, '-frames:v', '1',
  '-vf', `scale=${W}:${H}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
async function previewAt(page, t, png) {
  await page.evaluate(async (t) => {
    await Promise.all(window.videos.slice(-2).map((v, i) => new Promise((r) => {
      v.addEventListener('seeked', r, { once: true });
      if (i === 0) v.currentTime = t;
      setTimeout(r, 1500);
    })));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, t);
  const data = await page.evaluate(() => document.getElementById('canvas').toDataURL('image/png').split(',')[1]);
  const path = join(out, png);
  writeFileSync(path, Buffer.from(data, 'base64'));
  return still(path, 0);
}
const difference = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;
/** The index must come before the media so LMS playback starts quickly. */
function indexFirst(path) {
  const b = readFileSync(path);
  return b.indexOf('moov') > 0 && b.indexOf('moov') < b.indexOf('mdat');
}
async function save(page, label, name) {
  const [d] = await Promise.all([
    page.waitForEvent('download', (d) => !d.suggestedFilename().endsWith('.mp4')),
    page.click(`#editor button:text-is("${label}")`),
  ]);
  const path = join(out, name);
  await d.saveAs(path);
  return path;
}
function probe(path) {
  const json = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_name,codec_type,width,height:packet=codec_type,pts_time', '-of', 'json', path], { maxBuffer: 1e9 }));
  const span = (type) => {
    const t = json.packets.filter((p) => p.codec_type === type).map((p) => +p.pts_time);
    let gap = 0;
    for (let i = 1; i < t.length; i++) gap = Math.max(gap, t[i] - t[i - 1]);
    return { count: t.length, first: Math.min(...t), last: Math.max(...t), gap };
  };
  return { streams: json.streams, video: span('video'), audio: span('audio') };
}
/** Times at which the fake mic's once-a-second beep starts. */
function beeps(path) {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '8000', '-f', 'f32le', '-'], { maxBuffer: 1e9 });
  const a = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
  const peak = a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const found = [];
  a.forEach((v, i) => {
    if (Math.abs(v) > peak * 0.3 && (!found.length || i / 8000 - found.at(-1) > 0.4)) found.push(i / 8000);
  });
  return found;
}
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b} (allowed ${tol})`);

const scenarios = {
  // Record, pause, resume, stop: files valid, paused time excluded, camera follows the screen.
  async basic({ page }) {
    await useFolder(page);
    await page.screenshot({ path: join(out, 'setup.png') });
    await start(page, 'Fractions: part 1/2');
    const loudest = await page.evaluate(async () => {
      const bar = document.querySelector('#live .meter span');
      let max = 0;
      for (let i = 0; i < 80; i++) {
        max = Math.max(max, +bar.style.transform.match(/[\d.]+/)[0]);
        await new Promise((r) => setTimeout(r, 50));
      }
      return max;
    });
    assert.ok(loudest > 0.2, `mic meter peaked at ${loudest}`);
    await page.screenshot({ path: join(out, 'recording.png') });
    await page.click('#pause');
    await state(page, 'paused');
    await sleep(3000);
    await page.click('#pause');
    await state(page, 'recording');
    await sleep(3000);
    await stop(page);
    await page.waitForFunction(() => Number.isFinite(window.videos.at(-1).duration));
    const dur = await page.evaluate(() => window.videos.at(-2).duration);
    const diff = await page.evaluate(async () => {
      const [s, c] = window.videos.slice(-2);
      s.currentTime = 3;
      await new Promise((r) => s.addEventListener('seeked', r, { once: true }));
      document.getElementById('play').click();
      await new Promise((r) => setTimeout(r, 1500));
      return { s: s.currentTime, c: c.currentTime };
    });
    assert.ok(diff.s > 4, `seek and play reached ${diff.s}`);
    near(diff.s, diff.c, 0.25, 'camera follows screen');
    await page.screenshot({ path: join(out, 'player.png') });
    const screen = probe(await save(page, 'Screen', 'basic-screen.webm'));
    const camera = probe(await save(page, 'Camera', 'basic-camera.webm'));
    for (const f of [screen, camera]) {
      assert.deepEqual(f.streams.map((s) => s.codec_type).sort(), ['audio', 'video']);
      near(f.video.last, f.audio.last, 0.3, 'audio and video end together');
      assert.ok(f.audio.gap < 0.3, `audio gap ${f.audio.gap}`);
      assert.ok(f.video.gap < 0.5, `video gap ${f.video.gap}`);
    }
    near(screen.video.last, camera.video.last, 0.3, 'screen and camera length');
    near(screen.video.last, 7.3, 1, 'paused time is left out');
    near(dur, screen.video.last, 0.3, 'player duration');
    await page.click('#player-close');
    await saved(page, 'Fractions- part 1-2.mp4');
    await page.screenshot({ path: join(out, 'library.png') });
    const offset = await page.evaluate(async () => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('recordings');
      for await (const dir of root.values())
        return JSON.parse(await (await (await dir.getFileHandle('meta.json')).getFile()).text()).cameraOffsetMs;
    });
    const a = beeps(join(out, 'basic-screen.webm'));
    const b = beeps(join(out, 'basic-camera.webm'));
    assert.ok(a.length >= 4 && b.length >= 4, `beeps ${a.length} ${b.length}`);
    // Beeps are 1s apart, so compare each with the nearest one in the other file.
    const errors = a.map((t) => b.map((u) => t - u - offset / 1000).sort((x, y) => Math.abs(x) - Math.abs(y))[0]).slice(1, -1);
    for (const e of errors) near(e, 0, 0.1, 'screen and camera sound line up');
    return { screen: screen.video, camera: camera.video, playerDiff: diff, offsetMs: offset, syncErrors: errors, loudest };
  },

  // Kill Chrome mid-recording: what was recorded must still be there and playable.
  async crash({ page, profile, relaunch }) {
    await page.evaluate(() => localStorage.setItem('settings', JSON.stringify({ bubble: { shape: 'portrait' } })));
    await start(page, 'Crash');
    await sleep(8000);
    execFileSync('pkill', ['-9', '-f', profile]); // only this test's temporary Chrome
    await sleep(1500);
    page = await relaunch();
    await page.waitForSelector('text=The browser closed during this recording');
    await page.click('button:text-is("Open")');
    await page.waitForFunction(() => window.videos.at(-2)?.duration > 5);
    const f = probe(await save(page, 'Screen', 'crash-screen.webm'));
    assert.ok(f.video.last > 6, `kept ${f.video.last}s of about 8s`);
    await page.click('#player-close');
    await useFolder(page);
    await page.click('#list button:text-is("Save MP4")');
    await saved(page, 'Crash.mp4');
    const shape = await page.evaluate(async () => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('recordings');
      for await (const dir of root.values())
        return JSON.parse(await (await (await dir.getFileHandle('meta.json')).getFile()).text()).saved.edit.bubble.shape;
    });
    assert.equal(shape, 'portrait', 'a recovered recording uses the look from Settings');
    const m = probe(await fetchMp4(page, 'Crash.mp4', 'crash.mp4'));
    near(m.video.last, f.video.last, 0.3, 'recovered MP4 length');
    return { keptSeconds: f.video.last, mp4: m.video.last };
  },

  // Another tab in front: no gaps allowed. Note that Playwright keeps reporting the
  // recorder tab as visible, so real hidden-tab throttling needs a manual check.
  async otherTab({ ctx, page }) {
    await start(page, 'Background');
    const other = await ctx.newPage();
    await other.goto('about:blank');
    await other.bringToFront();
    await sleep(10000);
    const hidden = await page.evaluate(() => document.visibilityState);
    await page.bringToFront();
    await stop(page);
    const f = probe(await save(page, 'Screen', 'other-screen.webm'));
    const c = probe(await save(page, 'Camera', 'other-camera.webm'));
    for (const x of [f, c]) assert.ok(x.video.gap < 0.5 && x.audio.gap < 0.3, `gaps ${x.video.gap} ${x.audio.gap}`);
    return { visibilityWhileRecording: hidden, screen: f.video, camera: c.video };
  },

  // No camera, no mic, then sharing is stopped from the browser's own bar.
  async screenOnly({ page }) {
    await page.selectOption('#camera', 'none');
    await page.selectOption('#mic', 'none');
    await page.evaluate(() => {
      const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getDisplayMedia = async (o) => (window.shared = await real(o));
    });
    await start(page, 'Screen only');
    await sleep(4000);
    await page.evaluate(() => {
      const t = window.shared.getVideoTracks()[0];
      t.stop();
      t.dispatchEvent(new Event('ended'));
    });
    await state(page, 'setup');
    // No folder chosen, so the MP4 must arrive as an ordinary download.
    const mp4 = page.waitForEvent('download', (d) => d.suggestedFilename() === 'Screen only.mp4');
    await page.waitForSelector('#editor:not([hidden])');
    assert.equal(await page.locator('[data-needs-camera]:visible').count(), 0);
    const f = probe(await save(page, 'Screen', 'only-screen.webm'));
    await (await mp4).saveAs(join(out, 'only.mp4'));
    near(probe(join(out, 'only.mp4')).video.last, f.video.last, 0.3, 'downloaded MP4 length');
    await page.click('#player-close');
    await page.waitForSelector('.status:text-is("Saved as Screen only.mp4 in Downloads")');
    assert.ok(f.video.last > 3 && f.audio.last > 3, JSON.stringify(f));
    await page.click('button:text-is("Delete")');
    await page.click('button:text-is("Delete originals? The MP4 stays")');
    await page.waitForSelector('#empty:not([hidden])');
    return { video: f.video, audio: f.audio };
  },
};

scenarios.edit = async ({ page }) => {
  await useFolder(page);
  await start(page, 'Edited');
  await sleep(9000);
  await stop(page);
  const source = await save(page, 'Screen', 'edit-source.webm');
  await page.waitForSelector('#editor');

  // First 3s camera only, then both, trimmed to 1s..8s, square bubble top left.
  const to = (t) => page.evaluate(async (t) => {
    const v = window.videos.at(-2);
    v.currentTime = t;
    await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
  }, t);
  await to(0);
  await page.click('[data-view=camera]');
  await to(3);
  await page.click('[data-view=both]');
  await to(1);
  await page.click('#trim-start');
  await to(8);
  await page.click('#trim-end');
  await page.click('#editor [data-shape=square]');
  await page.click('#editor [data-corner="0,0"]');
  // Drag the bubble right by a quarter of the picture.
  const box = await page.locator('#canvas').boundingBox();
  await to(5);
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.15);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.15, { steps: 4 });
  await page.mouse.up();
  await page.screenshot({ path: join(out, 'editor.png') });
  const previews = [[2, await previewAt(page, 2.02, 'preview-2.png')], [5, await previewAt(page, 5.02, 'preview-5.png')]];
  // By now the automatic MP4 is done, and lacks these edits.
  await page.waitForSelector('#progress[data-state=unsaved]:has-text("Your changes are not in the MP4 yet")', { timeout: 40000 });
  assert.match((await page.evaluate(() => window.stages)).join(), /^loading:closed,saving:open,(saved:open,)?unsaved:open$/);
  await page.evaluate(() => { window.stages.length = 0; });
  await page.click('#save-mp4');
  await page.waitForSelector('#progress[data-state=saving]');
  assert.ok(await page.locator('#save-mp4').isDisabled(), 'nothing new to save');
  await page.waitForFunction(() => /^[1-9]\d?%$/.test(document.getElementById('progress-percent').textContent));
  assert.ok(await page.evaluate(() => document.getElementById('progress-bar').value > 0));
  await page.screenshot({ path: join(out, 'progress-saving.png') });
  // A change made while saving can be saved straight away, then put back.
  await page.click('#editor [data-shape=portrait]');
  await page.waitForFunction(() => !document.getElementById('save-mp4').disabled);
  await page.click('#editor [data-shape=square]');
  await page.waitForSelector('#progress[data-state=saved]:has-text("Edited.mp4 is in My lessons")', { timeout: 40000 });
  await page.screenshot({ path: join(out, 'progress-saved.png') });
  assert.ok(await page.locator('#save-mp4').isEnabled());
  await page.click('#player-close');
  await saved(page, 'Edited.mp4');
  assert.deepEqual(Object.keys(await files(page)), ['Edited.mp4'], 'the untouched first export is replaced');

  const path = await fetchMp4(page, 'Edited.mp4', 'edited.mp4');
  const m = probe(path);
  assert.deepEqual(m.streams.map((s) => s.codec_name).sort(), ['aac', 'h264']);
  assert.ok(indexFirst(path), 'index at the front of the file');
  near(m.video.count, 210, 1, 'frames in 7s at 30fps');
  near(m.video.last, m.audio.last, 0.1, 'sound and picture end together');
  const matches = previews.map(([t, image]) => difference(image, still(path, t - 1 + 0.02)));
  for (const d of matches) assert.ok(d < 8, `export differs from preview by ${matches}`);
  const other = difference(previews[0][1], previews[1][1]);
  assert.ok(other > 12, `the two views should look different: ${other}`);

  // Beeps must sit exactly one second (the trim) earlier than in the original.
  const src = beeps(source);
  const errors = beeps(path).slice(1, -1).map((t) =>
    src.map((u) => t + 1 - u).sort((x, y) => Math.abs(x) - Math.abs(y))[0]);
  assert.ok(errors.length >= 3);
  for (const e of errors) near(e, 0, 0.05, 'sound stays in sync with the original');

  // Someone else's file with that name must survive.
  await page.evaluate(async () => {
    const h = await (await window.showDirectoryPicker()).getFileHandle('Edited.mp4');
    const w = await h.createWritable();
    await w.write('not ours');
    await w.close();
  });
  await page.click('#list button:text-is("Save MP4")');
  await saved(page, 'Edited (2).mp4');
  assert.equal((await files(page))['Edited.mp4'], 8, 'a changed file is never overwritten');

  // Cancelling leaves nothing behind.
  await page.evaluate(async () => (await window.showDirectoryPicker()).removeEntry('Edited (2).mp4'));
  await page.click('#list button:text-is("Save MP4")');
  await page.click('#list button:text-is("Cancel")');
  await page.waitForFunction(async () => {
    const names = [];
    for await (const n of (await window.showDirectoryPicker()).keys()) names.push(n);
    return names.join() === 'Edited.mp4';
  });
  return { matches, viewsDiffer: other, audioErrors: errors };
};

// The theme follows the computer until the button is used, then stays as chosen.
scenarios.theme = async ({ page }) => {
  const bg = () => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  const light = 'rgb(245, 245, 244)', dark = 'rgb(20, 20, 20)';
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction((c) => getComputedStyle(document.documentElement).backgroundColor === c, dark); // Follows the computer.
  await page.screenshot({ path: join(out, 'theme-dark.png') });
  await page.click('#theme');
  assert.equal(await bg(), light, 'button switches to light');
  await page.reload();
  assert.equal(await bg(), light, 'choice survives a reload');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.click('#theme');
  assert.equal(await bg(), dark, 'button switches to dark');
  await page.click('#theme');
  await page.waitForFunction(() => document.getElementById('camera').options.length > 1);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(out, 'theme-light.png') });
  await page.setViewportSize({ width: 360, height: 700 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scrolling');
  await page.screenshot({ path: join(out, 'theme-narrow.png') });
  return {};
};

// Settings survive a reload, shape new recordings, and are not changed by editing one.
scenarios.settings = async ({ page }) => {
  assert.ok(await page.locator('.browser-note').isHidden(), 'no browser advice in Chrome itself');
  const captured = () => page.evaluate(() => window.asked.video);
  await useFolder(page);
  await page.click('nav a[href="#settings"]');
  await page.waitForSelector('.studio', { state: 'hidden' });
  await page.selectOption('#resolution', '720');
  assert.match(await page.textContent('#resolution-hint'), /whole screen gives about \d+ × \d+\./);
  assert.equal(await page.locator('[data-shape=wide]').count(), 0);
  await page.click('#settings [data-shape=portrait]');
  await page.click('#settings [data-corner="0,0"]');
  const box = await page.locator('#settings-canvas').boundingBox();
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.15);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4, { steps: 4 });
  await page.mouse.up();
  assert.equal(await page.textContent('#settings [data-size-points] .on'), '4', 'the default size is a point');
  await page.locator('#settings [data-size]').fill('9');
  assert.equal(await page.textContent('#settings [data-size-points] .on'), '9');
  await page.click('#settings [data-size-points] button:text-is("6")');
  assert.equal(await page.inputValue('#settings [data-size]'), '6');
  await page.screenshot({ path: join(out, 'settings.png') });
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('settings')));
  const before = await stored();
  assert.equal(before.resolution, 720);
  assert.equal(before.bubble.size, 0.387);
  assert.ok(before.bubble.x > 0.2 && before.bubble.y > 0.2, 'dragging moved it');

  await page.reload();
  await page.waitForFunction(() => document.getElementById('camera').options.length > 1);
  assert.equal(await page.inputValue('#resolution'), '720');
  await page.setViewportSize({ width: 420, height: 860 });
  await page.screenshot({ path: join(out, 'settings-narrow.png'), fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scrolling');
  await page.setViewportSize({ width: 1200, height: 860 });
  await page.click('nav a[href="#record"]');
  await page.waitForSelector('#summary-resolution:text-is("720p")');
  await page.evaluate(() => {
    const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getDisplayMedia = (o) => ((window.asked = { video: o.video }), real(o));
  });
  await start(page, 'Small');
  await sleep(3000);
  await stop(page);
  assert.deepEqual([(await captured()).width.max, (await captured()).height.max], [1280, 720]);
  const shown = await page.textContent('#picture-size');
  const preview = await previewAt(page, 2.02, 'settings-preview.png');
  await page.click('#editor [data-corner="1,1"]');
  await page.click('#player-close');
  assert.deepEqual(await stored(), before, 'editing one recording leaves the settings alone');
  await page.waitForSelector('.status:has-text("Saved as Small.mp4")', { timeout: 40000 });
  const path = await fetchMp4(page, 'Small.mp4', 'small.mp4');
  const v = probe(path).streams.find((s) => s.codec_type === 'video');
  assert.ok(v.width <= 1280 && v.height <= 720, `${v.width}x${v.height}`);
  assert.equal(shown, `${v.width} × ${v.height}`, 'the preview names the real size');
  await page.waitForSelector(`#list li:has-text("Small"):has-text("${shown}")`);
  const d = difference(preview, still(path, 2.02));
  assert.ok(d < 8, `automatic MP4 uses the chosen layout: ${d}`);
  await page.evaluate(() => (location.hash = '#settings'));
  await page.waitForSelector('#settings', { state: 'visible' });

  // 4K: what the browser captured above 1080p must reach the MP4 at that size.
  await page.selectOption('#resolution', '2160');
  await page.click('nav a[href="#record"]');
  await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 3840; c.height = 2160;
    const x = c.getContext('2d');
    let n = 0;
    setInterval(() => { x.fillStyle = `hsl(${n++ * 5} 60% 50%)`; x.fillRect(0, 0, 3840, 2160); }, 33);
    navigator.mediaDevices.getDisplayMedia = async () => c.captureStream(30);
  });
  await start(page, 'Large');
  await page.waitForSelector('#sources:has-text("Screen at 3840 × 2160")');
  await page.screenshot({ path: join(out, 'live-size.png') });
  await sleep(2000);
  await stop(page);
  await page.waitForSelector('#picture-size:text-is("3840 × 2160")');
  await page.screenshot({ path: join(out, 'preview-size.png') });
  await page.click('#player-close');
  await saved(page, 'Large.mp4');
  await page.screenshot({ path: join(out, 'list-size.png'), fullPage: true });
  const big = probe(await fetchMp4(page, 'Large.mp4', 'large.mp4')).streams.find((s) => s.codec_type === 'video');
  assert.deepEqual([big.width, big.height], [3840, 2160]);
  return { small: [v.width, v.height], layoutDifference: d, large: [big.width, big.height] };
};

// Background effects: color, blur and image reach the MP4, and the room never shows by accident.
scenarios.background = async ({ ctx, page }) => {
  await useFolder(page);
  await page.click('nav a[href="#settings"]');
  await page.click('#settings [data-default-view=camera]');
  await page.click('#settings [data-kind=color]');
  await page.click('#settings [data-color="#27406b"]');
  const px = (sel, x, y) => page.evaluate(([sel, x, y]) => {
    const c = document.querySelector(sel);
    return [...c.getContext('2d').getImageData(c.width * x, c.height * y, 1, 1).data].slice(0, 3);
  }, [sel, x, y]);
  const close = (a, b, tol) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
  const navy = [0x27, 0x40, 0x6b];
  const until = async (sel, want) => {
    for (let i = 0; i < 100; i++) {
      if (close(await px(sel, 0.05, 0.1), want, 12)) return;
      await sleep(150);
    }
    assert.fail(`corner is ${await px(sel, 0.05, 0.1)}, wanted ${want}`);
  };
  await until('#settings-canvas', navy);
  assert.ok(!close(await px('#settings-canvas', 0.5, 0.6), navy, 40), 'the face is still there');
  await page.screenshot({ path: join(out, 'bg-settings.png'), fullPage: true });

  await page.click('nav a[href="#record"]');
  await page.waitForSelector('text=with a plain background');
  await start(page, 'Backdrop');
  await sleep(4000);
  await stop(page);
  await until('#canvas', navy);
  const preview = await previewAt(page, 2.02, 'bg-preview.png');
  await page.click('#player-close');
  await saved(page, 'Backdrop.mp4');
  const at = (path, x, y) => {
    const f = still(path, 2.02);
    const i = (Math.floor(y * H) * W + Math.floor(x * W)) * 3;
    return [...f.subarray(i, i + 3)];
  };
  let path = await fetchMp4(page, 'Backdrop.mp4', 'bg-color.mp4');
  assert.ok(close(at(path, 0.05, 0.1), navy, 14), `MP4 corner ${at(path, 0.05, 0.1)}`);
  const same = difference(preview, still(path, 2.02));
  assert.ok(same < 8, `MP4 differs from preview by ${same}`);

  // An uploaded image, then taken off the list while the recording still uses it.
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=0xd060a0:s=2400x1600', '-frames:v', '1', join(out, 'pink.png')]);
  writeFileSync(join(out, 'broken.png'), 'not an image');
  await page.click('#list button:text-is("Open")');
  await page.click('#editor [data-kind=image]');
  await page.setInputFiles('#editor [data-upload]', join(out, 'broken.png'));
  await page.waitForSelector('#editor [data-image-problem]:has-text("could not be read")');
  await page.setInputFiles('#editor [data-upload]', join(out, 'pink.png'));
  const pink = [0xd0, 0x60, 0xa0];
  await until('#canvas', pink);
  await page.screenshot({ path: join(out, 'bg-editor.png') });
  await page.click('#player-close');
  await page.click('nav a[href="#settings"]');
  await page.click('#settings [data-kind=image]');
  await until('#settings-canvas', pink);
  await page.click('#settings [aria-label="Remove pink"]');
  await page.waitForSelector('#settings [data-kind=blur][aria-pressed=true]');
  await page.click('nav a[href="#record"]');
  await page.click('#list button:text-is("Save MP4")');
  await page.waitForSelector('.status:has-text("Saving MP4")');
  await saved(page, 'Backdrop.mp4');
  path = await fetchMp4(page, 'Backdrop.mp4', 'bg-image.mp4');
  assert.ok(close(at(path, 0.05, 0.1), pink, 16), `MP4 corner ${at(path, 0.05, 0.1)}`);

  // Blur, with the fast model: less detail in the room than with no effect.
  const detail = () => page.evaluate(() => {
    const c = document.getElementById('canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width * 0.2, c.height * 0.5);
    let sum = 0;
    for (let i = 4; i < d.data.length; i += 4) sum += Math.abs(d.data[i] - d.data[i - 4]);
    return sum / (d.data.length / 4);
  });
  await page.click('#list button:text-is("Open")');
  await page.waitForSelector('#editor:not([hidden])');
  await page.click('#editor [data-kind=none]');
  await sleep(500);
  const sharp = await detail();
  await page.click('#editor [data-kind=blur]');
  await page.selectOption('#editor [data-quality]', 'fast');
  await page.waitForFunction(() => !document.querySelector('#editor [data-background-status]').textContent);
  await page.locator('#editor [data-blur]').fill('1');
  await sleep(700);
  const light = await detail();
  await page.screenshot({ path: join(out, 'bg-blur.png') });
  await page.click('#editor [data-blur-points] button:text-is("10")');
  assert.equal(await page.inputValue('#editor [data-blur]'), '10');
  await sleep(700);
  const strong = await detail();
  assert.ok(sharp > light && light > strong, `detail ${sharp} ${light} ${strong}`);

  // Each number sits under its stop on the slider.
  for (const n of [1, 5, 10]) {
    await page.click(`#editor [data-blur-points] button:text-is("${n}")`);
    const off = await page.evaluate((n) => {
      const r = document.querySelector('#editor [data-blur]').getBoundingClientRect();
      const b = document.querySelectorAll('#editor [data-blur-points] button')[n - 1].getBoundingClientRect();
      return b.x + b.width / 2 - (r.x + 8 + ((n - 1) / 9) * (r.width - 16));
    }, n);
    near(off, 0, 1, `number ${n} lines up`);
  }
  await page.locator('#editor [data-background-slot]').screenshot({ path: join(out, 'blur-points.png') });

  // A saved wide bubble becomes a square one, as wide is no longer offered.
  const kept = await page.evaluate(() => localStorage.getItem('settings'));
  await page.evaluate((k) => {
    const s = JSON.parse(k);
    s.bubble.shape = 'wide';
    localStorage.setItem('settings', JSON.stringify(s));
  }, kept);
  const other = await ctx.newPage();
  await other.goto(url + '#settings');
  await other.waitForSelector('#settings [data-shape=square][aria-pressed=true]');
  await other.close();
  await page.evaluate((k) => localStorage.setItem('settings', k), kept);

  // If the model cannot load, no MP4 is made and the last good one is kept.
  const before = await files(page);
  await ctx.route('**/mediapipe/*.tflite', (r) => r.abort());
  await page.click('#save-mp4');
  await page.waitForSelector('#progress[data-state=failed]:has-text("background effect could not be loaded")', { timeout: 30000 });
  await page.screenshot({ path: join(out, 'progress-failed.png') });
  assert.deepEqual(await files(page), before);
  page.errors = page.errors.filter((e) => !/ERR_FAILED|INFO:|Graph/.test(e));
  return { same, detail: [sharp, light, strong] };
};

// Only runs when named: exports a generated 2-minute 1080p lesson and checks the far end.
scenarios.long = async ({ page }) => {
  const secs = process.env.CUTOUT ? 60 : 120;
  const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
  const f = (n) => join(out, n);
  const vp = ['-vf', 'scale=out_color_matrix=bt709,format=yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-deadline', 'realtime', '-cpu-used', '8', '-g', '100'];
  ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=10', '-c:v', 'libvpx-vp9', '-b:v', '3500k', ...vp, f('l-s.webm'));
  ff('-f', 'lavfi', '-i', 'testsrc=s=1280x720:r=30:d=10', '-c:v', 'libvpx', '-b:v', '1500k', ...vp, f('l-c.webm'));
  const beep = ['-f', 'lavfi', '-i', `aevalsrc='if(lt(mod(t,1),0.1),0.5*sin(5000*t),0)':s=48000:d=${secs}`];
  // "live" files have no index or duration, like the browser's own recordings.
  ff('-stream_loop', '-1', '-i', f('l-s.webm'), ...beep, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'libopus',
    '-t', String(secs), '-live', '1', '-f', 'webm', f('l-screen.webm'));
  ff('-stream_loop', '-1', '-i', f('l-c.webm'), '-c', 'copy', '-t', String(secs), '-live', '1', '-f', 'webm', f('l-camera.webm'));
  await useFolder(page);
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file'; input.multiple = true; input.id = 'inject';
    document.body.append(input);
  });
  await page.setInputFiles('#inject', [f('l-screen.webm'), f('l-camera.webm')]);
  await page.evaluate(async ([ms, cutout]) => {
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle('recordings', { create: true })).getDirectoryHandle('long', { create: true });
    const put = async (name, data) => {
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(data);
      await w.close();
    };
    const [a, b] = document.getElementById('inject').files;
    await put('screen.webm', a);
    await put('camera.webm', b);
    await put('meta.json', JSON.stringify({
      id: 'long', title: 'Long', createdAt: 1, status: 'done', durationMs: ms, cameraOffsetMs: 0, notes: [],
      screen: { file: 'screen.webm', mimeType: 'video/webm' }, camera: { file: 'camera.webm', mimeType: 'video/webm' },
      edit: { trimStart: 0, trimEnd: null, bubble: { x: 1, y: 1, size: 0.28, shape: 'circle' },
        scenes: [{ at: 0, view: 'both' }, { at: ms / 1000 - 20, view: 'screen' }],
        ...(['fast', 'detailed'].includes(cutout) ? { background: { kind: 'blur', amount: 0.5 }, cutout } : {}) },
    }));
  }, [secs * 1000, process.env.CUTOUT]); // CUTOUT=none, fast or detailed compares export times
  await page.reload();
  const t0 = Date.now();
  await page.click('#list button:text-is("Save MP4")');
  await page.waitForSelector('.status:text-is("Saved as Long.mp4 in My lessons")', { timeout: 300000 });
  const took = (Date.now() - t0) / 1000;
  console.log(`exported ${secs}s in ${took}s`);
  const path = await fetchMp4(page, 'Long.mp4', 'long.mp4');
  const m = probe(path);
  near(m.video.count, secs * 30, 2, 'frame count');
  near(m.audio.last, m.video.last, 0.1, 'sound and picture end together');
  const b = beeps(path);
  near(b.length, secs, 1, 'beeps');
  near(b.at(-1) - b[0], secs - 1, 0.02, 'sound drift over the whole file');
  const diff = difference(still(f('l-screen.webm'), secs - 6.49), still(path, secs - 6.49));
  assert.ok(diff < 8, `picture near the end differs by ${diff}`);
  const mb = readFileSync(path).length / 1e6;
  for (const n of ['l-s.webm', 'l-c.webm', 'l-screen.webm', 'l-camera.webm', 'long.mp4']) rmSync(f(n));
  return { exportSeconds: took, timesRealtime: secs / took, mb, firstBeep: b[0], lastBeep: b.at(-1), diff };
};

// Safari ignores ctx.filter without an error, which once left the room unblurred there.
for (const f of readdirSync(new URL('../src/', import.meta.url)))
  assert.ok(!/\.filter\s*=[^=>]/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')), `${f} uses ctx.filter`);

const wanted = process.argv.slice(2);
const names = wanted.length ? wanted : Object.keys(scenarios).filter((n) => n !== 'long');
const server = process.env.RECORDER_URL ? null : await preview({ preview: { port: PORT, strictPort: true } });
const timed = ['background', 'basic', 'otherTab'];
async function run(name) {
  const profile = mkdtempSync(join(tmpdir(), `recorder-${name}-`));
  let cur;
  try {
    cur = await launch(profile, name === 'background' ? [`--use-file-for-fake-video-capture=${personClip()}`] : []);
    const info = await scenarios[name]({
      ...cur, profile,
      relaunch: async () => (cur = await launch(profile)).page,
    });
    assert.deepEqual(cur.page.errors, [], 'page errors');
    console.log(`PASS ${name}`, JSON.stringify(info));
    return true;
  } catch (err) {
    console.log(`FAIL ${name}: ${err.message}`, cur?.page.errors);
    await cur?.page.screenshot({ path: join(out, `${name}-fail.png`) }).catch(() => {});
    return false;
  } finally {
    await cur?.ctx.close().catch(() => {});
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
const results = [];
const queue = names.filter((n) => !timed.includes(n));
const lane = async () => {
  for (let n = queue.shift(); n; n = queue.shift()) results.push(await run(n));
};
await Promise.all([lane(), lane()]); // More than two at once overloads a laptop.
if (results.length) await sleep(4000); // Let the browsers finish closing before timing anything.
for (const name of names.filter((n) => timed.includes(n))) results.push(await run(name));
await server?.close();
process.exit(results.every(Boolean) ? 0 : 1);
