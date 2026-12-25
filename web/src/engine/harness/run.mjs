// Visual harness: node src/engine/harness/run.mjs <px dir> <scenes.mjs> <out dir>
// px dir holds <name>.json (PhotoInfo + levels {level:[w,h]}) and <name>.<level>.bin (RGB float16, linear Rec.2020).
// scenes.mjs: export default async ({ page, save, sheet, H }) => { await sheet('name', 'xt3', 'preview', [shots], cols) }
import { createServer } from 'node:http'
import { createReadStream, existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execSync } from 'node:child_process'
const here = fileURLToPath(new URL('.', import.meta.url)), [px, scenes, out] = process.argv.slice(2).map((p) => resolve(p))
const req = createRequire(import.meta.url), { rolldown } = req('rolldown')
let pw; try { pw = req('playwright') } catch { pw = createRequire(join(execSync('npm root -g').toString().trim(), 'x.js'))('playwright') }
const js = (await (await rolldown({ input: join(here, 'page.ts') })).generate({ format: 'esm', codeSplitting: false })).output[0].code
const srv = createServer((q, r) => {
  if (q.url === '/') { r.setHeader('content-type', 'text/html'); return r.end('<!doctype html><body><script type=module src=/p.js></script>') }
  if (q.url === '/p.js') { r.setHeader('content-type', 'text/javascript'); return r.end(js) }
  const f = join(px, q.url.slice(4)); if (!q.url.startsWith('/px/') || q.url.includes('..') || !existsSync(f)) { r.statusCode = 404; return r.end() }
  createReadStream(f).pipe(r)
}).listen(0, '127.0.0.1')
await new Promise((r) => srv.once('listening', r))
const b = await pw.chromium.launch(), page = await b.newPage()
page.on('console', (m) => console.log('[page]', m.text())); page.on('pageerror', (e) => console.log('[error]', e.message))
try {
  await page.goto(`http://127.0.0.1:${srv.address().port}/`); await page.waitForFunction(() => window.H)
  const save = (name, url) => { writeFileSync(join(out, name + '.png'), Buffer.from(url.split(',')[1], 'base64')); console.log('saved', name) }
  const sheet = async (name, photo, level, shots, cols = 3, patch = {}) => { const t = Date.now(); if (photo) await page.evaluate(([p, l, q]) => H.load(p, l, q), [photo, level, patch]); save(name, await page.evaluate(([s, c]) => H.sheet(s, c), [shots, cols])); console.log(name, Date.now() - t, 'ms') }
  await (await import(pathToFileURL(scenes))).default({ page, save, sheet })
} finally { await b.close(); srv.close() }
