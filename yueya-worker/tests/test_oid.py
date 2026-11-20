"""OID 码点生成单元测试（不依赖 server/OSS）。

两层验证：
- golden 测试（本目录 oid_golden.json，checked-in 小型原版裁块 + sha256 固定）：CI 必跑，不 skip。
  注意这是**抽样像素核对**：仅覆盖裁块窗口内码点，不覆盖全码域全幅面。
- 权威逐像素验证（外部解密样本目录，env OID_TIF_SAMPLES）：存在时自动抽样核对，缺失则 skip。

运行：cd yueya-worker && python -m pytest -q tests/test_oid.py
"""
from __future__ import annotations

import base64
import hashlib
import json
import math
import os
from pathlib import Path

import numpy as np
import pymupdf
import pytest

from worker import oid

# 外部解密样本目录（逆向研究产物，不随仓库分发；仅设置 env 时启用大区域抽样核对）
SAMPLE_DIR = os.environ.get("OID_TIF_SAMPLES", "")
GOLDEN = Path(__file__).with_name("oid_golden.json")


# ---------------------------------------------------------------- 码表
def test_codetable_domains():
    table = oid.load_table()
    content = table["content"]
    entry = table["entry"]
    assert len(content) == 1000
    assert len(entry) == 494
    assert set(content) == {str(i) for i in range(1, 1001)}
    assert set(entry) == {str(i) for i in range(56001, 56495)}
    # 码字均为 18bit
    assert all(len(v) == 18 and set(v) <= {"0", "1"} for v in content.values())
    assert all(len(v) == 18 and set(v) <= {"0", "1"} for v in entry.values())


def test_known_codewords():
    # 与原版素材实测一致的关键码字（逆向研究记录）
    table = oid.load_table()
    assert table["content"]["1"] == "110101011110100010"
    assert table["content"]["1000"] == "110101000111011001"
    assert oid.code_bits(1, {"dpi": 600}) == table["content"]["1"]


def test_out_of_domain_rejected():
    # 未采集码域显式禁用
    with pytest.raises(ValueError):
        oid.code_bits(1001, {"dpi": 600})
    with pytest.raises(ValueError):
        oid.code_bits(311, {"dpi": 1200})
    with pytest.raises(ValueError):
        oid.code_bits(56000, {})
    with pytest.raises(ValueError):
        oid.code_bits(56495, {})


def test_dpi_and_dot_defaults():
    # dpi：数值或字符串 600/1200，默认 600，非法报错
    assert oid._dpi({}) == 600
    assert oid._dpi({"dpi": 600}) == 600
    assert oid._dpi({"dpi": 1200}) == 1200
    assert oid._dpi({"dpi": "600"}) == 600
    assert oid._dpi({"dpi": "1200"}) == 1200
    with pytest.raises(ValueError):
        oid._dpi({"dpi": 300})
    # 入口码固定 600dpi（原版素材仅一套，绝不缩放；显式 entry 优先于 dpi 字段）
    assert oid._dpi({"dpi": 1200, "entry": True}) == 600
    # dotSize：str/int 均可，默认 2，非法报错；1200dpi 无 1x1 档
    assert oid._dot_px({}, 600, False) == 2
    assert oid._dot_px({"dotSize": 2}, 600, False) == 2
    assert oid._dot_px({"dotSize": "2"}, 600, False) == 2
    assert oid._dot_px({"dotSize": "3"}, 600, False) == 3
    assert oid._dot_px({}, 1200, False) == 2
    with pytest.raises(ValueError):
        oid._dot_px({"dotSize": 4}, 600, False)
    with pytest.raises(ValueError):
        oid._dot_px({"dotSize": "x"}, 600, False)
    with pytest.raises(ValueError):
        oid._dot_px({"dotSize": 1}, 1200, False)


def test_entry_auto_detection_locks_dpi_600():
    # 入口码按值自动识别后 dpi 固定 600：aux 给 1200 也不得缩放（回归锁定）
    aux = {"dpi": 1200, "dotSize": 2}
    rects_entry = oid.dot_rects(56041, aux, (0, 0, 128, 64))
    rects_expect = oid.dot_rects(56041, {"dpi": 600, "dotSize": 2, "entry": True}, (0, 0, 128, 64))
    assert rects_entry == rects_expect
    assert rects_entry  # 非空


# ---------------------------------------------------------------- 渲染几何
def test_draw_dots_smoke():
    doc = pymupdf.open()
    page = doc.new_page(width=210, height=297)  # pt
    rect = pymupdf.Rect(30, 30, 130, 130)
    xref = oid.draw_dots(page, rect, 1, {"dpi": 600, "dotSize": 2})
    assert xref > 0
    # 入口码路径
    xref2 = oid.draw_dots(page, pymupdf.Rect(150, 30, 190, 70), 56041, {"dotSize": 2})
    assert xref2 > 0
    doc.close()


def test_phase_alignment_across_windows():
    # 同一码值、不同窗口：dot_rects 返回全局坐标，重叠区应完全一致（全局栅格对齐）
    aux = {"dpi": 600, "dotSize": 1}
    a = oid.dot_rects(1, aux, (8, 8, 64, 64))
    b = oid.dot_rects(1, aux, (16, 16, 80, 80))

    def to_global_cells(rects):
        return {(x + i, y + j) for (x, y, w, h) in rects for i in range(w) for j in range(h)}

    sa = to_global_cells(a)
    sb = to_global_cells(b)
    overlap_a = {(x, y) for (x, y) in sa if 16 <= x < 64 and 16 <= y < 64}
    overlap_b = {(x, y) for (x, y) in sb if 16 <= x < 64 and 16 <= y < 64}
    assert overlap_a == overlap_b
    assert overlap_a  # 非空


def test_window_clip_no_partial_dots_outside():
    # 窗口边缘：返回矩形全部在窗口内（像素级裁剪，边缘点保留相交部分）
    rects = oid.dot_rects(7, {"dpi": 600, "dotSize": 3}, (5, 5, 37, 37))
    assert rects
    for (x, y, w, h) in rects:
        assert 5 <= x and x + w <= 37
        assert 5 <= y and y + h <= 37
        assert w >= 1 and h >= 1
    # 非对齐窗口边缘会出现被裁的非整块矩形
    assert any((w, h) != (3, 3) for (_, _, w, h) in rects)


def test_draw_dots_banded_mask_continuity():
    """实际 draw_dots 渲染验证：分带插入的遮罩拼接后与 dot_rects 期望完全一致（跨带相位连续）。"""
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)  # A4 pt
    rect = pymupdf.Rect(36, 36, 559, 806)  # ~4360x6417 px @600dpi，必然分多带
    oid.draw_dots(page, rect, 1, {"dpi": 600, "dotSize": 1})
    ptp = oid.PT_PER_PX[600]
    px0, py0 = math.ceil(rect.x0 / ptp), math.ceil(rect.y0 / ptp)
    px1, py1 = math.floor(rect.x1 / ptp), math.floor(rect.y1 / ptp)
    W, H = px1 - px0, py1 - py0
    assert H > 2048  # 确保跨带
    got = np.zeros((H, W), dtype=bool)
    infos = page.get_images(full=True)
    assert len(infos) >= 2  # 已分带
    for info in infos:
        xref = info[0]
        pix = pymupdf.Pixmap(doc, xref)
        # PDF 中 alpha 存为独立 SMask 灰度图
        stype, sval = doc.xref_get_key(xref, "SMask")
        assert stype == "xref", f"xref {xref} 缺少 SMask（应为透明底码点图）"
        spix = pymupdf.Pixmap(doc, int(sval.split()[0]))
        assert (spix.width, spix.height) == (pix.width, pix.height)
        alpha = np.frombuffer(spix.samples, dtype=np.uint8).reshape(
            spix.height, spix.width).copy() > 0
        # 相同内容的带可能被 PDF 去重引用同一 xref（一个 xref 多个 rect）
        for r in page.get_image_rects(xref):
            ix0 = round(r.x0 / ptp) - px0
            iy0 = round(r.y0 / ptp) - py0
            got[iy0:iy0 + pix.height, ix0:ix0 + pix.width] |= alpha
    expect = np.zeros((H, W), dtype=bool)
    for (x, y, w, h) in oid.dot_rects(1, {"dpi": 600, "dotSize": 1}, (px0, py0, px1, py1)):
        expect[y - py0:y - py0 + h, x - px0:x - px0 + w] = True
    assert np.array_equal(got, expect), "分带遮罩拼接与期望码点不一致"
    doc.close()


def test_draw_dots_string_params_equivalent():
    # dpi/dotSize 字符串形式与数值形式渲染等价
    a = oid.dot_rects(1, {"dpi": "600", "dotSize": "1"}, (0, 0, 128, 64))
    b = oid.dot_rects(1, {"dpi": 600, "dotSize": 1}, (0, 0, 128, 64))
    assert a == b
    c = oid.dot_rects(1, {"dpi": "1200", "dotSize": "2"}, (0, 0, 256, 128))
    d = oid.dot_rects(1, {"dpi": 1200, "dotSize": 2}, (0, 0, 256, 128))
    assert c == d
    doc = pymupdf.open()
    page = doc.new_page(width=210, height=297)
    xref = oid.draw_dots(page, pymupdf.Rect(10, 10, 110, 110), 1,
                         {"dpi": "600", "dotSize": "2"})
    assert xref > 0
    doc.close()


def test_entry_3x3_domain_guard():
    # 码表含全部 494 个入口码（1x1/2x2 素材域）
    assert len(oid.load_table()["entry"]) == 494
    # 但 entry/3x3 素材仅 56001..56310：draw_dots 对超出值直接拒绝
    doc = pymupdf.open()
    page = doc.new_page(width=210, height=297)
    with pytest.raises(ValueError):
        oid.draw_dots(page, pymupdf.Rect(10, 10, 60, 60), 56311,
                      {"dpi": 600, "dotSize": 3, "entry": True})
    # 56310 是 3x3 上界，应可绘制
    xref = oid.draw_dots(page, pymupdf.Rect(10, 10, 60, 60), 56310,
                         {"dpi": 600, "dotSize": 3, "entry": True})
    assert xref > 0
    doc.close()


# ---------------------------------------------------------------- golden（CI 必跑，抽样像素核对）
def _load_golden() -> dict:
    doc = json.loads(GOLDEN.read_text(encoding="utf-8"))
    # 自校验防篡改/截断
    self_hash = hashlib.sha256(
        json.dumps(doc["blocks"], sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
    assert self_hash == doc["selfHash"], "oid_golden.json 自校验失败（文件损坏或被改动）"
    return doc


def test_golden_self_hash():
    assert GOLDEN.exists()
    _load_golden()


@pytest.mark.parametrize("block", _load_golden()["blocks"], ids=lambda b: b["source"])
def test_golden_pixel_match(block: dict):
    """golden 抽样核对：重建裁块与原版素材裁块 sha256 一致（仅该 128x64 窗口内的码点）。"""
    aux = {"dpi": block["dpi"], "dotSize": block["dotSize"]}
    if block["entry"]:
        aux["entry"] = True
    x0, y0, x1, y1 = block["window"]
    value = int(block["source"].rsplit("_", 1)[-1].split(".")[0])
    rects = oid.dot_rects(value, aux, (x0, y0, x1, y1))
    stride = block["stride"]
    rb = np.zeros(((y1 - y0) * 8, (x1 - x0) * 8), dtype=bool) if False else np.zeros(
        (y1 - y0, x1 - x0), dtype=bool)
    for (x, y, w, h) in rects:
        rb[y - y0:y - y0 + h, x - x0:x - x0 + w] = True
    packed = np.packbits(rb, axis=1)
    raw = packed.tobytes()
    assert packed.shape[1] == stride
    assert hashlib.sha256(raw).hexdigest() == block["sha256"], (
        f"{block['source']} golden 裁块像素不一致")


PDF_GOLDEN = Path(__file__).with_name("oid_pdf_golden.json")


@pytest.mark.parametrize(
    "block", json.loads(PDF_GOLDEN.read_text(encoding="utf-8"))["blocks"],
    ids=lambda b: f"pdf-page-{b['page']}-value-{b['value']}-{b['window'][0]}-{b['window'][1]}",
)
def test_final_pdf_code_pixels(block):
    """用户确认可用的最终 PDF 裁块：还原页面取整缩放后检验码字和点径。"""
    x0, y0, x1, y1 = block["window"]
    sw, sh = block["sourceSize"]
    cw, ch = block["canvasSize"]
    xs = np.floor(np.arange(x0, x1) * (sw / cw)).astype(int)
    ys = np.floor(np.arange(y0, y1) * (sh / ch)).astype(int)
    # 给浮点 PDF 坐标取整留余量，随后按实际插图位置收集像素。
    left, top = int(xs.min()) - 2, int(ys.min()) - 2
    right, bottom = int(xs.max()) + 3, int(ys.max()) + 3
    ptp = oid.PT_PER_PX[600]
    with pymupdf.open() as doc:
        page = doc.new_page(width=(right + 10) * ptp, height=(bottom + 10) * ptp)
        oid.draw_dots(page, pymupdf.Rect(left * ptp, top * ptp, right * ptp, bottom * ptp),
                      block["value"], {"dpi": 600, "dotSize": 2})
        actual = np.zeros((bottom - top, right - left), dtype=np.uint8)
        for image in page.get_images(full=True):
            xref, smask = image[:2]
            mask = pymupdf.Pixmap(doc, smask)
            pixels = np.frombuffer(mask.samples, dtype=np.uint8).reshape(mask.height, mask.width)
            for rect in page.get_image_rects(xref):
                ix, iy = round(rect.x0 / ptp) - left, round(rect.y0 / ptp) - top
                actual[iy:iy + mask.height, ix:ix + mask.width] = pixels
        sampled = actual[ys[:, None] - top, xs[None, :] - left]
    packed = np.packbits(sampled > 0, axis=1).tobytes()
    reference = base64.b64decode(block["packed"])
    assert hashlib.sha256(reference).hexdigest() == block["sha256"]
    assert packed == reference


# ---------------------------------------------------------------- 大区域抽样核对（需外部样本）
def _render_src(path: Path, w: int, h: int) -> np.ndarray:
    import PIL.Image  # noqa: PLC0415

    PIL.Image.MAX_IMAGE_PIXELS = None
    im = PIL.Image.open(path)
    return np.asarray(im.crop((0, 0, w, h)).convert("L")) < 128


def _assert_pixel_match(aux: dict, value: int, src: np.ndarray) -> None:
    h, w = src.shape
    rects = oid.dot_rects(value, aux, (0, 0, w, h))
    rb = np.zeros((h, w), dtype=bool)
    for (x, y, rw, rh) in rects:
        rb[y:y + rh, x:x + rw] = True
    assert not (rb != src).any(), f"value={value} aux={aux} 与原版素材裁块像素不一致"


def _sample_dir() -> Path | None:
    return Path(SAMPLE_DIR) if SAMPLE_DIR and Path(SAMPLE_DIR).exists() else None


@pytest.mark.skipif(not _sample_dir(), reason="未设置 OID_TIF_SAMPLES（外部解密样本目录）")
@pytest.mark.parametrize("tag,dot,keys", [
    ("600dpi__1x1", 1, [1, 2, 3, 50, 500, 999, 1000]),
    ("600dpi__2x2", 2, [1, 2, 3, 50, 500, 999, 1000]),
    ("600dpi__3x3", 3, [1, 2, 3, 50, 500, 999, 1000]),
    ("1200dpi__2x2", 2, [1, 2, 3, 100, 200, 310]),
    ("1200dpi__3x3", 3, [1, 2, 3, 100, 310]),
])
def test_pixel_exact_vs_original(tag, dot, keys):
    """抽样核对：存在的外部样本逐像素比对（左上 512x256 窗口）。"""
    base = _sample_dir()
    for n in keys:
        path = base / f"{tag}__Page_{n}.tif"
        if not path.exists():
            pytest.skip(f"样本缺失 {path.name}")
        src = _render_src(path, 512, 256)
        _assert_pixel_match({"dpi": 1200 if tag.startswith("1200") else 600, "dotSize": dot},
                            n, src)


@pytest.mark.skipif(not _sample_dir(), reason="未设置 OID_TIF_SAMPLES（外部解密样本目录）")
@pytest.mark.parametrize("grid,dot,keys", [
    ("entry__1x1", 1, [56001, 56041, 56494]),
    ("entry__2x2", 2, [56001, 56041, 56494]),
    ("entry__3x3", 3, [56001, 56041, 56310]),
])
def test_pixel_exact_vs_original_entry(grid, dot, keys):
    base = _sample_dir()
    for code in keys:
        path = base / f"{grid}__{code}.tif"
        if not path.exists():
            pytest.skip(f"样本缺失 {path.name}")
        src = _render_src(path, 512, 256)
        _assert_pixel_match({"dpi": 600, "dotSize": dot, "entry": True}, code, src)
