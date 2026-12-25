import type { ReactNode } from 'react'
import type { ExportSettings } from '../types/models'
import { Checkbox, Segmented, Select, Slider, TextField } from '../ui/kit'

const Field = ({ label, children }: { label: string; children: ReactNode }) => <div className="ef"><span>{label}</span><div>{children}</div></div>
function Num({ label, value, onChange, unit }: { label: string; value: number; onChange(v: number): void; unit: string }) {
  return <span className="numf"><input type="number" min={1} aria-label={label} value={value || ''} onChange={(e) => onChange(Math.max(0, +e.target.value))} onKeyDown={(e) => e.stopPropagation()} /><i>{unit}</i></span>
}
const SIZE = { longEdge: 2048, shortEdge: 1080, megapixels: 12, fit: 1920 } as const

/** Every export setting except the destination. Used by the export dialog and the recipe export step. */
export function ExportForm({ s, set, sizeNote, nameNote }: { s: ExportSettings; set(p: Partial<ExportSettings>): void; sizeNote?: string; nameNote?: string }) {
  const r = s.resize, w = s.watermark
  const setR = (p: Partial<ExportSettings['resize']>) => set({ resize: { ...r, ...p } }), setW = (p: Partial<ExportSettings['watermark']>) => set({ watermark: { ...w, ...p } })
  return <div className="eform">
    <Field label="Format"><Segmented label="Format" value={s.format} onChange={(format) => set({ format, bits: format === 'jpeg' || format === 'webp' ? 8 : s.bits })} options={[{ value: 'jpeg', label: 'JPEG' }, { value: 'tiff', label: 'TIFF' }, { value: 'png', label: 'PNG' }, { value: 'webp', label: 'WebP' }]} />
      {s.format === 'tiff' || s.format === 'png' ? <Segmented label="Bit depth" value={String(s.bits)} onChange={(b) => set({ bits: +b as 8 | 16 })} options={[{ value: '8', label: '8-bit' }, { value: '16', label: '16-bit' }]} /> : null}</Field>
    {(s.format === 'jpeg' || s.format === 'webp') && <Field label=""><Slider label="Quality" min={30} max={100} defaultValue={92} value={s.quality} onChange={(quality) => set({ quality })} format={(v) => String(v)} /></Field>}
    <Field label="Color space"><Select label="Color space" value={s.colorSpace} onChange={(colorSpace) => set({ colorSpace })} options={[{ value: 'srgb', label: 'sRGB (web, sharing)' }, { value: 'display-p3', label: 'Display P3 (modern screens)' }, { value: 'adobe-rgb', label: 'Adobe RGB (print labs)' }]} /></Field>
    <Field label="Size"><Select label="Size" value={r.mode} onChange={(mode) => setR({ mode, value: mode === 'none' ? r.value : SIZE[mode], value2: mode === 'fit' ? 1080 : undefined })} options={[{ value: 'none', label: 'Full size' }, { value: 'longEdge', label: 'Long edge' }, { value: 'shortEdge', label: 'Short edge' }, { value: 'fit', label: 'Fit inside' }, { value: 'megapixels', label: 'Megapixels' }]} />
      {r.mode !== 'none' && <Num label="Size value" value={r.value} onChange={(value) => setR({ value })} unit={r.mode === 'megapixels' ? 'MP' : 'px'} />}
      {r.mode === 'fit' && <><i className="by">by</i><Num label="Height" value={r.value2 ?? r.value} onChange={(value2) => setR({ value2 })} unit="px" /></>}
      {sizeNote && <em className="num">{sizeNote}</em>}</Field>
    {r.mode !== 'none' && <Field label=""><Checkbox label="Never enlarge" checked={r.noUpscale} onChange={(noUpscale) => setR({ noUpscale })} /></Field>}
    <Field label="Sharpen for"><Select label="Sharpen for" value={s.sharpen} onChange={(sharpen) => set({ sharpen })} options={[{ value: 'none', label: 'Nothing' }, { value: 'screen', label: 'Screen' }, { value: 'print-matte', label: 'Matte paper' }, { value: 'print-glossy', label: 'Glossy paper' }]} />
      {s.sharpen !== 'none' && <Segmented label="Sharpening amount" value={s.sharpenAmount} onChange={(sharpenAmount) => set({ sharpenAmount })} options={[{ value: 'low', label: 'Low' }, { value: 'standard', label: 'Standard' }, { value: 'high', label: 'High' }]} />}</Field>
    <Field label="File name"><div className="grow"><TextField label="File name" hideLabel value={s.naming} onChange={(naming) => set({ naming })} />
      <div className="tokens">{['name', 'seq', 'date', 'camera', 'rating'].map((t) => <button type="button" key={t} title={`Insert {${t}}`} onClick={() => set({ naming: s.naming + (s.naming && !/[-_ ]$/.test(s.naming) ? '-' : '') + `{${t}}` })}>{{ name: 'Name', seq: 'Number', date: 'Date', camera: 'Camera', rating: 'Rating' }[t]}</button>)}</div>
      {nameNote && <em>{nameNote}</em>}</div></Field>
    <Field label="If it exists"><Select label="If the file exists" value={s.conflict} onChange={(conflict) => set({ conflict })} options={[{ value: 'rename', label: 'Add a number' }, { value: 'overwrite', label: 'Replace it' }, { value: 'skip', label: 'Skip the photo' }]} /></Field>
    <Field label="Metadata"><Select label="Metadata" value={s.metadata} onChange={(metadata) => set({ metadata })} options={[{ value: 'all', label: 'Keep everything' }, { value: 'copyright', label: 'Copyright only' }, { value: 'none', label: 'Remove all' }]} />
      {s.metadata === 'all' && <Checkbox label="Remove location" checked={s.stripGps} onChange={(stripGps) => set({ stripGps })} />}</Field>
    <Field label="Watermark"><Checkbox label="Add text" checked={w.enabled} onChange={(enabled) => setW({ enabled })} /></Field>
    {w.enabled && <Field label=""><div className="grow wm"><TextField label="Watermark text" hideLabel placeholder="© Your name" value={w.text} onChange={(text) => setW({ text })} />
      <Select label="Watermark position" value={w.position} onChange={(position) => setW({ position })} options={[{ value: 'br', label: 'Bottom right' }, { value: 'bl', label: 'Bottom left' }, { value: 'tr', label: 'Top right' }, { value: 'tl', label: 'Top left' }, { value: 'center', label: 'Center' }]} />
      <Slider label="Opacity" min={5} max={100} defaultValue={60} value={w.opacity} onChange={(opacity) => setW({ opacity })} format={(v) => `${v}%`} /><Slider label="Size" min={1} max={12} step={0.5} defaultValue={3} value={w.size} onChange={(size) => setW({ size })} format={(v) => `${v}%`} /></div></Field>}
  </div>
}
