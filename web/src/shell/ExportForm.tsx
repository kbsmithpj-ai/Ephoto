import type { ReactNode } from 'react'
import type { ExportSettings } from '../types/models'
import { Checkbox, Segmented, Select, Slider, TextField } from '../ui/kit'

const Field = ({ label, children }: { label: string; children: ReactNode }) => <div className="ef"><span>{label}</span><div>{children}</div></div>
function Num({ label, value, onChange, unit }: { label: string; value: number; onChange(v: number): void; unit: string }) {
  return <span className="numf"><input type="number" min={1} aria-label={label} value={value || ''} onChange={(e) => onChange(Math.max(0, +e.target.value))} onKeyDown={(e) => e.stopPropagation()} /><i>{unit}</i></span>
}
/** the formats that can hold 16 bits */
const DEEP = new Set<ExportSettings['format']>(['tiff', 'png'])
const SIZE = { longEdge: 2048, shortEdge: 1080, megapixels: 12, fit: 1920 } as const

/** Every export setting except the destination. Used by the export dialog and the recipe export step. */
export function ExportForm({ s, set, sizeNote, nameNote }: { s: ExportSettings; set(p: Partial<ExportSettings>): void; sizeNote?: string; nameNote?: string }) {
  const r = s.resize, w = s.watermark, deep = DEEP.has(s.format)
  const setR = (p: Partial<ExportSettings['resize']>) => set({ resize: { ...r, ...p } }), setW = (p: Partial<ExportSettings['watermark']>) => set({ watermark: { ...w, ...p } })
  return <div className="eform">
    <Field label="Format"><Segmented label="Format" value={s.format} onChange={(format) => set({ format, bits: DEEP.has(format) ? s.bits : 8 })} options={{ jpeg: 'JPEG', tiff: 'TIFF', png: 'PNG', webp: 'WebP' }} />
      {deep && <Segmented label="Bit depth" value={String(s.bits)} onChange={(b) => set({ bits: +b as 8 | 16 })} options={{ 8: '8-bit', 16: '16-bit' }} />}</Field>
    {!deep && <Field label=""><Slider label="Quality" min={30} max={100} defaultValue={92} value={s.quality} onChange={(quality) => set({ quality })} format={(v) => String(v)} /></Field>}
    <Field label="Color space"><Select label="Color space" value={s.colorSpace} onChange={(colorSpace) => set({ colorSpace })} options={{ srgb: 'sRGB (web, sharing)', 'display-p3': 'Display P3 (modern screens)', 'adobe-rgb': 'Adobe RGB (print labs)' }} /></Field>
    <Field label="Size"><Select label="Size" value={r.mode} onChange={(mode) => setR({ mode, value: mode === 'none' ? r.value : SIZE[mode], value2: mode === 'fit' ? 1080 : undefined })} options={{ none: 'Full size', longEdge: 'Long edge', shortEdge: 'Short edge', fit: 'Fit inside', megapixels: 'Megapixels' }} />
      {r.mode !== 'none' && <Num label="Size value" value={r.value} onChange={(value) => setR({ value })} unit={r.mode === 'megapixels' ? 'MP' : 'px'} />}
      {r.mode === 'fit' && <><i className="by">by</i><Num label="Height" value={r.value2 ?? r.value} onChange={(value2) => setR({ value2 })} unit="px" /></>}
      {sizeNote && <em className="num">{sizeNote}</em>}</Field>
    {r.mode !== 'none' && <Field label=""><Checkbox label="Never enlarge" checked={r.noUpscale} onChange={(noUpscale) => setR({ noUpscale })} /></Field>}
    <Field label="Sharpen for"><Select label="Sharpen for" value={s.sharpen} onChange={(sharpen) => set({ sharpen })} options={{ none: 'Nothing', screen: 'Screen', 'print-matte': 'Matte paper', 'print-glossy': 'Glossy paper' }} />
      {s.sharpen !== 'none' && <Segmented label="Sharpening amount" value={s.sharpenAmount} onChange={(sharpenAmount) => set({ sharpenAmount })} options={{ low: 'Low', standard: 'Standard', high: 'High' }} />}</Field>
    <Field label="File name"><div className="grow"><TextField label="File name" hideLabel value={s.naming} onChange={(naming) => set({ naming })} />
      <div className="tokens">{Object.entries({ name: 'Name', seq: 'Number', date: 'Date', camera: 'Camera', rating: 'Rating' }).map(([t, label]) => <button type="button" key={t} title={`Insert {${t}}`} onClick={() => set({ naming: s.naming + (s.naming && !/[-_ ]$/.test(s.naming) ? '-' : '') + `{${t}}` })}>{label}</button>)}</div>
      {nameNote && <em>{nameNote}</em>}</div></Field>
    <Field label="If it exists"><Select label="If the file exists" value={s.conflict} onChange={(conflict) => set({ conflict })} options={{ rename: 'Add a number', overwrite: 'Replace it', skip: 'Skip the photo' }} /></Field>
    <Field label="Metadata"><Select label="Metadata" value={s.metadata} onChange={(metadata) => set({ metadata })} options={{ all: 'Keep everything', copyright: 'Copyright only', none: 'Remove all' }} />
      {s.metadata === 'all' && <Checkbox label="Remove location" checked={s.stripGps} onChange={(stripGps) => set({ stripGps })} />}</Field>
    <Field label="Watermark"><Checkbox label="Add text" checked={w.enabled} onChange={(enabled) => setW({ enabled })} /></Field>
    {w.enabled && <Field label=""><div className="grow wm"><TextField label="Watermark text" hideLabel placeholder="© Your name" value={w.text} onChange={(text) => setW({ text })} />
      <Select label="Watermark position" value={w.position} onChange={(position) => setW({ position })} options={{ br: 'Bottom right', bl: 'Bottom left', tr: 'Top right', tl: 'Top left', center: 'Center' }} />
      <Slider label="Opacity" min={5} max={100} defaultValue={60} value={w.opacity} onChange={(opacity) => setW({ opacity })} format={(v) => `${v}%`} /><Slider label="Size" min={1} max={12} step={0.5} defaultValue={3} value={w.size} onChange={(size) => setW({ size })} format={(v) => `${v}%`} /></div></Field>}
  </div>
}
