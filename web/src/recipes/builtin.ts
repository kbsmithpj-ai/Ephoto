import { DEFAULT_EXPORT, type ExportSettings, type Recipe, type RecipeStep } from '../types/models'

const preset = (slug: string, amount = 100): RecipeStep => ({ type: 'preset', presetId: 'builtin:' + slug, amount })
const web = (longEdge: number, over: Partial<ExportSettings> = {}): RecipeStep => ({
  type: 'export',
  settings: { ...DEFAULT_EXPORT, quality: 86, resize: { mode: 'longEdge', value: longEdge, noUpscale: true }, sharpen: 'screen', stripGps: true, ...over },
})
const R = (slug: string, name: string, description: string, steps: RecipeStep[]): Recipe => ({ id: 'builtin:' + slug, name, description, builtin: true, base: 'onTop', steps })

export const BUILTIN_RECIPES: Recipe[] = [
  R('event', 'Event: quick, even, clean', 'Corrects light, levels horizons and evens brightness across the set', [
    { type: 'autoStraighten' }, { type: 'autoTone', strength: 70 }, { type: 'matchExposure' },
    { type: 'settings', sections: ['basic', 'detail'], edit: { basic: { clarity: 5, vibrance: 8 }, detail: { sharpen: { amount: 50, masking: 25 } } } },
  ]),
  R('portraits', 'Portrait session', 'Soft Astia skin tones, matched brightness and small skin blemishes healed', [
    preset('soft-skin', 85), { type: 'autoTone', strength: 45 }, { type: 'matchExposure' }, { type: 'blemish', scope: 'skin', sensitivity: 40 },
  ]),
  R('landscapes', 'Landscape set', 'Level horizons, clean natural color and sensor dust removed', [
    { type: 'autoStraighten' }, preset('natural-landscape'), { type: 'autoTone', strength: 50 }, { type: 'blemish', scope: 'dust', sensitivity: 45 },
  ]),
  R('travel', 'Travel album', 'Warm film look, even brightness, then web-size JPEGs in an Exports folder', [
    { type: 'autoStraighten' }, preset('holiday-roll', 75), { type: 'autoTone', strength: 60 }, { type: 'matchExposure' }, web(2560),
  ]),
  R('bw', 'Black & white set', 'Acros black and white with matched brightness', [
    preset('everyday-bw'), { type: 'autoTone', strength: 50 }, { type: 'matchExposure' },
  ]),
  R('dust', 'Dust cleanup', 'Finds sensor dust in skies and plain areas and heals it', [{ type: 'blemish', scope: 'dust', sensitivity: 55 }]),
  R('match', 'Match brightness', 'Evens out exposure across the group and changes nothing else', [{ type: 'matchExposure' }]),
  R('web', 'Web gallery', 'Exports 2048 px JPEGs without location data', [web(2048)]),
  R('social', 'Social 4:5', 'Crops to 4:5 (5:4 for landscape shots) and exports 1350 px JPEGs', [{ type: 'crop', aspect: 0.8 }, web(1350, { naming: '{name}-social' })]),
  R('proofs', 'Client proofs', 'Quick correction, then small JPEGs marked “Proof”', [
    { type: 'autoTone', strength: 60 }, { type: 'matchExposure' },
    web(1600, { quality: 80, naming: '{name}-proof', watermark: { enabled: true, text: 'Proof', position: 'center', opacity: 35, size: 8 } }),
  ]),
  R('delivery', 'Full-size delivery', 'Full-resolution JPEGs at high quality, numbered in order', [
    { type: 'export', settings: { ...DEFAULT_EXPORT, quality: 95, sharpen: 'none', naming: '{seq}-{name}' } },
  ]),
]
