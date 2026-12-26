"""Colour math shared by the imaging code. docs/COLOR.md describes the same formulas for the TypeScript engine.

Work space: linear Rec.2020, D65. Everything here is small float64 numpy; no pixel loops.
"""
from __future__ import annotations

import math

import numpy as np

D65 = (0.3127 / 0.3290, 1.0, 0.3583 / 0.3290)  # XYZ, Y = 1
D50 = (0.9642, 1.0, 0.8249)

WORK_TO_XYZ = np.array([
    [0.6369580483012914, 0.14461690358620832, 0.1688809751641721],
    [0.2627002120112671, 0.6779980715188708, 0.05930171646986196],
    [0.0, 0.028072693049087428, 1.060985057710791],
])
XYZ_TO_WORK = np.linalg.inv(WORK_TO_XYZ)

SRGB_TO_XYZ = np.array([
    [0.41239079926595934, 0.357584339383878, 0.1804807884018343],
    [0.21263900587151027, 0.715168678767756, 0.07219231536073371],
    [0.01933081871559182, 0.11919477979462598, 0.9505321522496607],
])
P3_TO_XYZ = np.array([
    [0.4865709486482162, 0.26566769316909306, 0.1982172852343625],
    [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
    [0.0, 0.04511338185890264, 1.043944368900976],
])
ADOBE_TO_XYZ = np.array([
    [0.5766690429101305, 0.1855582379065463, 0.1882286462349947],
    [0.29734497525053605, 0.6273635662554661, 0.07529145849399788],
    [0.02703136138641234, 0.07068885253582723, 0.9913375368376388],
])
WORK_LUMA = WORK_TO_XYZ[1].astype(np.float32)

BRADFORD = np.array([
    [0.8951, 0.2664, -0.1614],
    [-0.7502, 1.7135, 0.0367],
    [0.0389, -0.0685, 1.0296],
])

# ---------------------------------------------------------------- white balance
TEMP_MIN, TEMP_MAX = 2000.0, 50000.0
TINT_SCALE = 3000.0
TINT_MAX = 150.0

# Krystek (1985) rational fit of the Planckian locus in CIE 1960 u,v
_UN = (0.860117757, 1.54118254e-4, 1.28641212e-7)
_UD = (1.0, 8.42420235e-4, 7.08145163e-7)
_VN = (0.317398726, 4.22806245e-5, 4.20481691e-8)
_VD = (1.0, -2.89741816e-5, 1.61456053e-7)


def _ratio(n, d, t):
    a = n[0] + t * (n[1] + t * n[2])
    b = d[0] + t * (d[1] + t * d[2])
    da = n[1] + 2 * t * n[2]
    db = d[1] + 2 * t * d[2]
    return a / b, (da * b - a * db) / (b * b)


def locus(t: float) -> tuple[float, float, float, float]:
    """(u, v, du/dT, dv/dT) of the Planckian locus."""
    u, du = _ratio(_UN, _UD, t)
    v, dv = _ratio(_VN, _VD, t)
    return u, v, du, dv


def xyz_to_temp_tint(xyz) -> tuple[float, float]:
    x, y, z = (float(a) for a in xyz)
    s = x + 15.0 * y + 3.0 * z
    u, v = 4.0 * x / s, 6.0 * y / s

    def g(m):  # derivative of half squared distance, as a function of mired
        lu, lv, du, dv = locus(1e6 / m)
        return (u - lu) * du + (v - lv) * dv

    lo, hi = 1e6 / TEMP_MAX, 1e6 / TEMP_MIN
    ms = np.linspace(lo, hi, 49)
    lu, lv, _, _ = locus(1e6 / ms)
    nearest = int(np.argmin((u - lu) ** 2 + (v - lv) ** 2))
    a, b = float(ms[max(nearest - 1, 0)]), float(ms[min(nearest + 1, 48)])
    for _ in range(50):  # g < 0: the nearest temperature is lower than T(m), i.e. a larger mired
        m = 0.5 * (a + b)
        if g(m) < 0:
            a = m
        else:
            b = m
    t = 1e6 / m
    lu, lv, du, dv = locus(t)
    ln = math.hypot(du, dv)
    duv = ((u - lu) * dv - (v - lv) * du) / ln
    tint = min(max(duv * TINT_SCALE, -TINT_MAX), TINT_MAX)
    return t, tint


def mul_to_temp_tint(mul, xyz_to_cam) -> tuple[float, float]:
    mul = np.asarray(mul, float)
    cam = mul[1] / mul
    return xyz_to_temp_tint(np.linalg.solve(np.asarray(xyz_to_cam, float).reshape(3, 3), cam))


def cam_to_work(xyz_to_cam) -> np.ndarray:
    """White-balanced camera RGB -> linear Rec.2020; (1,1,1) maps to (1,1,1)."""
    m = np.asarray(xyz_to_cam, float).reshape(3, 3) @ WORK_TO_XYZ
    m = m / m.sum(axis=1, keepdims=True)
    return np.linalg.inv(m)


def bradford(src_xyz, dst_xyz) -> np.ndarray:
    s, d = BRADFORD @ np.asarray(src_xyz, float), BRADFORD @ np.asarray(dst_xyz, float)
    return np.linalg.inv(BRADFORD) @ np.diag(d / s) @ BRADFORD


def d65_temp_tint() -> tuple[float, float]:
    return xyz_to_temp_tint(D65)


# ---------------------------------------------------------------- transfer curves
def srgb_decode(v):
    v = np.asarray(v, np.float32)
    return np.where(v <= 0.04045, v / 12.92, ((np.maximum(v, 0) + 0.055) / 1.055) ** 2.4)


def srgb_encode(v):
    v = np.asarray(v, np.float32)
    return np.where(v <= 0.0031308, v * 12.92, 1.055 * np.maximum(v, 0.0031308) ** (1 / 2.4) - 0.055)
