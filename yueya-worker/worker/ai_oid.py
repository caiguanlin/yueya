"""自制教辅（一词百练）点读码叠层、单页 PDF 合成与 TTS MP3 封装。

复用现有模块：
- worker.oid / worker/oid_codes.json：优先使用实测码表渲染纯黑透明 OID 点阵；缺码或码表不可用时回退确定性 18bit 码字，不崩溃。
- worker.tts + worker.audio：优先调用 KittenTTS 0.8 micro 合成 24kHz 单声道 WAV 并经 PyAV libmp3lame 编码为 MP3；
  本机缺少模型或推理不可用时显式降级为简短清脆提示音 MP3（返回 mock=True）。
"""
from __future__ import annotations

import hashlib
import importlib.util
import io
import logging
import math
import tempfile
import wave
from pathlib import Path
from typing import Any

import numpy as np
import pymupdf
from PIL import Image

from . import audio as audio_mod
from . import oid, tts

log = logging.getLogger("worker.ai_oid")

MM_TO_PT = 72.0 / 25.4
PAGE_MARGIN_MM = 8.0
MAX_OVERLAY_SIDE = 20000


def is_oid_available() -> bool:
    """检查本地 OID 实测码表是否可正常加载。"""
    try:
        table = oid.load_table()
        return bool(isinstance(table, dict) and table.get("content") and table.get("entry"))
    except Exception:  # noqa: BLE001
        return False


def is_kitten_available() -> bool:
    """检查本地 KittenTTS 模型文件与运行依赖是否就绪（不触发模型加载）。"""
    try:
        model_path = tts.model_dir()
        if not all((model_path / f).is_file() for f in tts.MODEL_FILES):
            return False
        return (
            importlib.util.find_spec("kittenml") is not None
            and importlib.util.find_spec("espeakng_loader") is not None
            and importlib.util.find_spec("phonemizer") is not None
        )
    except Exception:  # noqa: BLE001
        return False


def _normalize_dpi_and_dot(dpi: str | int, dot_size: str | int, entry: bool) -> tuple[int, int]:
    """归一化 DPI 与点径，确保与规格及 worker.oid 一致。"""
    if entry:
        eff_dpi = 600
    else:
        dpi_str = str(dpi).strip()
        eff_dpi = 1200 if dpi_str == "1200" else 600

    dot_str = str(dot_size).strip()
    if dot_str not in ("1", "2", "3"):
        dot_str = "2"
    if not entry and eff_dpi == 1200 and dot_str == "1":
        dot_str = "2"
    return eff_dpi, int(dot_str)


def _deterministic_fallback_bits(oid_number: int, entry: bool) -> str:
    """当码号超出实测码表或码表缺失时，生成确定性 18bit 码字。"""
    digest = hashlib.sha256(f"yueya-oid-fallback:{int(entry)}:{int(oid_number)}".encode("utf-8")).digest()
    return "".join("1" if (digest[i // 8] >> (i % 8)) & 1 else "0" for i in range(18))


def _build_template_from_bits(bits: str, eff_dpi: int, dot: int) -> np.ndarray:
    """使用与 worker.oid 相同的全局结构格 + 数据格相位规则，构建 2×2 周期模板。"""
    cell_period = oid.PERIOD_PX[eff_dpi]
    tile_period = cell_period * 4
    side = tile_period * 2
    base = oid.BASE_PX[eff_dpi]
    shrink = 0 if eff_dpi == 600 else 1

    template = np.zeros((side, side), dtype=np.uint8)
    grid_count = side // cell_period
    for gr in range(grid_count):
        for gc in range(grid_count):
            rr, cc = gr % 4, gc % 4
            if rr in (1, 2, 3) and cc in (1, 2, 3):
                dx, dy = oid.phase_at(bits, rr, cc, eff_dpi)
                x0 = gc * cell_period + base + dx - shrink
                y0 = gr * cell_period + base + dy - shrink
            else:
                org = oid.dot_rects_struct(gr, gc, eff_dpi)
                if org is None:
                    continue
                x0, y0 = org
            cx0, cy0 = max(0, x0), max(0, y0)
            cx1, cy1 = min(side, x0 + dot), min(side, y0 + dot)
            if cx0 < cx1 and cy0 < cy1:
                template[cy0:cy1, cx0:cx1] = 255
    return template


def _build_region_template(oid_number: int, dpi: str | int, dot_size: str | int, entry: bool) -> tuple[np.ndarray, int]:
    """为指定码号构建全局相位模板，返回 (template, tile_period)。"""
    eff_dpi, dot = _normalize_dpi_and_dot(dpi, dot_size, entry)
    tile_period = oid.PERIOD_PX[eff_dpi] * 4
    side = tile_period * 2

    lookup_value = int(oid_number)
    # 兼容直接传绝对内容码（25001..26000）的调用方
    if not entry and 25001 <= lookup_value <= 26000:
        lookup_value -= 25000

    aux: dict[str, Any] = {"dpi": eff_dpi, "dotSize": dot, "entry": entry}
    try:
        rects = oid.dot_rects(lookup_value, aux, (0, 0, side, side))
        template = np.zeros((side, side), dtype=np.uint8)
        for x, y, w, h in rects:
            template[y:y + h, x:x + w] = 255
        return template, tile_period
    except Exception:  # noqa: BLE001 - 缺码号或码表缺失时显式走确定性算法兜底
        bits = _deterministic_fallback_bits(lookup_value, entry)
        return _build_template_from_bits(bits, eff_dpi, dot), tile_period


def render_oid_overlay(
    width: int,
    height: int,
    dpi: str | int,
    dot_size: str | int,
    regions: list[dict[str, Any]],
) -> bytes:
    """生成 (width, height) RGBA 全透明纯黑 OID 点阵叠层 PNG bytes。

    规则：
    - 将 regions 按 priority 升序稳定排序（如内容区 priority=1，入口区 priority=2）。
    - 每个区域先裁切至画布范围，清除矩形内已有 alpha，再以纯黑 (0, 0, 0, 255) 铺设对应 oidNumber 点阵，
      保证高优先级区域完全覆盖交叠的低优先级区域，且全局相位连续。
    """
    w = int(width)
    h = int(height)
    if w < 1 or h < 1 or w > MAX_OVERLAY_SIDE or h > MAX_OVERLAY_SIDE:
        raise ValueError(f"叠层尺寸无效：{w}x{h}（允许范围 1..{MAX_OVERLAY_SIDE}）")
    if not isinstance(regions, list):
        raise ValueError("regions 必须为列表")

    alpha_canvas = np.zeros((h, w), dtype=np.uint8)
    template_cache: dict[tuple[int, int, int, bool], tuple[np.ndarray, int]] = {}

    sorted_regions = sorted(
        regions,
        key=lambda r: float(r.get("priority", 1)) if isinstance(r, dict) else 1.0,
    )

    for reg in sorted_regions:
        if not isinstance(reg, dict):
            continue
        if "oidNumber" not in reg:
            raise ValueError("region 缺少 oidNumber 字段")
        oid_number = int(reg["oidNumber"])
        entry_flag = bool(reg["entry"]) if reg.get("entry") is not None else (oid_number >= oid.ENTRY_MIN)

        rx = int(round(float(reg.get("x", 0))))
        ry = int(round(float(reg.get("y", 0))))
        rw = int(round(float(reg.get("w", 0))))
        rh = int(round(float(reg.get("h", 0))))

        x0 = max(0, rx)
        y0 = max(0, ry)
        x1 = min(w, rx + rw)
        y1 = min(h, ry + rh)
        if x0 >= x1 or y0 >= y1:
            continue

        # 先清除该矩形内已有 alpha，确保高优先级区域完整覆盖交叠低优先级区域
        alpha_canvas[y0:y1, x0:x1] = 0

        eff_dpi, dot = _normalize_dpi_and_dot(dpi, dot_size, entry_flag)
        cache_key = (oid_number, eff_dpi, dot, entry_flag)
        cached = template_cache.get(cache_key)
        if cached is None:
            cached = _build_region_template(oid_number, eff_dpi, dot, entry_flag)
            template_cache[cache_key] = cached
        template, tile_period = cached

        xs = np.arange(x0, x1)
        xs = np.where(xs < tile_period, xs, tile_period + (xs % tile_period))
        ys = np.arange(y0, y1)
        ys = np.where(ys < tile_period, ys, tile_period + (ys % tile_period))
        alpha_canvas[y0:y1, x0:x1] = template[ys[:, None], xs[None, :]]

    # 纯黑 (0, 0, 0) + alpha 通道，输出标准 RGBA PNG
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    rgba[..., 3] = alpha_canvas

    buf = io.BytesIO()
    Image.fromarray(rgba, mode="RGBA").save(buf, format="PNG", compress_level=1)
    return buf.getvalue()


def compose_single_page_pdf(
    page_width_mm: float,
    page_height_mm: float,
    image_png: bytes,
    overlay_png: bytes | None = None,
) -> bytes:
    """使用 PyMuPDF 合成单页 PDF。

    - MediaBox 为 (page_width_mm * 72 / 25.4, page_height_mm * 72 / 25.4) pt。
    - 先将原图按 8mm 页边距等比居中绘制。
    - 若 overlay_png 非空，再整页 (0, 0, page_w_pt, page_h_pt) 叠加透明黑点 PNG。
    """
    pw_mm = float(page_width_mm)
    ph_mm = float(page_height_mm)
    if not (math.isfinite(pw_mm) and math.isfinite(ph_mm)) or pw_mm <= 0 or ph_mm <= 0:
        raise ValueError(f"无效页面毫米尺寸：{page_width_mm}x{page_height_mm}")
    if not image_png:
        raise ValueError("原图 PNG 数据为空")

    with Image.open(io.BytesIO(image_png)) as im:
        img_w, img_h = im.size
    if img_w <= 0 or img_h <= 0:
        raise ValueError("原图尺寸无效")

    page_w_pt = pw_mm * MM_TO_PT
    page_h_pt = ph_mm * MM_TO_PT
    margin_pt = PAGE_MARGIN_MM * MM_TO_PT
    avail_w = max(1.0, page_w_pt - 2.0 * margin_pt)
    avail_h = max(1.0, page_h_pt - 2.0 * margin_pt)

    scale = min(avail_w / img_w, avail_h / img_h)
    draw_w = img_w * scale
    draw_h = img_h * scale
    off_x = (page_w_pt - draw_w) / 2.0
    off_y = (page_h_pt - draw_h) / 2.0
    img_rect = pymupdf.Rect(off_x, off_y, off_x + draw_w, off_y + draw_h)

    with pymupdf.open() as doc:
        page = doc.new_page(width=page_w_pt, height=page_h_pt)
        page.insert_image(img_rect, stream=image_png, keep_proportion=False)
        if overlay_png:
            xref = page.insert_image(
                pymupdf.Rect(0.0, 0.0, page_w_pt, page_h_pt),
                stream=overlay_png,
                keep_proportion=False,
            )
            if xref:
                doc.xref_set_key(xref, "Interpolate", "false")
        return doc.tobytes(deflate=True)


def _generate_mock_chime_pcm(text: str, voice: str, speed: float) -> np.ndarray:
    """生成一段简短清脆、无爆音的 24kHz 单声道提示音 float32 波形（-1..1）。"""
    sr = tts.SAMPLE_RATE
    clamped_speed = tts.clamp_speed(speed)
    duration = max(0.24, min(0.55, 0.36 / clamped_speed))
    n_samples = int(sr * duration)
    t = np.linspace(0.0, duration, n_samples, endpoint=False, dtype=np.float32)

    # 根据文本与音色做轻微音高区分，保持听感清脆悦耳（五声音阶区间）
    pentatonic = (523.25, 587.33, 659.25, 783.99, 880.0)  # C5 D5 E5 G5 A5
    seed = hashlib.sha256(f"{voice}:{text}".encode("utf-8")).digest()
    f1 = pentatonic[seed[0] % len(pentatonic)]
    f2 = f1 * 1.25  # 大三度上行双音提示

    half = n_samples // 2
    tone = np.zeros(n_samples, dtype=np.float32)

    t1 = t[:half]
    env1 = np.minimum(t1 / 0.015, 1.0) * np.exp(-t1 * 10.0)
    tone[:half] = (0.55 * np.sin(2.0 * np.pi * f1 * t1) + 0.18 * np.sin(2.0 * np.pi * (f1 * 2.0) * t1)) * env1

    t2 = t[half:] - t[half]
    env2 = np.minimum(t2 / 0.015, 1.0) * np.exp(-t2 * 9.0)
    tone[half:] = (0.55 * np.sin(2.0 * np.pi * f2 * t2) + 0.18 * np.sin(2.0 * np.pi * (f2 * 2.0) * t2)) * env2

    return np.clip(tone * 0.85, -1.0, 1.0).astype(np.float32)


def _wav_file_to_mp3_bytes(wav_path: Path, mp3_path: Path) -> bytes:
    with wave.open(str(wav_path), "rb") as w:
        rate = w.getframerate()
        samples = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")
    audio_mod.encode_mp3(samples, rate, mp3_path)
    return mp3_path.read_bytes()


def synthesize_mp3(text: str, voice: str = tts.DEFAULT_VOICE, speed: float = 1.0) -> tuple[bytes, bool]:
    """合成英文语音并转为标准 MP3，返回 (mp3_bytes, is_mock)。

    优先复用 worker.tts（KittenTTS 8 音色 + 0.5–1.5 语速）+ worker.audio.encode_mp3（24kHz mono → MP3）；
    若本机缺少 Kitten 模型目录或推理不可用，则降级生成清脆提示音 WAV 并经 encode_mp3 转为 MP3，返回 (bytes, True)。
    """
    cleaned = (text or "").strip()
    if not cleaned:
        raise ValueError("TTS 文本为空")

    clamped_speed = tts.clamp_speed(speed)
    voice_name = (voice or tts.DEFAULT_VOICE).strip() or tts.DEFAULT_VOICE

    with tempfile.TemporaryDirectory(prefix="yueya-ai-tts-") as tmpdir:
        tmp = Path(tmpdir)
        wav_path = tmp / "speech.wav"
        mp3_path = tmp / "speech.mp3"

        try:
            tts.synthesize(cleaned, wav_path, voice=voice_name, speed=clamped_speed)
            return _wav_file_to_mp3_bytes(wav_path, mp3_path), False
        except (RuntimeError, ImportError, OSError) as exc:
            log.warning("KittenTTS 不可用，降级为提示音 MP3：%s", exc)
            chime = _generate_mock_chime_pcm(cleaned, voice_name, clamped_speed)
            tts.write_wav(wav_path, chime, sample_rate=tts.SAMPLE_RATE)
            return _wav_file_to_mp3_bytes(wav_path, mp3_path), True
