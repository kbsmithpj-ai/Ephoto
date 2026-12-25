import { ArrowLeftRight, ClipboardCopy, ClipboardPaste, Columns2, Layers, PanelBottom, PanelLeft, PanelRight, Redo2, RotateCcw, Undo2, WandSparkles } from 'lucide-react'
import { openBatch, openCopySettings, openSync } from '../batch'
import { mod } from '../library/photoMenu'
import { useDevelop } from '../state/develop'
import { useLibrary } from '../state/library'
import { Button, IconButton, useMenu } from '../ui/kit'
import { dev, ui } from './actions'
import { fillZoom, fitZoom } from './geometry'
import { currentView, outSize, zoomTo } from './view'
import { useUi } from './ui'

function Zoom() {
  const view = useUi((s) => s.view), stage = useUi((s) => s.stage), cropping = useUi((s) => !!s.crop), menu = useMenu()
  useDevelop((s) => s.edit.crop); useDevelop((s) => s.info); useDevelop((s) => s.edit.orient.turns)
  const none = !dev().info, pct = stage.w && !cropping && !none ? Math.round(currentView().zoom * 100) : 0
  const items = [
    { label: 'Fit', keys: 'Z', checked: view.mode === 'fit', onSelect: () => zoomTo('fit') }, { label: 'Fill', checked: view.mode === 'fill', onSelect: () => zoomTo('fill') }, 'sep' as const,
    ...[50, 100, 200, 400].map((z) => ({ label: `${z}%`, checked: view.mode === 'free' && pct === z, onSelect: () => zoomTo(z / 100) })),
  ]
  const at = (z: number) => view.mode === 'free' && Math.abs(view.zoom - z) < 0.001
  return <div className="dv-zoom" role="group" aria-label="Zoom">
    <button type="button" disabled={cropping} className={view.mode === 'fit' ? 'on' : ''} title="Fit in window  (Z)" onClick={() => zoomTo('fit')}>Fit</button>
    <button type="button" disabled={cropping} className={view.mode === 'fill' ? 'on' : ''} title="Fill the window" onClick={() => zoomTo('fill')}>Fill</button>
    <button type="button" disabled={cropping} className={at(1) ? 'on' : ''} title="Actual pixels  (Z)" onClick={() => zoomTo(1)}>100%</button>
    <button type="button" disabled={cropping} className="num pct" title="More zoom levels" onClick={(e) => menu.open(e, items)}>{cropping ? 'Crop' : none ? '' : at(1) || view.mode !== 'free' ? `${pct}%` : <b>{pct}%</b>}</button>
    {menu.node}
  </div>
}

function UndoRedo() {
  const u = useDevelop((s) => !!s.info && s.index > 0), r = useDevelop((s) => !!s.info && s.index < s.history.length - 1), name = useDevelop((s) => (s.info && s.index > 0 ? s.history[s.index].label : ''))
  return <>
    <IconButton label={name ? `Undo ${name}` : 'Undo'} keys={`${mod}Z`} disabled={!u} onClick={() => dev().undo()}><Undo2 size={16} /></IconButton>
    <IconButton label="Redo" keys={`${mod}⇧Z`} disabled={!r} onClick={() => dev().redo()}><Redo2 size={16} /></IconButton>
  </>
}

export function Toolbar() {
  const before = useDevelop((s) => s.before), split = useDevelop((s) => s.compareSplit !== null), clip = useDevelop((s) => s.clipboard), ready = useDevelop((s) => !!s.info), edited = useDevelop((s) => !!s.info && (s.index > 0 || s.history[0]?.label === 'Opened'))
  const { left, right, film } = useUi(), n = useLibrary((s) => s.selection.size), menu = useMenu()
  const name = useLibrary((s) => s.photos.get(s.activeId ?? '')?.fileName ?? '')
  return (
    <div className="dv-bar" role="toolbar" aria-label="Develop tools">
      <IconButton label={left ? 'Hide left panel' : 'Show left panel'} keys="Tab hides both" active={false} onClick={() => ui().set({ left: !left })}><PanelLeft size={16} /></IconButton>
      <UndoRedo />
      <span className="gap" />
      <Zoom />
      <span className="gap" />
      <IconButton label="Hold to see the original" keys="\" active={before} onPointerDown={() => { dev().set({ before: true }); const up = () => { dev().set({ before: false }); removeEventListener('pointerup', up); removeEventListener('blur', up) }; addEventListener('pointerup', up); addEventListener('blur', up) }}><ArrowLeftRight size={16} /></IconButton>
      <IconButton label="Split before and after" keys="Y" active={split} onClick={() => dev().set({ compareSplit: split ? null : 0.5, before: false })}><Columns2 size={16} /></IconButton>
      <IconButton label="Reset all edits" keys={`${mod}⇧R`} disabled={!edited} onClick={() => dev().resetAll()}><RotateCcw size={15} /></IconButton>
      <div className="dv-name" title={name}>{name}</div>
      <Button size="sm" variant="ghost" icon={<ClipboardCopy size={14} />} disabled={!ready} title={`Copy settings  (${mod}C). Right-click to choose which.`} onClick={() => dev().copy()} onContextMenu={(e) => menu.open(e, [{ label: 'Copy settings', keys: `${mod}C`, onSelect: () => dev().copy() }, { label: 'Choose what to copy…', keys: `${mod}⇧C`, onSelect: () => openCopySettings(dev().photoId ?? undefined) }])}><span className="lbl">Copy</span></Button>
      <Button size="sm" variant="ghost" icon={<ClipboardPaste size={14} />} disabled={!clip || !ready} title={clip ? `Paste settings from ${clip.fromName}  (${mod}V)` : 'Copy settings from a photo first'} onClick={() => dev().paste()}><span className="lbl">Paste</span></Button>
      <Button size="sm" variant="ghost" icon={<Layers size={14} />} disabled={n < 2 || !ready} title={n < 2 ? 'Select more photos in the filmstrip to sync this edit to them' : `Copy this edit to the other ${n - 1} selected  (${mod}⇧S)`} onClick={() => openSync()}><span className="lbl">{n > 1 ? `Sync ${n}` : 'Sync'}</span></Button>
      <Button size="sm" icon={<WandSparkles size={14} />} title="Apply a batch recipe to the selected photos  (Shift R)" onClick={() => openBatch()}><span className="lbl">Recipes</span></Button>
      <span className="gap" />
      <IconButton label={film ? 'Hide filmstrip' : 'Show filmstrip'} onClick={() => ui().set({ film: !film })}><PanelBottom size={16} /></IconButton>
      <IconButton label={right ? 'Hide right panel' : 'Show right panel'} keys="Tab hides both" onClick={() => ui().set({ right: !right })}><PanelRight size={16} /></IconButton>
      {menu.node}
    </div>
  )
}
export { fillZoom, fitZoom, outSize }
