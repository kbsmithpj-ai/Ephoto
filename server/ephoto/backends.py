"""Lazy access to the imaging and retouching modules.

They pull in LibRaw, OpenCV and ONNX, so the window can open before they are loaded; tests swap in fakes.
"""
from __future__ import annotations

from functools import cached_property
from typing import Any


class Backends:
    def __init__(self, **override: Any):
        vars(self).update(override)

    @cached_property
    def raw(self) -> Any:
        from . import raw
        return raw

    @cached_property
    def encode(self) -> Any:
        from . import encode
        return encode

    @cached_property
    def retouch(self) -> Any:
        from . import retouch
        return retouch
