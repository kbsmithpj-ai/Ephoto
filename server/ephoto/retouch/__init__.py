"""Retouching and picture understanding: heals, blemish finder, automatic masks, analysis."""
import cv2

from ._img import LRU
from .analyze import analyze
from .blemish import find_blemishes
from .heal import heal
from .masks import ai_mask
from .modelstore import download_model, installed, model_status, remove_model

__all__ = ["heal", "find_blemishes", "ai_mask", "analyze", "capabilities", "model_status", "download_model", "remove_model", "clear"]


def capabilities() -> dict:
    """Which optional helpers are available right now. inpaint = the optional large-area model is installed;
    content-aware fill itself always works."""
    try:
        import onnxruntime  # noqa: F401
        ort = True
    except ImportError:
        ort = False
    return {"subject": ort and (installed("u2netp") or installed("isnet")), "face": installed("yunet") and hasattr(cv2, "FaceDetectorYN"), "inpaint": ort and installed("lama")}


def clear() -> None:
    """Drop every cached result."""
    for c in LRU.every:
        c.clear()
