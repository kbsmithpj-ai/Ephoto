"""Auto white balance: follows the light, not the color of leaves."""
import numpy as np

from ephoto.raw import _auto_neutral


def _scene(cast):
    g = np.random.default_rng(1).uniform(0.05, 0.6, (120, 160, 1)).astype(np.float32)
    return g * np.array(cast, np.float32)


def test_warm_light_is_neutralized():
    n = _auto_neutral(_scene((1.3, 1.0, 0.75)))
    assert n[0] > 1.15 and n[2] < 0.87


def test_green_scene_keeps_its_green():
    n = _auto_neutral(_scene((0.75, 1.0, 0.75)))
    assert 0.9 < n[0] < 1 and 0.9 < n[2] < 1 and abs(n[0] - n[2]) < 0.01
