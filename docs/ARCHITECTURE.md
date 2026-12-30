# Architecture

```
browser window (React + WebGL2)                      python -m ephoto (FastAPI, 127.0.0.1 only)
  library/  develop/  ui/                              catalog.py   SQLite catalog, edits, collections, presets, recipes
  state/ (zustand)                                     app.py/api   HTTP + SSE, static files
  engine/   main-thread Engine for the editor   <--->  raw.py       LibRaw decode -> linear Rec.2020 half floats
  services/renderPool  worker Engine: thumbs, export   fuji.py      RAF metadata, lens corrections, film simulation
  looks/ presets/ recipes/                             retouch/     heal, content-aware fill, blemish finder, masks, analysis
                                                       encode.py    JPEG/TIFF/PNG + ICC + EXIF, naming, watermark
```

Data directory: `~/Ephoto` override `EPHOTO_HOME` → `catalog.db`, `cache/`, `models/`, `luts/`, `backups/`, `Uploads/`.

On a Mac, `mac/Ephoto.swift` is the window: it starts `start.sh` from inside the app with `--stop-with-stdin`, so the server ends when the app does,
and shows the page in a WKWebView. It asks the page to save (`window.ephotoSave`) before it quits. `mac/build.sh` makes the app, `mac/install.sh` installs it,
`mac/test.sh` checks both on GitHub's Macs. A tag like `v1.1.0` publishes a release, which is what the install line downloads.

The View menu sets the size of everything (`pageZoom`); WebKit leaves that out of `devicePixelRatio`, so the app passes the real figure and `web/src/ui/pixels.ts` is the only
place to read it. Bigger text means fewer CSS pixels: below 960 the side panels take turns (`web/src/shell/panels.ts`), so check new UI at 500 × 300 too.

## Performance budget
| Action | Target |
|---|---|
| Open photo to editable preview (26 MP X-T3, cached / uncached) | < 150 ms / < 600 ms |
| Slider tick to pixels, 2560 px canvas, integrated GPU | < 16 ms |
| 100 % view sharp after zoom (full decode in background) | < 5 s first time, instant after |
| Grid scroll at 10k photos | 60 fps, virtualised |
| Spot heal click to result | < 200 ms |
| Batch sync 100 photos (settings only) | < 1 s; thumbs fill in behind |

How: embedded JPEG for the first paint and unedited thumbs → half-size X-Trans decode ("preview" 2560) → Markesteijn full
decode in the background, cached. LibRaw uses one core on a Mac, so `xtrans.py` gives each core its own LibRaw and a piece of the photo. The render graph is dirty-tracked: only passes downstream of a changed parameter re-run.

## Colour
- Work space: linear Rec.2020 D65. Sensor clip = 1.0, half-float, may exceed 1 after highlight reconstruction.
- Server decodes with as-shot WB. WB changes happen in the engine in camera space with one 3x3:
  `camToWork · diag(newMul / asShotMul) · camToWork⁻¹`; newMul from temp/tint through `xyzToCam` (Planckian/daylight locus + tint as Duv).
  Non-RAW files: Bradford adaptation in work space. As-shot temp/tint must round-trip to identity.
- `baselineEv` (from comparing the embedded camera JPEG with the linear data) makes exposure 0 match the camera's brightness, including DR200/DR400 files.
- Display: canvas `colorSpace` 'display-p3' when supported, else sRGB. Gamut mapping: soft desaturation toward luminance, not per-channel clipping.

## Pipeline order (engine)
0. source texture + heal patches (source space)
1. geometry resample to output pixels: crop/straighten ∘ flips ∘ quarter turns ∘ perspective ∘ lens distortion (per-channel for CA); vignetting gain
2. noise reduction (luma/chroma), defringe
3. sharpening and texture detail, computed before tone and cached so slider ticks only re-run the main and final passes
4. baselineEv, WB matrix, calibration, dehaze, exposure
5. local tone from a whole-image low-res edge-aware guide (zoom, preview and export match): highlights, shadows, whites, blacks, clarity
6. contrast (about 0.18 grey, log domain), vibrance/saturation, colour mixer (8 hue bands) or B&W mix
7. halation/bloom, crop vignette
8. look 3D LUT (log input → display-referred; contains the filmic shoulder), amount blends against 'standard'
9. tone curves (parametric, point, RGB), colour grading wheels, fade, grain
10. gamut map → display transfer + dither

`web/src/engine/shaders.ts` is the final word on order.
Quarter turns apply before flips: with exactly one flip on, "rotate clockwise" decreases `turns`.
`pick().linear` is as-shot, before baselineEv; colour-range masks compare against it.

Masks: every mask's weight is evaluated in source space (brush raster texture, analytic gradients, luminance/colour range, AI alpha).
Weighted local adjustments are summed over all masks into a few RGBA16F "delta" targets; the main shader adds deltas to globals.
Cost is therefore nearly independent of mask count.

Spatial radii are in full-res pixels × current scale, so fit view, 100 % and export agree.

## One edit on many photos
"Apply edit to others" (`web/src/batch/ApplyDialog.tsx`) runs a one-step recipe, so it shares progress, undo and preview with recipes. Its `settings` step carries `fit`: how the
source was shot. `applyStep` uses it to even out exposure (`medianEv`), shift a custom white balance in mireds from each photo's as-shot, and name the film simulation where it differs. Copy and paste never fit.

## Retouching
Heals are applied to linear source pixels server-side at full resolution and returned as half-float patches at the requested level
(the client composites them in pass 0). Ops apply in list order; each sees the previous results. Server caches per op-chain hash.

## Ownership (workstreams)
| Stream | Files |
|---|---|
| imaging | `server/ephoto/{raw,xtrans,fuji,cache,encode,color}.py`, `server/tests/test_{raw,xtrans,fuji,encode}*.py` |
| server | `server/ephoto/{__init__,__main__,app,catalog,importer,jobs,fsbrowse,security}.py`, `server/ephoto/routes/`, `start.*`, `mac/`, `requirements.txt`, `pyproject.toml`, their tests |
| retouch | `server/ephoto/retouch/`, `server/ephoto/models/`, its tests |
| engine | `web/src/engine/`, `web/src/services/` |
| looks | `web/src/looks/`, `web/src/presets/`, `web/src/recipes/` |
| library | `web/src/App.tsx`, `web/src/library/`, `web/src/shell/`, `web/src/batch/` |
| develop | `web/src/develop/` |
| shared (coordinator) | `web/src/{types,api,state,ui,styles}`, `docs/` |

Everyone works in the same checkout. Edit only your own files. If a shared file needs a change, make the smallest additive edit and say so in your report.
Do not run git commands that change state (no add/commit/checkout/stash); the coordinator commits.
