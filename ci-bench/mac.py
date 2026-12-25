"""python mac.py <server dir> <raf>...: what a person waits for, best of 3, nothing cached. One JSON line."""
import json, os, sys, tempfile, time
home = os.environ["EPHOTO_HOME"] = tempfile.mkdtemp()
sys.path.insert(0, sys.argv[1])
import numpy as np
from ephoto import encode, raw
out = {}
def best(name, fn, n=3):
    ts = []
    for _ in range(n):
        raw.clear_cache()
        t = time.perf_counter(); fn(); ts.append(time.perf_counter() - t)
    out[name] = round(min(ts) * 1000)
for p in sys.argv[2:]:
    s = os.path.basename(p)[5:9]
    best(s + " open in Develop", lambda: (raw.photo_info(p), raw.linear(p, "preview")))
    def full():
        raw.linear(p, "preview")
        t = time.perf_counter(); raw.linear(p, "full"); return time.perf_counter() - t
    ts = []
    for _ in range(2):
        raw.clear_cache(); ts.append(full())
    out[s + " full detail"] = round(min(ts) * 1000)
    best(s + " grid thumbnail", lambda: raw.embedded_jpeg(p, 512))
    a = raw.linear(p, "preview")
pic = (np.clip(np.sqrt(np.maximum(np.nan_to_num(raw.linear(p, "full").astype(np.float32)), 0)), 0, 1))
from ephoto import fuji
photo = {"id": "x", "path": p, "fileName": os.path.basename(p), **raw.read_meta(p)}
for name, st, bits in (("JPEG", {"format": "jpeg", "quality": 92}, 8), ("TIFF 16", {"format": "tiff", "bits": 16}, 16)):
    px = (pic * (255 if bits == 8 else 65535) + .5).astype(np.uint8 if bits == 8 else np.uint16)
    st = {"dest": home + "/out", "naming": "{name}", "conflict": "rename", "colorSpace": "srgb", "metadata": "all", "bits": bits, **st}
    try:
        ts = []
        for i in range(3):
            t = time.perf_counter(); encode.export_image(px, p, photo, st, i); ts.append(time.perf_counter() - t)
        out["export file, " + name] = round(min(ts) * 1000)
    except Exception as e: out["export " + name] = repr(e)[:200]
print(json.dumps(out))
