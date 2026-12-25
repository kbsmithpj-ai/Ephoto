"""Neural nets: two small ones ship with the app, better ones are downloaded only when asked for."""
from __future__ import annotations

import hashlib
import os
import ssl
import threading
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent / "models"
_REMBG = "https://github.com/danielgatis/rembg/releases/download/v0.0.0/"
_ZOO = "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/"

MODELS: dict[str, dict] = {
    "u2netp": {"file": "u2netp.onnx", "bundled": True, "purpose": "subject", "title": "Subject (standard)", "licence": "Apache-2.0", "bytes": 4574861,
               "sha256": "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8", "url": _REMBG + "u2netp.onnx"},
    "yunet": {"file": "face_detection_yunet_2023mar.onnx", "bundled": True, "purpose": "face", "title": "Face finder", "licence": "MIT", "bytes": 232589,
              "sha256": "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4", "url": _ZOO + "face_detection_yunet/face_detection_yunet_2023mar.onnx"},
    "isnet": {"file": "isnet-general-use.onnx", "bundled": False, "purpose": "subject", "title": "Subject (high quality)", "licence": "Apache-2.0", "bytes": 178648008,
              "sha256": "60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a", "url": _REMBG + "isnet-general-use.onnx"},
    "efficientsam": {"file": "efficientsam_ti_2025april.onnx", "bundled": False, "purpose": "object", "title": "Click to select objects", "licence": "Apache-2.0", "bytes": 48312857,
                     "sha256": "4eb496e0a7259d435b49b66faf1754aa45a5c382a34558ddda9a8c6fe5915d77",
                     "url": _ZOO + "image_segmentation_efficientsam/image_segmentation_efficientsam_ti_2025april.onnx"},
    "lama": {"file": "inpainting_lama_2025jan.onnx", "bundled": False, "purpose": "inpaint", "title": "Large object removal", "licence": "Apache-2.0", "bytes": 92591623,
             "sha256": "7df918ac3921d3daf0aae1d219776cf0dc4e4935f035af81841b40adcf74fdf2", "url": _ZOO + "inpainting_lama/inpainting_lama_2025jan.onnx"},
}

_lock = threading.Lock()
_sessions: dict[str, object] = {}
_busy: set[str] = set()


def home() -> Path:
    return Path(os.environ.get("EPHOTO_HOME") or Path.home() / "Ephoto").expanduser() / "models"


def path_of(name: str) -> Path | None:
    m = MODELS[name]
    p = (HERE if m["bundled"] else home()) / m["file"]
    try:
        return p if p.stat().st_size == m["bytes"] else None
    except OSError:
        return None


def installed(name: str) -> bool:
    return path_of(name) is not None


def model_status() -> list[dict]:
    """One entry per model: {name,title,purpose,licence,bytes,bundled,installed,downloading}."""
    return [{"name": n, **{k: m[k] for k in ("title", "purpose", "licence", "bytes", "bundled")}, "installed": installed(n), "downloading": n in _busy}
            for n, m in MODELS.items()]


def _tls() -> ssl.SSLContext:
    """python.org builds on a Mac come without root certificates, so bring our own when we can."""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except (ImportError, OSError):
        return ssl.create_default_context()


def download_model(name: str, progress=None) -> str:
    """Fetch an optional model into EPHOTO_HOME/models; returns its path.

    progress(done_bytes, total_bytes) is called as it goes; returning False cancels. The file is
    only put in place after its sha256 matches the pinned one."""
    m = MODELS.get(name)
    if m is None:
        raise ValueError(f"There is no model called {name}.")
    have = path_of(name)
    if have:
        return str(have)
    with _lock:
        if name in _busy:
            raise RuntimeError(f"{m['title']} is already downloading.")
        _busy.add(name)
    dest = home() / m["file"]
    tmp = dest.with_name(dest.name + ".part")
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        h, done = hashlib.sha256(), 0
        req = urllib.request.Request(m["url"], headers={"User-Agent": "Ephoto"})
        with urllib.request.urlopen(req, timeout=30, context=_tls()) as r, open(tmp, "wb") as f:
            while chunk := r.read(1 << 18):
                f.write(chunk)
                h.update(chunk)
                done += len(chunk)
                if done > m["bytes"]:
                    break
                if progress and progress(done, m["bytes"]) is False:
                    raise RuntimeError("The download was cancelled.")
        if done != m["bytes"] or h.hexdigest() != m["sha256"]:
            raise RuntimeError("The download did not match the expected file, so it was discarded. Try again.")
        os.replace(tmp, dest)
        return str(dest)
    finally:
        tmp.unlink(missing_ok=True)
        with _lock:
            _busy.discard(name)


def remove_model(name: str) -> bool:
    m = MODELS[name]
    with _lock:
        _sessions.pop(name, None)
    p = path_of(name)
    if m["bundled"] or not p:
        return False
    p.unlink()
    return True


def session(name: str):
    """Shared onnxruntime session, or None when the model or the runtime is missing."""
    with _lock:
        s = _sessions.get(name)
        if s is not None:
            return s
        p = path_of(name)
        if p is None:
            return None
        try:
            import onnxruntime as ort
        except ImportError:
            return None
        o = ort.SessionOptions()
        o.log_severity_level = 4
        o.intra_op_num_threads = max(1, min(4, os.cpu_count() or 1))
        s = ort.InferenceSession(str(p), o, providers=["CPUExecutionProvider"])
        _sessions[name] = s
        return s
