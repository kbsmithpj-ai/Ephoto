import type { LookDef } from './build'
import type { LookMeta } from './index'

type Entry = Omit<LookMeta, 'mono'> & { def: LookDef }
const F = 'Fujifilm', B = 'Black & white', S = 'Film stocks', C = 'Creative'

/**
 * Every look as data. Tone numbers: see Tone in engine/math.ts. Tints are [Oklab hue, strength]:
 * 25 red, 60 orange, 95 yellow, 145 green, 195 cyan, 255 blue, 300 purple, 345 magenta.
 */
export const DEFINITIONS: Entry[] = [
  { id: 'standard', name: 'Standard', group: 'Base', description: 'Neutral color with a natural contrast curve', def: { tone: {}, sat: 1 } },
  { id: 'linear', name: 'Flat', group: 'Base', description: 'Low contrast, no styling. A blank page for your own grade', def: { tone: { contrast: 0.135, toe: 2.4, shoulder: 3.2 }, sat: 0.9, rolloff: 0.05 } },

  { id: 'provia', name: 'Provia', group: F, description: 'All-round color with clean blues and a little extra snap',
    def: { tone: { contrast: 0.192, toe: 3.1 }, sat: 1.05, bands: { red: { s: 0.03 }, blue: { s: 0.08, l: -0.02 }, aqua: { s: 0.04 }, green: { s: 0.03, h: 2 } } } },
  { id: 'velvia', name: 'Velvia', group: F, description: 'Vivid slide film. Deep skies, dense greens, strong reds',
    def: { tone: { contrast: 0.212, toe: 3.6, shoulder: 4.4, mid: 0.452 }, sat: 1.27, rolloff: 0.32, bands: { red: { s: 0.06, h: -3, l: -0.03 }, orange: { s: -0.05 }, green: { s: 0.12, h: 4, l: -0.04 }, blue: { s: 0.12, h: 3, l: -0.06 }, purple: { s: 0.08 }, magenta: { s: 0.08 } } } },
  { id: 'astia', name: 'Astia', group: F, description: 'Soft tones and smooth skin, with lively greens and blues',
    def: { tone: { contrast: 0.172, toe: 2.6, shoulder: 4, mid: 0.468 }, sat: 1.04, satTone: [0.95, 1, 1.05], bands: { orange: { s: -0.08, h: -3, l: 0.012 }, red: { h: -3, s: 0.02 }, green: { s: 0.08 }, blue: { s: 0.08, h: -2 } }, highlights: [20, 0.35] } },
  { id: 'classic-chrome', name: 'Classic Chrome', group: F, description: 'Muted documentary color. Dusty blues, brown reds, firm shadows',
    def: { tone: { contrast: 0.192, toe: 3.6, shoulder: 4.2, mid: 0.457 }, sat: 0.9, satTone: [0.86, 1, 0.92], bands: { red: { s: -0.02, h: -1 }, orange: { s: -0.12, h: -3, l: -0.01 }, yellow: { s: -0.08, h: 2, l: -0.01 }, green: { s: -0.04, h: 8, l: -0.03 }, aqua: { s: -0.12, h: 2 }, blue: { s: -0.1, h: -9, l: 0.01 }, purple: { s: -0.22 }, magenta: { s: -0.22, h: 5, l: -0.02 } }, highlights: [90, 0.35] } },
  { id: 'reala-ace', name: 'Reala Ace', group: F, description: 'True-to-life color with crisp midtones',
    def: { tone: { contrast: 0.2, toe: 2.8, shoulder: 3.7 }, sat: 0.91, hueKeep: 0.9, bands: { green: { s: -0.05, h: 3 }, yellow: { s: -0.04 }, blue: { s: -0.02, h: -2 }, orange: { s: -0.02 } }, shadows: [200, 0.5], highlights: [80, 0.3] } },
  { id: 'pro-neg-std', name: 'Pro Neg. Std', group: F, description: 'Gentle portrait negative. Low contrast, quiet skin tones',
    def: { tone: { contrast: 0.163, toe: 2.5, shoulder: 3.9, mid: 0.462 }, sat: 0.82, bands: { orange: { s: -0.06, h: 1 }, red: { s: -0.08 }, green: { s: -0.1 }, blue: { s: -0.08, h: -3 }, magenta: { s: -0.12 } } } },
  { id: 'pro-neg-hi', name: 'Pro Neg. Hi', group: F, description: 'Portrait negative with a firmer curve for outdoor light',
    def: { tone: { contrast: 0.196, toe: 3, shoulder: 3.5 }, sat: 0.86, bands: { orange: { s: -0.05, h: 1 }, red: { s: -0.06 }, green: { s: -0.08 }, blue: { s: -0.06, h: -3 }, magenta: { s: -0.1 } } } },
  { id: 'classic-neg', name: 'Classic Neg.', group: F, description: 'Snapshot print film. Hard contrast, cyan shadows, rosy highlights',
    def: { tone: { contrast: 0.206, toe: 2.9, shoulder: 3.7, black: 0.018, mid: 0.452 }, sat: 0.87, satTone: [0.72, 1, 0.98], bands: { red: { s: 0.06, h: 3, l: -0.05 }, orange: { s: 0.02, h: -3 }, yellow: { s: -0.12, h: -7 }, green: { s: -0.22, h: 14, l: -0.05 }, aqua: { s: -0.05, h: 5 }, blue: { s: -0.12, h: -13, l: -0.03 }, purple: { s: -0.15 }, magenta: { s: -0.05 } }, shadows: [185, 1.5], highlights: [15, 0.9] } },
  { id: 'nostalgic-neg', name: 'Nostalgic Neg.', group: F, description: 'Amber highlights and rich, soft shadows. Like a 1970s photo book',
    def: { tone: { contrast: 0.17, toe: 2.5, shoulder: 3.7, black: 0.014, mid: 0.462 }, sat: 0.97, satTone: [1.15, 1, 0.92], bands: { red: { h: 5, s: 0.04 }, orange: { h: 3 }, yellow: { h: -8, s: 0.02 }, green: { h: -10, s: -0.14 }, aqua: { s: -0.12 }, blue: { s: -0.18, h: -6 }, purple: { s: -0.12 } }, midtones: [75, 0.7], highlights: [80, 2.1] } },
  { id: 'eterna', name: 'Eterna', group: F, description: 'Cinema film. Very soft contrast, calm color, open shadows',
    def: { tone: { contrast: 0.138, toe: 2.2, shoulder: 2.4, black: 0.022, white: 0.965, mid: 0.44 }, sat: 0.79, bands: { red: { s: -0.05 }, green: { s: -0.12, h: 5 }, yellow: { s: -0.08 }, blue: { s: -0.06, h: -6 }, magenta: { s: -0.14 } }, shadows: [200, 0.7] } },
  { id: 'eterna-bleach', name: 'Eterna Bleach Bypass', group: F, description: 'Silver-heavy cinema look. Very low color, high contrast',
    def: { tone: { contrast: 0.23, toe: 2.9, shoulder: 3, black: 0.012, mid: 0.445 }, sat: 0.43, satTone: [0.85, 1, 0.8], bands: { orange: { s: 0.1 }, green: { s: -0.15 }, blue: { h: -8 } }, shadows: [220, 0.5] } },

  { id: 'acros', name: 'Acros', group: B, description: 'Fine, smooth black and white with deep blacks', def: { mono: [0.28, 0.62, 0.1], tone: { contrast: 0.2, toe: 3.6, shoulder: 3.6, mid: 0.455 } } },
  { id: 'acros-ye', name: 'Acros + yellow filter', group: B, description: 'Slightly darker skies, more cloud detail', def: { mono: [0.4, 0.62, -0.02], tone: { contrast: 0.204, toe: 3.6, shoulder: 3.6, mid: 0.455 } } },
  { id: 'acros-r', name: 'Acros + red filter', group: B, description: 'Dark, dramatic skies and pale skin', def: { mono: [0.88, 0.16, -0.04], tone: { contrast: 0.212, toe: 3.5, shoulder: 3.7, mid: 0.452 } } },
  { id: 'acros-g', name: 'Acros + green filter', group: B, description: 'Lighter foliage, deeper skin and lips', def: { mono: [0.02, 0.92, 0.06], tone: { contrast: 0.2, toe: 3.6, shoulder: 3.6, mid: 0.455 } } },
  { id: 'mono', name: 'Monochrome', group: B, description: 'Plain black and white, moderate contrast', def: { mono: [0.2627, 0.678, 0.0593], tone: { contrast: 0.178, toe: 2.7, shoulder: 3.8 } } },
  { id: 'mono-ye', name: 'Monochrome + yellow filter', group: B, description: 'Moderate contrast, slightly darker skies', def: { mono: [0.38, 0.65, -0.03], tone: { contrast: 0.18, toe: 2.7, shoulder: 3.8 } } },
  { id: 'mono-r', name: 'Monochrome + red filter', group: B, description: 'Moderate contrast, dark skies, pale skin', def: { mono: [0.86, 0.18, -0.04], tone: { contrast: 0.186, toe: 2.7, shoulder: 3.8 } } },
  { id: 'mono-g', name: 'Monochrome + green filter', group: B, description: 'Moderate contrast, light foliage, deeper skin', def: { mono: [0.02, 0.92, 0.06], tone: { contrast: 0.178, toe: 2.7, shoulder: 3.8 } } },
  { id: 'sepia', name: 'Sepia', group: B, description: 'Brown-toned black and white with soft blacks', def: { mono: [0.3, 0.62, 0.08], tone: { contrast: 0.175, toe: 2.6, shoulder: 3.9, black: 0.03, white: 0.985 }, shadows: [55, 2.6], midtones: [66, 3.4], highlights: [82, 2.6] } },
  { id: 'bw-fine-100', name: 'Fine-grain B&W 100', group: B, description: 'Long, silvery midtones and gentle blacks', def: { mono: [0.3, 0.55, 0.15], tone: { contrast: 0.166, toe: 2.3, shoulder: 3.7, black: 0.012, mid: 0.466 }, shadows: [255, 0.4] } },
  { id: 'bw-press-400', name: 'Press B&W 400', group: B, description: 'Classic newspaper contrast, bright and punchy', def: { mono: [0.36, 0.52, 0.12], tone: { contrast: 0.218, toe: 2.6, shoulder: 3.4, black: 0.012, mid: 0.47 } } },
  { id: 'bw-high-3200', name: 'High-contrast B&W 3200', group: B, description: 'Crushed shadows and bright highlights for night streets', def: { mono: [0.42, 0.5, 0.08], tone: { contrast: 0.275, toe: 4.2, shoulder: 3.6, black: 0.01, mid: 0.462 } } },
  { id: 'bw-selenium', name: 'Selenium print', group: B, description: 'Rich blacks with a cool plum tone', def: { mono: [0.3, 0.6, 0.1], tone: { contrast: 0.2, toe: 3.2, shoulder: 3.3, black: 0.012 }, shadows: [335, 1.5], midtones: [330, 0.6], highlights: [80, 0.6] } },

  { id: 'warm-portrait-400', name: 'Warm portrait 400', group: S, description: 'Creamy highlights and glowing skin, soft greens',
    def: { tone: { contrast: 0.168, toe: 2.4, shoulder: 4, black: 0.016, mid: 0.482 }, sat: 0.93, satTone: [0.85, 1, 0.95], bands: { orange: { s: 0.02, h: 2, l: 0.015 }, red: { h: 4, s: -0.04 }, yellow: { h: -5, s: -0.04 }, green: { h: -6, s: -0.2, l: 0.01 }, aqua: { s: -0.1 }, blue: { h: -8, s: -0.14, l: 0.02 } }, midtones: [65, 0.5], highlights: [80, 1.2], shadows: [170, 0.4] } },
  { id: 'pastel-portrait-160', name: 'Pastel portrait 160', group: S, description: 'Bright, airy and low in contrast, with light skin',
    def: { tone: { contrast: 0.15, toe: 2.2, shoulder: 4.2, black: 0.026, mid: 0.515 }, sat: 0.84, rolloff: 0.35, bands: { orange: { l: 0.02, h: -2 }, red: { s: -0.08, l: 0.02 }, green: { h: 8, s: -0.12, l: 0.02 }, blue: { h: -8, l: 0.02 } }, shadows: [180, 0.8], highlights: [30, 0.5] } },
  { id: 'everyday-200', name: 'Everyday 200', group: S, description: 'Golden drugstore film. Warm, friendly, a bit saturated',
    def: { tone: { contrast: 0.186, toe: 2.6, shoulder: 3.8, black: 0.02 }, sat: 1.07, bands: { red: { h: 5, s: 0.05 }, yellow: { h: -7, s: 0.1, l: 0.01 }, green: { h: -9, s: -0.08 }, blue: { h: -8, s: -0.1 }, aqua: { s: -0.06 } }, midtones: [80, 1], highlights: [88, 1.7], shadows: [40, 0.5] } },
  { id: 'vivid-100', name: 'Vivid color 100', group: S, description: 'Saturated print film with bold reds and blue skies',
    def: { tone: { contrast: 0.2, toe: 3, shoulder: 3.8 }, sat: 1.2, rolloff: 0.28, bands: { red: { s: 0.1, h: 2 }, orange: { s: -0.02, h: -2 }, blue: { s: 0.06, h: -5 }, aqua: { s: 0.1 }, green: { h: 5 } }, shadows: [240, 0.5], highlights: [70, 0.4] } },
  { id: 'cool-chrome-64', name: 'Cool chrome 64', group: S, description: 'Archive slide film. Cool shadows, clear reds, deep contrast',
    def: { tone: { contrast: 0.212, toe: 3.3, shoulder: 3.4, mid: 0.448 }, sat: 0.98, satTone: [0.85, 1, 0.95], bands: { red: { s: 0.14, h: 2, l: -0.02 }, orange: { s: 0.04 }, yellow: { s: 0.04, h: -5 }, green: { s: -0.2, h: 8, l: -0.05 }, aqua: { h: 6 }, blue: { h: -4, l: -0.05 } }, shadows: [255, 1.6], midtones: [250, 0.5] } },
  { id: 'overcast-400', name: 'Overcast 400', group: S, description: 'Fresh, minty greens and pale skies for cloudy days',
    def: { tone: { contrast: 0.158, toe: 2.4, shoulder: 4.1, black: 0.02, mid: 0.495 }, sat: 0.9, bands: { green: { h: 16, s: -0.05, l: 0.02 }, yellow: { h: 6, s: -0.14 }, aqua: { h: -5 }, blue: { h: -14, l: 0.02 }, orange: { h: -4, s: -0.04 }, red: { h: -4, s: -0.05 } }, shadows: [165, 1.2], midtones: [170, 0.5], highlights: [350, 0.35] } },
  { id: 'tungsten-night-800', name: 'Tungsten night 800', group: S, description: 'Teal shadows and glowing lamps for city nights',
    def: { tone: { contrast: 0.172, toe: 2.4, shoulder: 2.7, black: 0.022, mid: 0.468 }, sat: 1.04, bands: { red: { h: 4, s: 0.08 }, orange: { h: -4, s: 0.02 }, yellow: { h: -10 }, green: { h: 18, s: -0.12 }, aqua: { s: 0.08 }, blue: { h: -16, s: 0.05 } }, shadows: [218, 2.6], midtones: [225, 1.5], highlights: [50, 0.8] } },
  { id: 'faded-print', name: 'Faded print', group: S, description: 'An old album print. Lifted blacks, magenta-brown cast',
    def: { tone: { contrast: 0.142, toe: 2.2, shoulder: 3.4, black: 0.105, white: 0.945, mid: 0.482 }, sat: 0.78, bands: { green: { s: -0.25, h: -10 }, blue: { s: -0.3, h: 10 }, red: { h: 5 } }, shadows: [20, 1.9], midtones: [50, 0.9], highlights: [85, 2.4] } },

  { id: 'teal-orange', name: 'Teal & orange', group: C, description: 'Cinema grade. Warm skin against teal shadows',
    def: { tone: { contrast: 0.196, toe: 2.9, shoulder: 3.9, black: 0.012 }, sat: 0.96, bands: { red: { h: 9, s: 0.02 }, orange: { s: 0.1, h: 1 }, yellow: { h: -16, s: -0.04 }, green: { h: 24, s: -0.3, l: -0.03 }, aqua: { h: 4, s: 0.08 }, blue: { h: -24, s: 0.02 }, purple: { h: -18, s: -0.25 }, magenta: { h: 14, s: -0.2 } }, shadows: [212, 2.8], highlights: [65, 1.9] } },
  { id: 'faded-matte', name: 'Faded matte', group: C, description: 'Lifted, matte blacks and softened color',
    def: { tone: { contrast: 0.158, toe: 2.4, shoulder: 3.8, black: 0.115, white: 0.96, mid: 0.468 }, sat: 0.82, bands: { green: { s: -0.12 }, blue: { h: -6 } }, shadows: [250, 0.9], highlights: [75, 0.6] } },
  { id: 'bleach', name: 'Bleach', group: C, description: 'Washed color, bright highlights and gritty contrast',
    def: { tone: { contrast: 0.228, toe: 2.6, shoulder: 3.4, black: 0.008, mid: 0.486 }, sat: 0.6, bands: { red: { s: 0.12 }, orange: { s: 0.08 }, green: { s: -0.2 }, blue: { s: -0.1 } }, highlights: [95, 0.7] } },
  { id: 'cross-process', name: 'Cross process', group: C, description: 'Slide film in the wrong chemistry. Green-yellow light, blue shadows',
    def: { tone: { contrast: 0.2, toe: 2.7, shoulder: 3.2 }, sat: 1.1, rolloff: 0.35, layers: { ev: [-0.05, 0.12, -0.12], contrast: [1.12, 1.06, 0.76] }, bands: { green: { h: -6 }, blue: { h: -8 } } } },
  { id: 'golden-hour', name: 'Golden hour', group: C, description: 'Low-sun warmth with soft, honeyed highlights',
    def: { tone: { contrast: 0.174, toe: 2.6, shoulder: 3.7, black: 0.012, mid: 0.47 }, sat: 1.04, bands: { red: { h: 6 }, yellow: { h: -10, s: 0.06 }, green: { h: -16, s: -0.1 }, aqua: { s: -0.15 }, blue: { s: -0.2 } }, shadows: [35, 0.9], midtones: [68, 1.9], highlights: [78, 2.3] } },
  { id: 'moonlight', name: 'Moonlight', group: C, description: 'Cool, quiet blue for dusk and night scenes',
    def: { tone: { contrast: 0.19, toe: 3, shoulder: 2.8, white: 0.97, mid: 0.425 }, sat: 0.74, bands: { orange: { s: 0.12 }, yellow: { s: -0.1 }, green: { h: 20, s: -0.2 }, blue: { s: 0.1 } }, shadows: [258, 2.6], midtones: [250, 2.2], highlights: [235, 1] } },
  { id: 'candy', name: 'Candy pastel', group: C, description: 'Light, playful pastels with pink highlights',
    def: { tone: { contrast: 0.142, toe: 2.2, shoulder: 4.5, black: 0.06, mid: 0.555 }, sat: 0.98, rolloff: 0.5, bands: { blue: { h: -14, l: 0.03 }, green: { h: 14, l: 0.03, s: -0.1 }, red: { h: -10, l: 0.03 }, yellow: { l: 0.01 } }, shadows: [300, 1.3], highlights: [355, 1.3] } },
]
