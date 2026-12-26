"""Lazy access to the imaging and retouching modules.

They pull in LibRaw, OpenCV and ONNX, so the window can open before they are loaded; tests swap in fakes.
"""
from __future__ import annotations

from functools import cached_property
from importlib import import_module
from typing import Any


class Backends:
    def __init__(self, **override: Any):
        vars(self).update(override)

    raw = cached_property(lambda self: import_module(".raw", __package__))
    encode = cached_property(lambda self: import_module(".encode", __package__))
    retouch = cached_property(lambda self: import_module(".retouch", __package__))
