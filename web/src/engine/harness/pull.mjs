// Fetch test pixels for run.mjs from a running Ephoto: node pull.mjs <server url> <photo file name> <name> <px dir>
// Read-only: it only asks the server for a photo's info and pixels.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [url, file, name, dir] = process.argv.slice(2), get = async (p) => { const r = await fetch(url + '/api' + p); if (!r.ok) throw new Error(`${p}: ${await r.text()}`); return r }
const photo = (await (await get('/photos')).json()).find((p) => p.path.endsWith(file))
if (!photo) throw new Error(`${file} is not in this library`)
const info = await (await get(`/photos/${photo.id}/info`)).json()
info.levels = {}; mkdirSync(dir, { recursive: true })
for (const level of ['small', 'preview', 'full']) {
  const b = Buffer.from(await (await get(`/photos/${photo.id}/pixels?level=${level}`)).arrayBuffer()), n = b.readUInt32LE(4), h = JSON.parse(b.subarray(8, 8 + n).toString())
  writeFileSync(join(dir, `${name}.${level}.bin`), b.subarray(b.length - h.width * h.height * 6)); info.levels[level] = [h.width, h.height]
}
writeFileSync(join(dir, name + '.json'), JSON.stringify(info)); console.log(name, info.width, info.height, Object.keys(info.levels).join(' '))
