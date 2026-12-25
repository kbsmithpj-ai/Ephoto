"""Stand-ins for the imaging and retouching modules: small JPEGs, some of them named .RAF."""
import io
import os
import time
import types

import numpy as np
from PIL import Image

from ephoto.backends import Backends


def jpeg(color=(90, 120, 60), size=(300, 200), seed=0) -> bytes:
    rng = np.random.default_rng(seed)
    a = np.clip(np.array(color) + rng.integers(-40, 40, (size[1], size[0], 3)), 0, 255).astype(np.uint8)
    b = io.BytesIO()
    Image.fromarray(a).save(b, "JPEG", quality=95)
    return b.getvalue()


def make_photo(path, seed=0, taken="2024-05-06T07:08:09", **kw) -> str:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(jpeg(seed=seed, **kw) + b"|" + taken.encode())
    return str(path)


class FakeRaw(types.SimpleNamespace):
    RAW_EXTS = {"raf"}
    IMAGE_EXTS = {"jpg", "jpeg", "png", "tif"}

    def __init__(self):
        super().__init__(prefetched=[], cleared=0, decodes=0, delay=0.0)

    def is_supported(self, path):
        return os.path.splitext(path)[1].lower().lstrip(".") in self.RAW_EXTS | self.IMAGE_EXTS

    def read_meta(self, path):
        with open(path, "rb") as f:
            data = f.read()
        im = Image.open(io.BytesIO(data))
        return {"width": im.width, "height": im.height, "takenAt": data.rsplit(b"|", 1)[1].decode(), "camera": "X-T3", "lens": "XF35",
                "iso": 160, "shutter": "1/250", "aperture": 2.0, "focal": 35.0, "filmSimulation": "classic-chrome",
                "isRaw": path.lower().endswith(".raf"), "title": "", "caption": "", "copyright": "", "keywords": ["camera"], "rating": 0}

    def embedded_jpeg(self, path, long_edge):
        im = Image.open(path).convert("RGB")
        if long_edge:
            im.thumbnail((long_edge, long_edge))
        b = io.BytesIO()
        im.save(b, "JPEG")
        return b.getvalue()

    def photo_info(self, path):
        m = self.read_meta(path)
        return {"width": m["width"], "height": m["height"], "baselineEv": 0.5, "exif": {}}

    def linear(self, path, level):
        self.decodes += 1
        time.sleep(self.delay)
        a = np.asarray(Image.open(path).convert("RGB"), np.float32) / 255
        return a.astype(np.float16)

    def ready(self, path, level):
        return True

    def set_limits(self, memory_bytes=None, disk_bytes=None):
        self.limits = memory_bytes, disk_bytes

    def prefetch(self, paths):
        self.prefetched += paths

    def cache_stats(self):
        return {"cacheBytes": 123, "cacheLimitBytes": 456}

    def clear_cache(self):
        self.cleared += 1


class FakeRetouch(types.SimpleNamespace):
    def capabilities(self):
        return {"subject": True, "face": False, "inpaint": False}

    def clear(self):
        pass

    def heal(self, key, get_linear, ops, level):
        a = get_linear(level)
        out = [({"opId": o["id"], "x": 1, "y": 2, "w": 4, "h": 3}, np.full((3, 4, 4), i + a.shape[0], np.float16)) for i, o in enumerate(ops)]
        return out, {o["id"]: None for o in ops}

    def find_blemishes(self, key, get_linear, scope, sensitivity, region=None):
        return [{"x": 0.5, "y": 0.5, "r": 0.01, "score": np.float32(0.9), "kind": "skin"}] if scope != "dust" else []

    def ai_mask(self, key, get_linear, info, kind, point=None):
        if kind == "sky":
            raise RuntimeError("model exploded")
        return np.arange(12, dtype=np.uint8).reshape(3, 4), np.float32(0.8)

    def analyze(self, key, get_linear, info):
        return {"tone": {"exposure": 0.3}, "wb": {"temp": 5200, "tint": 2}, "straighten": {"angle": 0, "confidence": 0}, "medianEv": -2.0}


class FakeEncode(types.SimpleNamespace):
    def export_image(self, pixels, src_path, photo, settings, seq):
        self.last = (pixels.copy(), src_path, settings, seq)
        if settings.get("dest") == "/denied":
            raise PermissionError(13, "Permission denied")
        return {"path": "/out/a.jpg", "bytes": pixels.nbytes, "skipped": False}


def fakes() -> Backends:
    return Backends(raw=FakeRaw(), retouch=FakeRetouch(), encode=FakeEncode())
