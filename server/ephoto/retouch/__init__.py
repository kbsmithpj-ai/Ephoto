"""Retouching and picture understanding: heals, blemish finder, automatic masks, analysis."""
from .analyze import analyze
from .blemish import find_blemishes
from .heal import heal
from .masks import ai_mask
from .modelstore import download_model, model_status, remove_model

__all__ = ["heal", "find_blemishes", "ai_mask", "analyze", "capabilities", "model_status", "download_model", "remove_model", "clear"]


def capabilities() -> dict:
    """Which optional helpers are available right now. inpaint = the optional large-area model is installed;
    content-aware fill itself always works."""
    from . import modelstore as m
    try:
        import onnxruntime  # noqa: F401
        ort = True
    except ImportError:
        ort = False
    import cv2
    return {"subject": ort and (m.installed("u2netp") or m.installed("isnet")), "face": m.installed("yunet") and hasattr(cv2, "FaceDetectorYN"), "inpaint": ort and m.installed("lama")}


def clear() -> None:
    """Drop every cached result."""
    import sys
    for n in ("analyze", "blemish", "heal", "masks"):
        sys.modules[f"{__name__}.{n}"].clear()
