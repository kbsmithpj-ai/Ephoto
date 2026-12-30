# HTTP API
`web/src/api/client.ts` + `web/src/types/models.ts` are the authoritative shapes. JSON unless noted. Errors: `{"detail": "plain sentence"}`.

Binary container **EPH1**: `'EPH1' | u32le jsonLen | json utf-8 | zero pad to multiple of 8 | payload` (little-endian).

| Route | Notes |
|---|---|
| GET /api/config · PATCH /api/settings · POST /api/cache/clear | |
| GET /api/models · POST /api/models/{name}/download · DELETE /api/models/{name} | optional AI add-ons; download returns a Job |
| GET /api/photos · PATCH /api/photos `{ids,set}` · POST /api/photos/remove | PATCH returns updated Photos |
| POST /api/photos/{id}/copy · /locate · /reveal | virtual copy shares the original's pixels, has own edit/meta |
| GET /api/photos/{id}/info | PhotoInfo |
| GET /api/photos/{id}/thumb?size=256\|512\|1600&v= | JPEG, immutable cache. Client-rendered thumb if edited, else embedded JPEG, oriented |
| PUT /api/photos/{id}/thumb?aspect= | JPEG body; bumps thumbRev; returns Photo |
| GET/PUT /api/photos/{id}/edit · POST /api/edits/get · POST /api/edits/put | edit JSON is opaque to the server except `heals`. PUT null clears |
| …/snapshots | |
| GET /api/photos/{id}/pixels?level=small\|preview\|full | EPH1 `{width,height}` + RGB float16 |
| POST /api/photos/{id}/heal `{ops,level}` | EPH1 `{patches:[{opId,x,y,w,h}],sources:{opId:{dx,dy}\|null}}` + RGBA float16 per patch in order |
| POST /api/photos/{id}/blemishes · GET …/mask?kind=&x=&y= · GET …/analyze | mask: EPH1 `{width,height,kind,confidence}` + u8 |
| GET /api/fs · POST /api/import · POST /api/upload?name=&importId=&folder= | `folder`: a name for one folder, made if needed, inside `dest` (import, mode copy, in place of the dated folders) or Uploads (upload). import returns a Job; progress + new photos over SSE. The finished job carries `importId`, the one its photos have. A known path that now holds a different photo becomes a new photo; the old record stays as missing, with its edits |
| GET /api/drive · POST /api/drive `{path}` | the Google Drives that Google's desktop app keeps on this computer, `[{account,path}]`, found by name only; POST makes and returns the `Ephoto` folder in one |
| collections, presets, recipes, luts | CRUD |
| POST /api/export/image | EPH1 request `{photoId,settings,seq,width,height,bits}` + pixels. `settings.run`: one id per export, so its photos never replace each other |
| GET /api/jobs · POST /api/jobs/{id}/cancel · GET /api/events (SSE) · POST /api/prefetch · POST /api/reveal | |

Security: binds 127.0.0.1; rejects any request whose Host is not localhost/127.0.0.1 on our port, and any state-changing request with a foreign Origin.

## Python internal interfaces (between server streams)
```python
# raw.py (imaging)
LEVELS = {"small": 1024, "preview": 2560, "full": None}
def is_supported(path) -> bool; RAW_EXTS: set; IMAGE_EXTS: set
def read_meta(path) -> dict            # keys = Photo fields: width,height,takenAt,camera,lens,iso,shutter,aperture,focal,filmSimulation,isRaw,title,caption,copyright,keywords,rating
def embedded_jpeg(path, long_edge: int|None) -> bytes   # oriented, sRGB; falls back to a quick render
def photo_info(path) -> dict           # PhotoInfo without id; cached
def linear(path, level: str) -> np.ndarray  # HxWx3 float16, linear Rec.2020, oriented. READ-ONLY shared array; memory LRU + disk cache; thread-safe; concurrent calls for one file decode once
def prefetch(paths: list[str]) -> None
def cache_stats() -> dict; def clear_cache() -> None
# encode.py (imaging)
def export_image(pixels: np.ndarray, src_path: str, photo: dict, settings: dict, seq: int) -> dict  # {path,bytes,skipped}
# retouch/__init__.py (retouch); get_linear(level) -> array as above, so it has no import-time dependency on raw.py
def heal(key: str, get_linear, ops: list[dict], level: str) -> tuple[list[tuple[dict, np.ndarray]], dict]   # [(meta, RGBA f16)], sources
def find_blemishes(key, get_linear, scope, sensitivity, region=None) -> list[dict]  # x,y,r,score,kind,minSensitivity: search once at 100, then filter by minSensitivity
def ai_mask(key, get_linear, info: dict, kind, point=None) -> tuple[np.ndarray, float]   # u8 HxW, confidence
def analyze(key, get_linear, info: dict) -> dict        # AnalyzeResult
def capabilities() -> dict                              # {subject,face,inpaint: bool}
# jobs.py (server)
class JobManager: start(kind, title, total, fn(job)) -> Job; cancel(id); list()
class EventBus: publish(dict)
```
`key` = stable content key of the file (path + size + mtime hash) for caching.
`get_linear.ready(level)` (optional) = whether that level answers at once; `heal` works on the preview until the full decode, started by the question, is there.
