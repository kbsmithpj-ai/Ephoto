import type { CurvePoints, DeepPartial, EditParams, GradeWheel } from '../types/edits'
import type { Preset } from '../types/models'

type E = DeepPartial<EditParams>
/** choosing a look also leaves the black & white mixer, so a color preset is never swallowed by it */
const look = (id: string, amount = 100): E => ({ look: { id, amount }, bw: { enabled: false } })
const tint = (hue: number, sat: number, lum = 0): GradeWheel => ({ hue, sat, lum })
const grain = (amount: number, size = 25, roughness = 50) => ({ amount, size, roughness })
const vignette = (amount: number, midpoint = 50, feather = 60) => ({ amount, midpoint, feather })

/** point curves: an S, an S with lifted blacks, and a flatter matte toe */
const S: CurvePoints = [[0, 0], [0.25, 0.225], [0.75, 0.775], [1, 1]]
const LIFT: CurvePoints = [[0, 0.03], [0.25, 0.225], [0.75, 0.775], [1, 0.99]]
const MATTE: CurvePoints = [[0, 0.06], [0.12, 0.12], [0.3, 0.27], [0.75, 0.775], [1, 0.98]]

const G: [group: string, items: [slug: string, name: string, description: string, edit: E][]][] = [
  ['Quick fixes', [
    ['clean-start', 'Clean start', 'A light polish that suits almost any photo', { basic: { contrast: 8, highlights: -25, shadows: 18, whites: 8, blacks: -6, clarity: 6, vibrance: 10 }, detail: { sharpen: { amount: 50, masking: 20 } } }],
    ['brighten-subject', 'Brighten subject', 'Lifts a face or subject that came out too dark', { basic: { exposure: 0.35, contrast: 5, highlights: -32, shadows: 32 } }],
    ['recover-sky', 'Recover sky', 'Brings back cloud detail and deepens blue', { basic: { highlights: -65, whites: -12, dehaze: 8 }, hsl: { lum: { blue: -16, aqua: -8 }, sat: { blue: 8 } } }],
    ['open-shadows', 'Open shadows', 'Shows what is hiding in the dark areas', { basic: { shadows: 50, blacks: 12, contrast: 6 } }],
    ['punch', 'Punch', 'More contrast and color, evenly', { basic: { contrast: 22, whites: 10, blacks: -10, clarity: 14, vibrance: 18 } }],
    ['soft-light', 'Soft light', 'Gentler contrast with a slight glow', { basic: { contrast: -14, highlights: -20, shadows: 18, clarity: -10 }, effects: { bloom: 12 } }],
    ['cut-haze', 'Cut haze', 'Clears mist, smog and window glare', { basic: { dehaze: 28, blacks: -6, vibrance: 6 } }],
    ['calm-color', 'Calm color', 'Turns loud colors down without going gray', { basic: { vibrance: -14, saturation: -6 } }],
    ['high-iso', 'High-ISO cleanup', 'Smooths noise from about ISO 3200 up', { basic: { texture: -4 }, detail: { sharpen: { amount: 35, radius: 1.2, detail: 15, masking: 45 }, noise: { luminance: 35, lumDetail: 45, color: 45 } } }],
    ['crisp-detail', 'Crisp detail', 'Sharper texture for landscapes and products', { basic: { texture: 18, clarity: 8 }, detail: { sharpen: { amount: 75, radius: 0.8, detail: 35, masking: 25 } } }],
  ]],
  ['Moody cinematic', [
    ['cold-pines', 'Cold pines', 'Teal-black shade, with yellow and skin left warm', { ...look('classic-chrome', 90), basic: { exposure: -0.15, contrast: 10, highlights: -30, shadows: 10, blacks: -8, clarity: 8 }, curve: { rgb: LIFT }, hsl: { hue: { green: 25, aqua: 6, blue: -14 }, sat: { green: -40, blue: -15, yellow: 6, orange: 4 }, lum: { green: -18, blue: -10 } }, grade: { shadows: tint(195, 26), highlights: tint(45, 5) }, effects: { vignette: vignette(-14) } }],
    ['burgundy-coat', 'Burgundy coat', 'Quiet olive greens, so reds and skin stand out', { ...look('classic-chrome', 80), basic: { contrast: 8, highlights: -20, shadows: 8 }, curve: { rgb: S }, hsl: { hue: { green: -22 }, sat: { green: -55, yellow: -36, aqua: -30, blue: -24, red: 14 }, lum: { green: -16, yellow: -6, red: -6 } }, effects: { vignette: vignette(-10) } }],
    ['rust-and-denim', 'Rust and denim', 'Burnt orange against deep blue-green', { ...look('teal-orange', 80), basic: { contrast: 12, highlights: -25, blacks: -6, clarity: 8, vibrance: 6 }, curve: { rgb: LIFT }, hsl: { hue: { yellow: -28, orange: -6, green: 12, blue: -12 }, sat: { orange: 8, green: -30 }, lum: { orange: -4, blue: -10 } }, grade: { shadows: tint(205, 10), highlights: tint(45, 6) }, effects: { vignette: vignette(-10) } }],
    ['october-lake', 'October lake', 'Leaves turned gold under a clean blue sky', { ...look('provia', 90), basic: { exposure: 0.15, contrast: 8, highlights: -40, shadows: 25, clarity: 6 }, curve: { rgb: S }, hsl: { hue: { yellow: -30, green: -45, blue: -20 }, sat: { yellow: 10, orange: 10, green: -10, blue: -6 }, lum: { yellow: 6, orange: 4 } }, grade: { shadows: tint(205, 5) } }],
    ['slow-pour', 'Slow pour', 'Dark coffee browns and soft matte blacks', { ...look('classic-chrome', 75), basic: { exposure: -0.2, contrast: 14, highlights: -25, shadows: 6, texture: 8, clarity: 8 }, curve: { rgb: MATTE }, hsl: { hue: { yellow: -18 }, sat: { green: -35, blue: -30, aqua: -25, orange: 10, yellow: -8 }, lum: { blue: -12 } }, grade: { shadows: tint(30, 6), highlights: tint(48, 9) }, effects: { vignette: vignette(-20, 45, 70) } }],
    ['headlights', 'Headlights', 'Steel blue dusk with amber lamps', { ...look('cool-chrome-64', 80), basic: { exposure: -0.2, contrast: 6, highlights: -30, shadows: 12, vibrance: -8 }, curve: { rgb: LIFT }, hsl: { hue: { blue: -12, yellow: -20 }, sat: { blue: -28, green: -45, orange: 14, red: 6 }, lum: { blue: -8 } }, grade: { shadows: tint(202, 18), midtones: tint(210, 7), highlights: tint(42, 6) }, effects: { halation: 10, vignette: vignette(-14) } }],
    ['highland', 'Highland', 'Earthy gold hills, heavy shade and a cream sky', { ...look('nostalgic-neg', 70), basic: { contrast: 14, highlights: -35, blacks: -6, clarity: 10 }, curve: { rgb: LIFT }, hsl: { hue: { green: -40, yellow: -16 }, sat: { green: -30, yellow: -14, blue: -45, aqua: -40 }, lum: { green: -14, yellow: -8 } }, grade: { highlights: tint(50, 8) }, effects: { vignette: vignette(-12) } }],
    ['freezing-point', 'Freezing point', 'Crisp pale blues for snow, ice and cold mornings', { ...look('provia', 80), basic: { contrast: 8, highlights: -35, shadows: 30, blacks: -16, clarity: 12, vibrance: 8 }, curve: { rgb: LIFT }, hsl: { hue: { blue: -16 }, sat: { blue: -20, aqua: -10 }, lum: { blue: 10 } }, grade: { shadows: tint(212, 10), midtones: tint(212, 12), highlights: tint(215, 5) } }],
    ['storm-crossing', 'Storm crossing', 'Rich, heavy cloud and drained blues', { ...look('eterna-bleach', 45), basic: { contrast: 18, highlights: -50, clarity: 15, dehaze: 8 }, curve: { rgb: S }, hsl: { sat: { blue: -35, aqua: -30 }, lum: { blue: -10 } }, grade: { shadows: tint(215, 6) }, effects: { vignette: vignette(-22) } }],
    ['less-is-more', 'Less is more', 'Low contrast and hushed color, close to real life', { ...look('pro-neg-std', 90), basic: { exposure: 0.1, contrast: -16, highlights: -22, shadows: 14 }, curve: { rgb: LIFT }, hsl: { hue: { green: -12 }, sat: { yellow: -28, orange: -10, green: -30, blue: -16, aqua: -16 } }, effects: { vignette: vignette(-6) } }],
    ['lab-scan', 'Lab scan', 'Golden portrait film with the blacks set firmly', { ...look('warm-portrait-400'), basic: { contrast: 6, highlights: -14 }, curve: { rgb: [[0.035, 0], [0.25, 0.225], [0.75, 0.765], [1, 1]] }, effects: { grain: grain(16, 30), halation: 7 } }],
    ['ink-and-ash', 'Ink and ash', 'Gritty black and white with matte blacks', { ...look('acros', 100), basic: { contrast: 12, highlights: -20, shadows: 8, clarity: 16, dehaze: 8 }, curve: { rgb: MATTE }, effects: { grain: grain(24, 32), vignette: vignette(-12) } }],
  ]],
  ['Portrait', [
    ['soft-skin', 'Soft skin', 'Astia tones with smoother, lighter skin', { ...look('astia'), basic: { highlights: -15, shadows: 10, texture: -14, clarity: -5 }, hsl: { lum: { orange: 6, red: 3 } }, detail: { sharpen: { masking: 55 } } }],
    ['studio-neutral', 'Studio neutral', 'Quiet, accurate color for controlled light', { ...look('pro-neg-std'), basic: { contrast: 6, whites: 6, texture: -5 }, detail: { sharpen: { masking: 45 } } }],
    ['outdoor-portrait', 'Outdoor portrait', 'Holds bright backgrounds and calms greens', { ...look('pro-neg-hi'), basic: { highlights: -28, shadows: 20, vibrance: 6 }, hsl: { sat: { green: -16, yellow: -8 }, lum: { green: -6 } } }],
    ['warm-glow', 'Warm glow', 'Creamy film warmth with a soft edge', { ...look('warm-portrait-400'), basic: { exposure: 0.1, texture: -8, highlights: -12 }, effects: { bloom: 8, vignette: vignette(-8) } }],
    ['airy-portrait', 'Airy portrait', 'Bright, pale and gentle', { ...look('pastel-portrait-160'), basic: { exposure: 0.25, highlights: -22, shadows: 20 } }],
    ['even-skin', 'Even skin tone', 'Evens red, blotchy skin and keeps your look', { basic: { texture: -6 }, hsl: { hue: { red: 8 }, sat: { red: -10, orange: -6 }, lum: { red: 5, orange: 5 } } }],
  ]],
  ['Landscape', [
    ['vivid-landscape', 'Vivid landscape', 'Velvia color with sky and shadow detail held', { ...look('velvia', 85), basic: { highlights: -32, shadows: 22, clarity: 10, dehaze: 5 } }],
    ['natural-landscape', 'Natural landscape', 'Clean and detailed, close to what you saw', { ...look('provia'), basic: { highlights: -28, shadows: 16, texture: 10, clarity: 6, vibrance: 6 }, detail: { sharpen: { amount: 60, radius: 0.9, masking: 15 } } }],
    ['moody-forest', 'Moody forest', 'Dark, cool greens with heavy shade', { ...look('classic-chrome'), basic: { exposure: -0.2, highlights: -25, clarity: 6 }, hsl: { hue: { yellow: 14, green: 12 }, sat: { yellow: -20, green: -18 }, lum: { green: -10 } }, grade: { shadows: tint(195, 9) }, effects: { vignette: vignette(-14) } }],
    ['autumn', 'Autumn color', 'Richer reds, oranges and golds', { basic: { vibrance: 8 }, hsl: { hue: { yellow: -14, green: -20 }, sat: { red: 8, orange: 14, yellow: 10, green: -10 }, lum: { orange: 4 } } }],
    ['blue-hour', 'Blue hour', 'Deepens dusk blues, keeps lit windows warm', { basic: { highlights: -20, shadows: 12, contrast: 6 }, hsl: { sat: { blue: 10, orange: 6 }, hue: { blue: -4 } }, grade: { shadows: tint(228, 12), highlights: tint(38, 6) } }],
    ['misty-morning', 'Misty morning', 'Pale and quiet, with the mist left in', { basic: { contrast: -14, dehaze: -10, highlights: -15, vibrance: -8 }, effects: { bloom: 10, fade: 8 }, grade: { shadows: tint(215, 6) } }],
  ]],
  ['Street', [
    ['documentary', 'Documentary', 'Classic Chrome with a little bite and grain', { ...look('classic-chrome'), basic: { contrast: 6, clarity: 8 }, effects: { grain: grain(14) } }],
    ['snapshot', 'Snapshot', 'Classic Neg. like a corner-shop print', { ...look('classic-neg'), basic: { shadows: 8 }, effects: { grain: grain(18, 30), vignette: vignette(-8) } }],
    ['city-grit', 'City grit', 'Drained color, hard edges, visible grain', { ...look('eterna-bleach', 85), basic: { clarity: 20, texture: 8, shadows: 10 }, effects: { grain: grain(22, 30, 60) } }],
    ['gray-day', 'Gray day', 'Gives flat overcast light some life', { ...look('overcast-400'), basic: { exposure: 0.1, contrast: 10, dehaze: 6, vibrance: 6 } }],
  ]],
  ['Travel & golden hour', [
    ['low-sun', 'Low sun', 'Honeyed light for the last hour of the day', { ...look('golden-hour', 90), basic: { highlights: -25, shadows: 15 }, effects: { bloom: 8 } }],
    ['bright-beach', 'Bright beach', 'Clear turquoise water and clean sand', { ...look('vivid-100', 85), basic: { exposure: 0.1, highlights: -38, shadows: 12 }, hsl: { hue: { aqua: -5 }, lum: { aqua: 8 }, sat: { yellow: -10 } } }],
    ['old-album', 'Old album', 'Amber Nostalgic Neg. with a light fade', { ...look('nostalgic-neg'), effects: { grain: grain(14, 30), fade: 6 } }],
    ['faded-postcard', 'Faded postcard', 'Worn print colors and lifted blacks', { ...look('faded-print', 85), basic: { contrast: 6 }, effects: { grain: grain(16, 35), vignette: vignette(-6) } }],
  ]],
  ['Night & city', [
    ['neon-night', 'Neon night', 'Teal shadows and glowing signs', { ...look('tungsten-night-800'), basic: { highlights: -28, shadows: 10 }, detail: { noise: { luminance: 18, color: 35 } }, effects: { halation: 35 } }],
    ['cinema-grade', 'Cinema grade', 'Teal and orange with calm highlights', { ...look('teal-orange', 90), basic: { highlights: -18, blacks: -4 }, effects: { vignette: vignette(-10) } }],
    ['quiet-night', 'Quiet night', 'Cool, dark and still', { ...look('moonlight'), basic: { highlights: -20 }, detail: { noise: { luminance: 20, color: 35 } } }],
    ['tame-street-lights', 'Tame street lights', 'Balances orange lamps back to neutral', { wb: { mode: 'auto' }, basic: { highlights: -30 }, hsl: { sat: { orange: -18, yellow: -18 } } }],
  ]],
  ['Food & product', [
    ['fresh-food', 'Fresh food', 'Bright and appetising, with clean whites', { ...look('provia'), basic: { exposure: 0.2, highlights: -15, shadows: 20, whites: 8, texture: 8, vibrance: 8 }, hsl: { sat: { red: 5, orange: 5 }, lum: { green: 5, yellow: 5 } } }],
    ['dark-rich', 'Dark and rich', 'Low-key light for coffee, wood and bread', { ...look('classic-chrome', 80), basic: { exposure: -0.3, contrast: 14, shadows: 8, texture: 10, clarity: 6 }, hsl: { sat: { orange: 8 } }, effects: { vignette: vignette(-20, 45, 70) } }],
    ['clean-product', 'Clean product', 'True color, white background, sharp edges', { ...look('reala-ace'), basic: { exposure: 0.2, whites: 18, clarity: 6 }, detail: { sharpen: { amount: 65, radius: 0.8, masking: 30 } } }],
  ]],
  ['Black & white', [
    ['everyday-bw', 'Everyday black and white', 'Acros with a touch of grain', { ...look('acros'), basic: { contrast: 4, clarity: 6 }, effects: { grain: grain(10) } }],
    ['dramatic-sky', 'Dramatic sky', 'Red filter for dark skies and bright cloud', { ...look('acros-r'), basic: { highlights: -35, clarity: 16, dehaze: 12 }, effects: { vignette: vignette(-12) } }],
    ['soft-bw-portrait', 'Soft portrait', 'Pale, smooth skin and gentle blacks', { ...look('mono-ye'), basic: { highlights: -15, shadows: 12, texture: -12, clarity: -5 }, detail: { sharpen: { masking: 55 } } }],
    ['night-street-bw', 'Night street', 'Heavy grain and hard contrast', { ...look('bw-high-3200'), basic: { shadows: 10, clarity: 12 }, effects: { grain: grain(48, 45, 65) } }],
    ['silver-print', 'Silver print', 'Long gray scale with fine grain', { ...look('bw-fine-100'), basic: { texture: 8, contrast: 5 }, effects: { grain: grain(8, 15) } }],
    ['toned-print', 'Toned print', 'Plum-toned blacks and a darkened edge', { ...look('bw-selenium'), effects: { grain: grain(10), vignette: vignette(-12) } }],
  ]],
  ['Film', [
    ['slide-projector', 'Slide projector', 'Cool archive chrome with fine grain', { ...look('cool-chrome-64'), basic: { highlights: -10 }, effects: { grain: grain(8, 15) } }],
    ['holiday-roll', 'Holiday roll', 'Golden everyday film, warm and grainy', { ...look('everyday-200'), effects: { grain: grain(18, 30), halation: 10 } }],
    ['pushed-film', 'Pushed film', 'Classic Neg. pushed two stops: harder, coarser', { ...look('classic-neg'), basic: { contrast: 16, blacks: -4 }, effects: { grain: grain(40, 42, 60) } }],
    ['cinema-still', 'Cinema still', 'Eterna graded for a screen, with soft halation', { ...look('eterna'), basic: { contrast: 14, whites: 10 }, effects: { grain: grain(12, 20), halation: 14 } }],
    ['matte-finish', 'Matte finish', 'Lifted blacks and muted color', { ...look('faded-matte'), effects: { grain: grain(10) } }],
    ['cross-processed', 'Cross-processed', 'Acid yellow light over blue shadows', { ...look('cross-process', 80), effects: { grain: grain(14), vignette: vignette(-10) } }],
  ]],
]

export const PRESET_ID = 'builtin:'
export const BUILTIN_PRESETS: Preset[] = G.flatMap(([group, items]) => items.map(([slug, name, description, edit]) => ({ id: PRESET_ID + slug, name, group, description, builtin: true, edit })))
export const PRESET_GROUPS: string[] = G.map(([g]) => g)
