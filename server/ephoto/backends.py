"""Lazy access to the imaging and retouching modules.

They pull in LibRaw, OpenCV and ONNX, so the window can open before they are loaded; tests swap in fakes.
"""
from __future__ import annotations

import importlib
from types import ModuleType
from typing import Any


class Backends:
    def __init__(self, **override: Any):
        self._mods: dict[str, Any] = dict(override)
        self._exts: tuple[frozenset[str], frozenset[str]] | None = None

    def _get(self, name: str) -> ModuleType | Any:
        if name not in self._mods:
            self._mods[name] = importlib.import_module(f".{name}", __package__)
        return self._mods[name]

    @property
    def raw(self) -> Any:
        return self._get("raw")

    @property
    def encode(self) -> Any:
        return self._get("encode")

    @property
    def retouch(self) -> Any:
        return self._get("retouch")

    def exts(self) -> tuple[frozenset[str], frozenset[str]]:
        """(raw, other images): lower-case extensions without the dot."""
        if self._exts is None:
            def norm(x: Any) -> frozenset[str]:
                return frozenset(e.lower().lstrip(".") for e in x)
            r = norm(self.raw.RAW_EXTS)
            self._exts = (r, norm(self.raw.IMAGE_EXTS) - r)
        return self._exts
