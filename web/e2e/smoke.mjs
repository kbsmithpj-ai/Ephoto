/**
 * End-to-end check of the shipped build against the real server, on real RAFs.
 *   PYTHON=.venv/bin/python node web/e2e/smoke.mjs <folder with RAFs> <output folder> [chromium|chrome|webkit|firefox]
 * Uses its own port and a throwaway catalog inside the output folder. Prints one line per check; exits 1 on any failure.
 */
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const pw = createRequire(import.meta.url)('playwright')

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const [samples, outArg, which = 'chromium'] = process.argv.slice(2)
if (!samples || !outArg) { console.error('usage: smoke.mjs <samples> <out> [browser]'); process.exit(2) }
const out = path.resolve(outArg), home = path.join(out, 'home'), pics = path.join(out, 'pictures'), port = Number(process.env.PORT ?? 8790)
for (const d of [home, pics]) rmSync(d, { recursive: true, force: true })
mkdirSync(pics, { recursive: true })
for (const f of readdirSync(samples)) if (/\.(raf|jpe?g)$/i.test(f)) copyFileSync(path.join(samples, f), path.join(pics, f))
const sha = (f) => new Promise((ok, no) => { const h = createHash('sha256'); createReadStream(f).on('data', (d) => h.update(d)).on('end', () => ok(h.digest('hex'))).on('error', no) })
const originals = readdirSync(pics).map((f) => path.join(pics, f)), before = await Promise.all(originals.map(sha))

const server = spawn(process.env.PYTHON ?? 'python3', ['-m', 'ephoto', '--port', String(port), '--no-browser', '--home', home], { cwd: path.join(root, 'server'), env: { ...process.env, EPHOTO_HOME: home }, stdio: ['ignore', 'inherit', 'inherit'] })
const base = `http://127.0.0.1:${port}`
const j = async (p, o) => { const r = await fetch(base + p, o); if (!r.ok) throw new Error(`${p} ${r.status} ${await r.text()}`); return r.json() }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (what, fn, ms = 60000) => { const t = Date.now(); let last; while (Date.now() - t < ms) { try { last = await fn(); if (last) return last } catch (e) { last = e } await sleep(100) } throw new Error(`timed out: ${what} (${last?.message ?? last})`) }

const lines = []
const report = (kind, text) => { lines.push(`${kind} ${text}`); console.log(`${kind} ${text}`) }
let failed = 0, n = 0, page, browser
const only = process.env.ONLY ? new RegExp(process.env.ONLY, 'i') : null
const check = async (name, fn) => {
  if (only && !only.test(name) && !/^(opens|imports)|unchanged|page errors/.test(name)) return
  const t = Date.now(); n++
  try { const note = await fn(); report('ok  ', `${name}${note ? `  [${note}]` : ''}  ${Date.now() - t} ms`) } catch (e) {
    failed++; report('FAIL', `${name}: ${String(e.message ?? e).replace(/\u001b\[\d+m/g, '').slice(0, 600)}`)
    await page?.screenshot({ path: path.join(out, `fail-${n}.png`) }).catch(() => {}); await page?.keyboard.press('Escape').catch(() => {})
  }
}
const assert = (c, m) => { if (!c) throw new Error(m) }

try {
  await until('server', async () => { const c = await j('/api/ping'); assert(path.resolve(c.dataDir) === home, 'another Ephoto is on this port: ' + c.dataDir); return true }, 30000)
  const type = which === 'chrome' ? pw.chromium : pw[which]
  const args = which === 'chromium' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] : []
  browser = await type.launch({ channel: which === 'chrome' ? 'chrome' : undefined, args })
  const errors = []
  const newPage = async () => {
    const p = await browser.newPage({ viewport: { width: 1440, height: 900 } }); p.setDefaultTimeout(process.env.CI ? 45000 : 15000) // machines without a graphics chip draw on the processor
    p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error') errors.push(`${m.text()} ${m.location().url} after "${lines.at(-1)}"`) }); return p
  }
  page = await newPage()
  const shot = (name) => page.screenshot({ path: path.join(out, name + '.png') })
  const canvas = page.locator('.dv-stage canvas').first()
  const settled = async () => { await page.waitForFunction(() => { const c = document.querySelector('.dv-stage canvas'); return c && getComputedStyle(c).visibility === 'visible' }, null, { timeout: 90000 }); await sleep(500) }
  /** mean RGB + a coarse signature of what is on screen */
  const look = async () => {
    const png = (await page.locator('.dv-stage').screenshot()).toString('base64')
    return page.evaluate(async (b) => { const i = new Image(); i.src = 'data:image/png;base64,' + b; await i.decode(); const c = document.createElement('canvas'); c.width = 48; c.height = 32; const x = c.getContext('2d'); x.drawImage(i, 0, 0, 48, 32); return [...x.getImageData(0, 0, 48, 32).data].filter((_, k) => k % 4 !== 3) }, png)
  }
  const diff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length
  /** percentiles of the grey values of an encoded picture, 0..255 */
  const greys = (buf) => page.evaluate(async (b) => { const i = new Image(); i.src = 'data:image/jpeg;base64,' + b; await i.decode(); const c = document.createElement('canvas'); c.width = 300; c.height = 200; const x = c.getContext('2d'); x.drawImage(i, 0, 0, 300, 200); const d = x.getImageData(0, 0, 300, 200).data, g = []; for (let k = 0; k < d.length; k += 4) g.push(0.3 * d[k] + 0.6 * d[k + 1] + 0.1 * d[k + 2]); g.sort((p, q) => p - q); return [0.05, 0.25, 0.5, 0.75, 0.95].map((q) => Math.round(g[Math.floor(q * g.length)])) }, Buffer.from(buf).toString('base64'))
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length
  const photos = () => j('/api/photos')
  let id
  const saved = async () => { await page.keyboard.press('Control+s'); await sleep(250); return (await j(`/api/photos/${id}/edit`)).edit }
  const slider = async (label, steps) => { const s = page.getByRole('slider', { name: label, exact: true }).first(); await s.scrollIntoViewIfNeeded(); await s.focus(); for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(steps > 0 ? 'Shift+ArrowRight' : 'Shift+ArrowLeft'); await page.evaluate(() => document.activeElement?.blur()) }
  const openSections = async () => { for (let i = 0; i < 20; i++) { const h = page.locator('.dv .sec-h[aria-expanded=false]').first(); if (!(await h.count())) break; await h.click() } }
  const resetAll = async () => { await page.keyboard.press('Control+Shift+r'); await sleep(300) }
  const at = async (fx, fy) => { const b = await canvas.boundingBox(); return [b.x + b.width * fx, b.y + b.height * fy] }
  const drag = async (a, b) => { const p = await at(...a), q = await at(...b); await page.mouse.move(...p); await page.mouse.down(); await page.mouse.move((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, { steps: 5 }); await page.mouse.move(...q, { steps: 5 }); await page.mouse.up(); await sleep(250) }
  const tool = async (name) => { await page.getByRole('tablist', { name: 'Tools' }).getByRole('tab', { name }).click(); await sleep(200) }

  await check('opens on an empty library', async () => { await page.goto(base); await page.waitForSelector('.top', { timeout: 30000 }); await shot('01-first-run') })
  await check('imports the folder', async () => {
    await j('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ paths: [pics], recursive: true, mode: 'add' }) })
    const ps = await until('photos', async () => { const p = await photos(); return p.length === originals.length && p })
    await page.waitForSelector('.cell img', { timeout: 20000 }); await sleep(600); await shot('02-library'); return ps.length + ' photos'
  })
  const all = await photos(), xt3 = all.filter((p) => /X-T3/i.test(p.camera ?? '')), first = xt3[0] ?? all.find((p) => p.isRaw)
  id = first.id
  const camera = Buffer.from(await (await fetch(`${base}/api/photos/${id}/thumb?size=1600`)).arrayBuffer()) // the camera's own JPEG while the photo is unedited
  await check('opens an X-T3 RAF in Develop', async () => {
    await page.getByRole('button', { name: new RegExp(first.fileName.replace(/\W/g, '.')) }).first().or(page.locator(`[aria-label^="${first.fileName}"]`).first()).first().click()
    const t = Date.now(); await page.keyboard.press('d'); await settled(); await shot('03-develop'); return `${Date.now() - t} ms to first picture, ${first.camera}`
  })
  await check('exposure brightens the picture and is saved', async () => {
    const a = await look(); await slider('Exposure', 10); await sleep(500); const b = await look()
    assert(mean(b) > mean(a) + 8, `mean ${mean(a)} -> ${mean(b)}`); const e = await saved(); assert(e?.basic.exposure > 0.3, 'not saved: ' + JSON.stringify(e?.basic)); return 'exposure ' + e.basic.exposure
  })
  await check('dragging Exposure stays fluid', async () => {
    const gpu = await page.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'), x = g?.getExtension('WEBGL_debug_renderer_info'); return x ? g.getParameter(x.UNMASKED_RENDERER_WEBGL) : 'unknown GPU' })
    const s = page.getByRole('slider', { name: 'Exposure', exact: true }).first(), b = await s.boundingBox()
    await page.evaluate(() => { window.__f = []; let l = performance.now(); const t = (n) => { window.__f.push(n - l); l = n; if (window.__f) window.__r = requestAnimationFrame(t) }; requestAnimationFrame(t) })
    await page.mouse.move(b.x + b.width * 0.55, b.y + b.height / 2); await page.mouse.down()
    for (let i = 0; i < 60; i++) { await page.mouse.move(b.x + b.width * (0.5 + 0.2 * Math.sin(i / 6)), b.y + b.height / 2); await sleep(12) }
    await page.mouse.up(); await sleep(300); await page.keyboard.press('Control+z'); const f = (await page.evaluate(() => { cancelAnimationFrame(window.__r); return window.__f })).slice(3).sort((x, y) => x - y)
    return `median frame ${f[f.length >> 1].toFixed(1)} ms, slowest 5% ${f[Math.floor(f.length * 0.95)].toFixed(1)} ms, ${gpu}`
  })
  await check('undo returns the original picture', async () => { for (let i = 0; i < 12; i++) await page.keyboard.press('Control+z'); await sleep(500); const e = await saved(); assert(!e, 'edit still stored') })
  await check('every slider in the right panel moves without errors', async () => {
    await openSections()
    const names = await page.locator('.dv [role=slider]').evaluateAll((els) => els.filter((e) => e.tabIndex === 0).map((_, i) => i)), before = errors.length
    for (const i of names) { const s = page.locator('.dv [role=slider][tabindex="0"]').nth(i); await s.focus(); await page.keyboard.press('Shift+ArrowRight') }
    await page.evaluate(() => document.activeElement?.blur()); await sleep(900); await shot('04-all-sliders'); assert(errors.length === before, errors.slice(before).join(' | ')); await resetAll(); return names.length + ' sliders'
  })
  await check('a look applies from the Looks tab', async () => {
    await page.getByRole('tab', { name: 'Looks' }).or(page.getByRole('button', { name: 'Looks', exact: true })).first().click(); await sleep(1500); const a = await look()
    await page.locator('.dv').getByRole('button', { name: /^Velvia/ }).first().click(); await page.mouse.move(720, 480); await sleep(700); const b = await look(), e = await saved()
    assert(e?.look.id === 'velvia', JSON.stringify(e?.look)); assert(diff(a, b) > 1, 'no visible change'); await shot('05-velvia')
  })
  await check('snapshot restores an earlier version', async () => {
    await page.getByRole('tab', { name: 'Snapshots' }).or(page.getByRole('button', { name: 'Snapshots', exact: true })).first().click()
    await page.getByLabel('Snapshot name').fill('Velvia one'); await page.keyboard.press('Enter'); await page.locator('.dv').getByRole('button', { name: /^(Save|Add|Save snapshot|Create)/ }).first().click().catch(() => {}); await sleep(400)
    await resetAll(); assert(!(await saved()), 'reset did not clear'); await page.getByRole('button', { name: /^Velvia one/ }).first().click(); await sleep(500); assert((await saved())?.look.id === 'velvia', 'not restored'); await resetAll()
  })
  await check('preset with amount slider', async () => {
    await page.getByRole('tab', { name: 'Presets' }).or(page.getByRole('button', { name: 'Presets', exact: true })).first().click(); await sleep(600)
    await page.locator('.dv').getByRole('button', { name: /^Open shadows/ }).first().click(); await sleep(400); const a = (await saved()).basic.shadows; await slider('Open shadows', -5); const b = (await saved()).basic.shadows
    assert(a > 0 && b < a && b > 0, `${a} -> ${b}`); await resetAll(); return `${a} -> ${b}`
  })
  await check('one-click heal, then drag its source', async () => {
    await resetAll(); await tool('Heal'); const p = await at(0.25, 0.2); await page.mouse.click(...p); const e = await until('heal', async () => { const x = await saved(); return x?.heals[0]?.source && x }, 30000)
    const h = e.heals[0]; await sleep(500); await shot('06-heal')
    const b = await canvas.boundingBox(), r = first.height / first.width, L = Math.max(1, r)
    const src = [p[0] + h.source.dx * b.width, p[1] + h.source.dy * b.height]; void L
    await page.mouse.move(...src); await page.mouse.down(); await page.mouse.move(src[0] + 20, src[1] + 30, { steps: 6 }); await page.mouse.up(); await sleep(900); const m = (await saved()).heals
    assert(m.length === 1, 'dragging made another heal'); assert(Math.abs(m[0].source.dy - h.source.dy) > 0.005, 'source did not move'); return `source ${JSON.stringify(h.source)}`
  })
  await check('heal survives perspective correction', async () => { await tool('Edit'); await openSections(); await slider('Vertical', 3); await sleep(1200); await shot('07-heal-perspective'); assert((await saved()).heals.length === 1 && (await saved()).transform.vertical, 'lost'); await resetAll() })
  await check('erase object fills a brushed area', async () => { await resetAll(); await tool('Heal'); await page.getByRole('radio', { name: 'Erase object' }).click(); const a = await look(); await drag([0.55, 0.3], [0.68, 0.32]); await until('fill', async () => (await saved())?.heals.length === 1); await sleep(6000); const b = await look(); await shot('08-erase'); assert(diff(a, b) > 0.05, 'no change'); await resetAll() })
  await check('finds blemishes, filters by sensitivity, erases them', async () => {
    await resetAll(); await tool('Heal'); const t = Date.now(); await page.getByRole('radio', { name: 'All', exact: true }).click(); await page.locator('.dv').getByRole('button', { name: /^Find / }).first().click()
    const s = page.getByRole('slider', { name: 'Sensitivity', exact: true }); await s.waitFor({ timeout: 60000 }); const ms = Date.now() - t; await s.focus(); await page.keyboard.press('End'); await sleep(400); await shot('08b-found')
    const go = page.locator('.dv').getByRole('button', { name: /^Erase \d+/ }).first(); assert(await go.count(), 'nothing found at full sensitivity'); const label = await go.innerText(); await go.click()
    const e = await until('heals', async () => { const x = await saved(); return x?.heals.length && x }); assert(e.heals.every((h) => h.origin === 'auto') && e.heals.length === Number(label.match(/\d+/)[0]), `${label} made ${e.heals.length}`); await sleep(3000); await shot('08c-erased'); await resetAll(); return `${label}, search ${ms} ms`
  })
  await check('crop to 1:1 and straighten', async () => { await tool('Crop'); await page.getByLabel('Aspect ratio', { exact: true }).selectOption('1:1'); await sleep(300); await shot('09-crop'); await page.keyboard.press('Enter'); await sleep(600); const e = await saved(), c = e?.crop; assert(c, 'no crop'); const a = (c.w * first.width) / (c.h * first.height); assert(Math.abs(a - 1) < 0.01, 'aspect ' + a); await shot('10-cropped'); await resetAll() })
  for (const on of [false, true]) await check(`a crop cancelled in the middle of a drag stays cancelled${on ? ', also when the drag goes on' : ''}`, async () => {
    await tool('Crop'); await sleep(400); const b = await page.locator('.dv-frame .h-se').boundingBox(), x = b.x + b.width / 2, y = b.y + b.height / 2
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x - 60, y - 40, { steps: 4 }); await page.keyboard.press('Escape'); if (on) await page.mouse.move(x - 120, y - 80, { steps: 4 }); await page.mouse.up(); await sleep(900)
    const a = await look(); await slider('Exposure', 10); await sleep(900); const d = diff(a, await look()); assert(d > 5, 'the picture no longer follows the sliders ' + d); assert(!(await saved())?.crop, 'cropped anyway'); await resetAll()
    await tool('Mask'); await page.locator('.dv-kinds button').filter({ hasText: 'Linear' }).first().click(); await sleep(200); await drag([0.5, 0.1], [0.5, 0.6]); await until('drawing a mask afterwards', async () => (await saved())?.masks.length === 1, 5000); await resetAll()
  })
  for (const kind of ['Sky', 'Subject', 'Luminance']) await check(`${kind.toLowerCase()} mask`, async () => { await tool('Mask'); await page.locator('.dv-kinds button').filter({ hasText: kind }).first().click(); await until('mask', async () => (await saved())?.masks.length === 1); await sleep(2500); await shot('11-mask-' + kind.toLowerCase()); if (kind === 'Sky' && /X-T3/i.test(first.camera)) assert(await page.getByText('This may not be the sky').count(), 'no warning about a doubtful sky'); const a = await look(); await slider('Exposure', 10); await sleep(700); const b = await look(); await shot(`12-mask-${kind.toLowerCase()}-applied`); const d = diff(a, b); await resetAll(); return 'change ' + d.toFixed(2) })
  for (const [kind, from, to] of [['Linear', [0.5, 0.1], [0.5, 0.6]], ['Radial', [0.5, 0.5], [0.7, 0.7]], ['Brush', [0.3, 0.4], [0.7, 0.6]]]) await check(`${kind.toLowerCase()} mask drawn on the photo`, async () => {
    await tool('Mask'); await page.locator('.dv-kinds button').filter({ hasText: kind }).first().click(); await sleep(200); await drag(from, to); const e = await until('mask', async () => { const x = await saved(); return x?.masks.length === 1 && x }); assert(e.masks[0].components[0].shape.type === kind.toLowerCase(), 'wrong shape')
    await page.mouse.move(5, 500); await sleep(1800); const a = await look(); await slider('Exposure', 12); await sleep(700); const b = await look(); await shot('13-mask-' + kind.toLowerCase()); assert(mean(b) > mean(a) + 1, `no effect ${mean(a)} ${mean(b)}`); await resetAll()
  })
  await check('double-click fills the window with the photo and goes back', async () => {
    await tool('Edit'); const box = () => canvas.boundingBox(), was = await box(), { width, height } = page.viewportSize(), zoom = () => page.locator('.dv-zoom .on').innerText()
    await page.getByRole('button', { name: '100%', exact: true }).first().click(); await sleep(300)
    const twice = async () => { await page.mouse.dblclick(...await at(0.5, 0.5)); await sleep(700) }, big = async () => { const b = await box(); return Math.abs(b.width - width) < 1 && Math.abs(b.height - height) < 1 }
    await twice(); assert(await big(), 'did not fill the window'); await shot('14a-full-view'); assert(await page.evaluate(() => document.elementFromPoint(innerWidth / 2, 4).closest('.dv-stage')), 'something covers the photo')
    await twice(); assert(Math.abs((await box()).width - was.width) < 1, 'did not go back'); assert(await zoom() === '100%', 'lost the zoom')
    await twice(); await page.keyboard.press('Escape'); await sleep(300); assert(!(await big()), 'Esc did not go back')
    await twice(); await page.keyboard.press('r'); await sleep(300); assert(!(await big()) && await page.locator('.dv-crop').count(), 'the crop tool did not get its panel'); await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Fit', exact: true }).click(); await sleep(300)
  })
  await check('100% view loads full detail', async () => { await tool('Edit'); await page.keyboard.press('z'); await until('full pixels', async () => !(await page.getByText(/Loading full detail/i).count()), 60000); await sleep(4000); await until('full pixels', async () => !(await page.getByText(/Loading full detail/i).count()), 60000); await shot('14-100-percent'); await page.keyboard.press('z') })
  await check('everything made bigger: one panel at a time, nothing out of reach, the photo still sharp', async () => {
    const size = page.viewportSize(), scale = (k) => page.evaluate((n) => { window.ephotoPixels = n; window.dispatchEvent(new Event('resize')) }, k) // what the Mac app does
    const free = await page.evaluate(() => ['=', '+', '-', '0'].filter((key) => document.body.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true }))).length)
    assert(free === 4, 'Ephoto keeps a size key from the app or browser')
    const percent = async () => parseInt(await page.locator('.dv-zoom .pct').innerText()); await page.keyboard.press('z'); await sleep(200); const fit = await percent(); await page.keyboard.press('+'); await sleep(200); assert(await percent() > fit, '+ did not zoom the photo'); await page.keyboard.press('-'); await sleep(200)
    const lost = () => page.evaluate(() => [...document.querySelectorAll('.top button, .dv-bar button, .dv-strip button, .tbar button, .filter button')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.left < -1 || r.right > innerWidth + 1 || !e.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2))) }).map((e) => e.getAttribute('aria-label') ?? e.textContent))
    try {
      for (const k of [1.5, 2, 3]) {
        await page.setViewportSize({ width: Math.round(1512 / k), height: Math.round(900 / k) }); await scale(k); await sleep(700)
        const s = await page.evaluate(() => { const c = document.querySelector('.dv-stage canvas'), r = c.getBoundingClientRect(); return { px: c.width, css: r.width, left: !!document.querySelector('.dv-left'), right: !!document.querySelector('.dv-right') } })
        assert(Math.abs(s.px - s.css * k) < 0.1, `at ${k}: ${s.px} pixels drawn for ${s.css * k}`); assert(s.css >= 190, `at ${k}: the photo has ${s.css} px left`); assert(s.right && s.left === (k === 1.5), `at ${k}: wrong panels`)
        assert(!(await lost()).length, `at ${k}, Develop: ${await lost()}`); await shot(`14b-size-${k}`)
        await page.keyboard.press('g'); await sleep(400); await page.keyboard.press('Control+a'); await page.getByRole('button', { name: 'Show unflagged' }).click(); await sleep(300); await shot(`14c-library-${k}`); assert(!(await lost()).length, `at ${k}, Library: ${await lost()}`)
        await page.getByRole('button', { name: 'Clear filter' }).click(); await page.locator(`.cell[aria-label^="${first.fileName}"]`).first().click(); await page.keyboard.press('d'); await settled()
      }
      await page.locator('.dv-lookbtn').click(); await sleep(300); assert(await page.getByRole('tab', { name: 'Looks' }).count(), 'Film look did not open the looks'); await page.getByRole('button', { name: /^(Show|Hide) right panel/ }).click()
      await page.getByRole('button', { name: /^Show left panel/ }).click(); assert(await page.locator('.dv-left').count() && !(await page.locator('.dv-right').count()), 'the panels did not take turns')
    } finally { await page.setViewportSize(size); await scale(0); await sleep(500) }
    assert(await page.locator('.dv-left').count() && await page.locator('.dv-right').count(), 'the panels did not come back')
  })
  await check('edit made right before the window goes away is kept', async () => {
    const stored = async () => (await j(`/api/photos/${id}/edit`)).edit?.basic.contrast
    await slider('Contrast', 1); await page.goto('about:blank'); await until('last-moment save', async () => (await stored()) === 10, 3000)
    await page.goto(base); await page.waitForSelector('.cell img', { timeout: 30000 }); await page.locator(`[aria-label^="${first.fileName}"]`).first().click(); await page.keyboard.press('d'); await settled()
    await slider('Contrast', 1); await sleep(400); await page.close(); await sleep(200); const v = await stored() // killed outright
    page = await newPage(); await page.goto(base); await page.waitForSelector('.cell img', { timeout: 30000 }); assert(v === 20, 'lost: ' + v)
  })
  await check('one photo’s edit applied to the others', async () => {
    if (!(await j(`/api/photos/${id}/edit`)).edit) { await slider('Contrast', 2); await sleep(400) }
    await page.keyboard.press('g'); await sleep(500); await page.locator(`[aria-label^="${first.fileName}"]`).first().click(); await page.keyboard.press('Control+a'); await page.keyboard.press('Control+Shift+s'); await page.waitForSelector('dialog[open]'); await sleep(300); await shot('15-apply')
    await page.locator('dialog[open] footer .btn-primary').click(); await until('synced', async () => { const e = await j('/api/edits/get', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ ids: all.map((p) => p.id) }) }); return Object.values(e).every((x) => x?.basic.contrast > 0) })
  })
  await check('batch recipe on the whole selection, then undo', async () => {
    await sleep(500); await page.keyboard.press('Shift+R'); await page.waitForSelector('dialog[open]'); await page.locator('dialog[open]').getByText('Black & white set', { exact: true }).first().click(); await sleep(3500); await shot('16-recipe'); await page.locator('dialog[open] footer .btn-primary').click()
    const t = Date.now(); const get = () => j('/api/edits/get', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ ids: all.map((p) => p.id) }) })
    const mono = (e) => /acros|mono|b-?w/i.test(e?.look.id) || e?.bw.enabled
    await until('recipe', async () => Object.values(await get()).every(mono), 90000); const ms = Date.now() - t; const undo = page.getByRole('button', { name: 'Undo', exact: true }).last(); await undo.waitFor({ timeout: 20000 }); await shot('17-recipe-done'); await undo.click()
    await until('undo', async () => Object.values(await get()).every((e) => !mono(e) && e?.basic.contrast > 0), 30000); return `${all.length} photos in ${ms} ms`
  })
  await check('removes blemishes from the whole selection, then undo', async () => {
    const get = () => j('/api/edits/get', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ ids: all.map((p) => p.id) }) }), heals = async () => Object.values(await get()).flatMap((e) => e?.heals ?? []).length
    const had = await heals(); await page.keyboard.press('g'); await page.keyboard.press('Control+a'); await page.keyboard.press('q'); const d = page.locator('dialog[open]'); await d.waitFor()
    await d.getByRole('radio', { name: 'Both' }).click(); await d.getByRole('slider', { name: 'Sensitivity' }).focus(); await page.keyboard.press('End')
    await until('the sample', async () => /^\d+ spots? found/.test(await d.locator('.bl-n').innerText()), 90000); await sleep(1500); await shot('17b-blemishes'); const n = Number((await d.locator('.bl-n').innerText()).match(/\d+/)[0]); assert(n, 'nothing found at full sensitivity')
    await d.getByRole('radio', { name: 'Cleaned' }).click(); await sleep(3000); await shot('17c-blemishes-cleaned'); await d.locator('footer .btn-primary').click()
    await until('heals', async () => (await heals()) > had, 90000); const undo = page.getByRole('button', { name: 'Undo', exact: true }).last(); await undo.waitFor({ timeout: 90000 }); await shot('17d-blemishes-done')
    if (all.length <= 12) assert((await heals()) - had === n, `${n} promised, ${(await heals()) - had} made`)
    await undo.click(); await until('undo', async () => (await heals()) === had); return `${n} spots`
  })
  await check('exports a full-size JPEG as bright as the one from the camera', async () => {
    await j(`/api/photos/${id}/edit`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{"edit":null}' }); await page.goto(base); await page.waitForSelector('.cell img', { timeout: 30000 })
    await page.keyboard.press('g'); await sleep(500); await page.locator(`[aria-label^="${first.fileName}"]`).first().click(); await page.keyboard.press('Control+Shift+e'); await page.waitForSelector('dialog[open]'); await page.locator('dialog[open]').getByText('Full-size JPEG').first().click().catch(() => {}); await sleep(200); await shot('18-export'); await page.locator('dialog[open] footer .btn-primary').click()
    const dir = path.join(pics, 'Exports'), t = Date.now(); const f = await until('file', async () => existsSync(dir) && readdirSync(dir).find((x) => /\.jpe?g$/i.test(x) && statSync(path.join(dir, x)).size > 1e6), 150000), ms = Date.now() - t
    const a = await greys(camera), b = await greys(readFileSync(path.join(dir, f))); assert(Math.abs(a[2] - b[2]) < 14 && Math.abs(a[4] - b[4]) < 24, `greys: camera ${a}, export ${b}`)
    return `camera ${a}, export ${b}; ${(statSync(path.join(dir, f)).size / 1e6).toFixed(1)} MB in ${ms} ms`
  })
  await check('photos dropped on the window are shown and ready to edit', async () => {
    const drop = (name, color) => page.evaluate(async ([name, color]) => {
      const c = document.createElement('canvas'); c.width = 900; c.height = 600; const x = c.getContext('2d'); x.fillStyle = color; x.fillRect(0, 0, 900, 600)
      const d = new DataTransfer(); d.items.add(new File([await new Promise((ok) => c.toBlob(ok, 'image/jpeg'))], name, { type: 'image/jpeg' }))
      for (const type of ['dragenter', 'dragover', 'drop']) { document.querySelector('.app').dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: d })); await new Promise((ok) => setTimeout(ok, 60)) }
    }, [name, color]).then(async () => { const f = page.getByLabel('Name the folder they go into'); await f.fill('Dropped here'); await f.press('Enter') })
    const shown = (sel) => page.locator(sel).waitFor({ timeout: 20000 }).catch(async () => { throw new Error(`not shown: ${sel}; the page says "${await page.locator('.toasts').innerText()}"; library: ${(await photos()).map((p) => p.fileName)}`) })
    await page.goto(base); await page.waitForSelector('.cell img', { timeout: 30000 }); await drop('DROP1.jpg', '#a63'); await shown('.cell.picked[aria-label^="DROP1"]'); await shot('19-dropped')
    await page.keyboard.press('d'); await settled(); await drop('DROP2.jpg', '#36a'); await shown('.fs-cell.act[title="DROP2.jpg"]'); await settled(); await shot('20-dropped-develop')
    const got = (await photos()).filter((p) => p.fileName.startsWith('DROP')); assert(got.length === 2 && got.every((p) => path.basename(p.folder) === 'Dropped here' && existsSync(p.path)), 'folders: ' + got.map((p) => p.folder))
  })
  await check('originals are byte-for-byte unchanged', async () => { const now = await Promise.all(originals.map(sha)); assert(now.every((h, i) => h === before[i]), 'an original changed!') })
  await check('no page errors', async () => { assert(!errors.length, [...new Set(errors)].join(' | ')) })
} catch (e) { failed++; report('FAIL', 'setup: ' + e.message) } finally {
  await browser?.close().catch(() => {}); server.kill('SIGTERM')
}
console.log(failed ? `${failed} of ${n} checks failed` : `all ${n} checks passed`)
if (process.env.GITHUB_ACTIONS) console.log(`::${failed ? 'error' : 'notice'} title=${which}::${lines.join('\n').replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`)
process.exit(failed ? 1 : 0)
