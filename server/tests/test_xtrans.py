"""X-Trans decoding in pieces must give what LibRaw gives in one go."""
import io
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pytest
import rawpy

from _imaging import XYZ_TO_CAM, sample
from ephoto import fuji, raw, xtrans
from ephoto.jobs import UserError

PATTERN = np.array([[1, 1, 0, 1, 1, 2], [1, 1, 2, 1, 1, 0], [2, 0, 1, 0, 2, 1], [1, 1, 2, 1, 1, 0], [1, 1, 0, 1, 1, 2], [0, 2, 1, 2, 0, 1]], np.uint8)
WB, BLACK = np.array([1.9, 1.0, 1.6]), np.full(3, 1000.0)
MATRIX = np.reshape(XYZ_TO_CAM, (3, 3))


@pytest.fixture(scope="module")
def pool():
    with ThreadPoolExecutor(4) as p:
        yield p


def _scene(h: int, w: int) -> np.ndarray:
    y, x = np.mgrid[0:h, 0:w] / 40.0
    rgb = np.stack([0.3 + 0.2 * np.sin(x), 0.35 + 0.2 * np.sin(x * 0.7 + y), 0.3 + 0.2 * np.cos(y * 1.3)], -1)
    c = np.tile(PATTERN, (h // 6 + 1, w // 6 + 1))[:h, :w]
    v = np.take_along_axis(rgb, c[..., None].astype(int), 2)[..., 0] * 14000 / WB[c] + 1000
    return np.rint(v + np.random.default_rng(1).normal(0, 20, (h, w))).astype(np.uint16)


def test_columns_unpack_like_the_whole_file(pool):
    p = sample("X-T3_compressed.RAF")
    out, first = xtrans.unpack(p, fuji.load_meta(p).fuji[0xF007], pool)
    with rawpy.imread(p) as whole, first:
        assert np.array_equal(out, whole.raw_image)
        assert list(first.camera_whitebalance) == list(whole.camera_whitebalance) and first.white_level == whole.white_level
        assert np.array_equal(first.raw_pattern, whole.raw_pattern) and first.black_level_per_channel == whole.black_level_per_channel


def test_other_files_are_left_to_libraw(pool):
    p = sample("X-T3_uncompressed.RAF")
    assert xtrans.unpack(p, fuji.load_meta(p).fuji[0xF007], pool) is None


@pytest.mark.parametrize("part", [0.5, 0.999])
def test_a_file_cut_short_gives_a_plain_message(tmp_path, part):
    data = open(sample("X-T3_compressed.RAF"), "rb").read()
    (tmp_path / "cut.raf").write_bytes(data[:int(len(data) * part)])
    for level in ("preview", "full"):
        with pytest.raises(UserError, match="incomplete"):
            raw.linear(str(tmp_path / "cut.raf"), level)


@pytest.mark.parametrize("h,w", [(1100, 1303), (960, 1200), (520, 1206)])
def test_pieces_join_without_seams(pool, h, w):
    vis = _scene(h, w)
    got = xtrans.demosaic(vis, PATTERN, BLACK, 16000, WB, MATRIX, pool)
    assert np.array_equal(got, xtrans.demosaic(vis, PATTERN, BLACK, 16000, WB, MATRIX, pool))
    with rawpy.RawPy() as r:
        r.open_buffer(io.BytesIO(xtrans._dng(vis, PATTERN, 1000, 16000, MATRIX)))
        whole = r.postprocess(demosaic_algorithm=rawpy.DemosaicAlgorithm.PPG, **xtrans.linear_params(WB))
    off = (got != whole).any(2)
    assert off.mean() < 0.03 and abs(got.astype(int) - whole).mean() < 6  # LibRaw's own tiles meet elsewhere
    rows = np.abs(got.astype(int) - whole).mean((1, 2))
    assert rows.max() < 400


def test_colours_with_their_own_black_levels(pool):
    black = np.array([900.0, 1000.0, 1100.0])
    c = np.tile(PATTERN, (100, 210))
    vis = np.rint(5000 / WB[c] + black[c]).astype(np.uint16)
    a = xtrans.demosaic(vis, PATTERN, black, 16000, WB, MATRIX, pool)[20:-20, 20:-20].astype(float)
    assert np.ptp(a.mean((0, 1))) / a.mean() < 1e-3 and a.std() / a.mean() < 1e-3
