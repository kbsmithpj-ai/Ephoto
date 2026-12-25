# Colour maths

Reference implementation: `server/ephoto/color.py` (temperature to multipliers, which only the engine needs at run time: `server/tests/_imaging.py`). The engine must implement the same formulas with the same constants.
All matrices are row-major and act on column vectors. All values are linear unless stated.

## Spaces
Work space = linear Rec.2020, D65 white `xy = (0.3127, 0.3290)`.

```
WORK_TO_XYZ = [0.6369580483012914, 0.14461690358620832, 0.1688809751641721,
               0.2627002120112671, 0.6779980715188708,  0.05930171646986196,
               0.0,                0.028072693049087428, 1.060985057710791]
```
`/pixels` are in work space with the as-shot white balance applied. A clipped sensor green = 1.0. Values above 1 are real
(red and blue clip later once white balanced) or reconstructed highlights. Small negative values are possible (out-of-gamut colours).
Not included in the pixels: `baselineEv`, lens corrections, noise reduction, sharpening.

## Temp / tint to illuminant XYZ
Temperature is a point on the Planckian locus (Krystek 1985, CIE 1960 u,v). Tint is the distance from it, `Duv = tint / 3000`.
Positive tint = greener light = the picture gets more magenta. Higher temp = bluer light = the picture gets warmer (same as Lightroom).

```
T = clamp(temp, 2000, 50000)
u0 = (0.860117757 + 1.54118254e-4 T + 1.28641212e-7 T²) / (1 + 8.42420235e-4 T + 7.08145163e-7 T²)
v0 = (0.317398726 + 4.22806245e-5 T + 4.20481691e-8 T²) / (1 − 2.89741816e-5 T + 1.61456053e-7 T²)
du, dv = analytic derivatives du0/dT, dv0/dT (quotient rule)      L = hypot(du, dv)
u = u0 + (tint/3000) · dv / L
v = v0 − (tint/3000) · du / L
X = 1.5 u / v      Y = 1      Z = (2 − 0.5 u − 5 v) / v
```

## Illuminant to camera multipliers: `temp_tint_to_mul`
`xyzToCam` (PhotoInfo) is the D65 colour matrix, XYZ → camera RGB.
```
cam = xyzToCam · (X, Y, Z)
cam.i = max(cam.i, 0.02 · cam.g)
mul = cam.g / cam            // green = 1
```

## Changing the white balance of a RAW
Pixels already carry the as-shot multipliers, so apply one matrix in work space:
```
gain  = mul(temp, tint) / mul(asShot.temp, asShot.tint)
wbMat = camToWork · diag(gain) · camToWork⁻¹
```
Use `mul(asShot…)`, not `asShotMul`, in the denominator. The two agree to about 1e-6 for normal light, but dividing by the same
function guarantees an exact identity at the as-shot setting, even when the camera's own balance lies outside the
temp/tint range and had to be clamped. In `asShot` mode skip the maths and use the identity.

`camToWork` maps white-balanced camera RGB to work space:
```
M = xyzToCam · WORK_TO_XYZ;   divide each row by its sum;   camToWork = M⁻¹       // (1,1,1) → (1,1,1)
```
It does not change with white balance.

## Non-RAW files (camToWork, xyzToCam, asShotMul = null)
`asShot` is D65 written as temp/tint: 6507 K, +9.8 (the exact values come from the server).
```
S = xyz(temp, tint)    D = xyz(asShot.temp, asShot.tint)
B = Bradford = [0.8951, 0.2664, −0.1614,  −0.7502, 1.7135, 0.0367,  0.0389, −0.0685, 1.0296]
A = B⁻¹ · diag(B·D / B·S) · B
wbMat = XYZ_TO_WORK · A · WORK_TO_XYZ
```
Pixels are decoded with their own transfer curve and ICC profile into work space, so display white = 1.0 and `baselineEv` = 0.

## Illuminant XYZ to temp / tint (inverse)
```
s = X + 15Y + 3Z;  u = 4X/s;  v = 6Y/s
find T in [2000, 50000] nearest to (u, v) on the locus:
   scan 49 points equally spaced in mired (1e6/T), take the closest, then bisect in mired between its neighbours on
   g = (u − u0(T))·du(T) + (v − v0(T))·dv(T)          // zero at the foot of the perpendicular; g < 0 → move to a larger mired
tint = clamp(3000 · ((u − u0)·dv − (v − v0)·du) / L, ±150)
```
From multipliers: `XYZ = xyzToCam⁻¹ · (mul.g / mul)`.
White-balance picker on a RAW: `n = camToWork⁻¹ · (work pixel at the as-shot balance)`, `newMul = mul(asShot) / n` normalised to green = 1, then the inverse.
Picker on a non-RAW: with the source pixel p, `XYZ = A₀⁻¹ …` reduces to: `B·S = (B·D) ∘ (B·WORK_TO_XYZ·p)/(B·XYZ_D65)`, then the inverse on S.

## Test vectors
`xyzToCam = [1.3426,−0.6334,−0.1177, −0.4244,1.2136,0.2371, −0.0580,0.1303,0.5980]` (X-T3)

| temp | tint | mul r | mul b |
|---|---|---|---|
| 2000 | 0 | 0.667061 | 4.936831 |
| 2850 | 0 | 1.038740 | 2.993195 |
| 4000 | -20 | 1.383693 | 1.858008 |
| 5500 | 10 | 1.889182 | 1.639104 |
| 6507 | 9.8 | 2.076675 | 1.470818 |
| 10000 | 40 | 2.885074 | 1.281036 |
| 50000 | 0 | 2.647879 | 0.948513 |

## Baseline exposure
`baselineEv` is the EV gain that makes the linear data as bright as the camera JPEG at middle grey: the weighted median of
`log2(Y_jpeg / Y_raw)` over pixels the camera drew near 0.18 (linear), after lens correction and blurring. Apply it before
the tone curve; a look that maps 0.18 to about 0.18 then matches the camera. DR200/DR400 files simply have a larger value.

## Lens profile
All arrays are indexed by `r` = radius in the **corrected** picture / half diagonal, linear interpolation between knots,
centre = middle of the full (oriented, uncropped) photo.
```
srcGreen = dst · distortion(r)          // already scaled so the picture fills the frame, as the camera does
srcRed   = srcGreen · caRed(r)    srcBlue = srcGreen · caBlue(r)
rgb     *= vignetting(r)                // same r, linear light
```

## Noise
`noise` is the standard deviation of green at linear 0.18 in full-size pixels (before `baselineEv`). Photon noise scales:
`sigma(x) ≈ noise · sqrt(x / 0.18)`.
