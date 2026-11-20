"""OID 码点生成（原版 PODL 逆向规格）：draw_dots(page, rect, value, aux)。

码点图案规则在各档位的抽样窗口中与原版素材逐像素一致，固定对照见 tests/oid_golden.json。
码表 oid_codes.json 来自码图实测：
内容 value 1..1000（原码 = 25000+value）、入口 value 56001..56494。

物理规格（实测原版素材 TIFF 标签与点阵）：
- 600dpi 素材 4958×7014 px（A4 纵向），点阵周期 8px（0.33867mm）；1200dpi 9917×14029，周期 16px，
  物理周期相同。入口素材仅 600dpi 一套（与原版一致：任何 dpi 档位一律 1:1 直出，绝不缩放）。
- 码字以 4×4 点格为周期垂直水平平铺：行 0（页面首行）为同步行，r%4==0（r>0）为全中心点分隔行，
  c%4==0 为轴点列（页面最左一组相位不同）；数据区为每周期 3×3=9 点，每点 2bit（X,Y 相位）。
- 「码点大小」目录名 MxM = 点块边长 M px（600dpi 基准）：1x1/2x2/3x3 → 1/2/3px@600；
  1200dpi 2x2/3x3 → 2/3px@1200（点径 0.0423/0.0635mm）。点块以左上角锚定相位位置。

用法：draw_dots(page, rect, value, aux) 把码点层（透明底黑点）绘制到 page 的 rect 窗口。
码点相位对齐全局页面像素栅格（原点=页面左上角），同页多区域码点连续；窗口边缘
按像素裁剪（向内取整，不缩放）。原版最终 PDF 可能对素材做小于 0.1% 的最近邻尺寸校正，
独立入口贴片也可能从局部原点裁切；因此最终页面像素不保证与原版同位置完全重合。
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import pymupdf

_TABLE: dict[str, Any] | None = None

# 物理：每像素 pt（600dpi → 72/600 pt/px）
PT_PER_PX = {600: 72.0 / 600.0, 1200: 72.0 / 1200.0}
# 点阵周期（px）
PERIOD_PX = {600: 8, 1200: 16}
# 各 dpi 的点块基准与相位（左上角锚定，相对「格×周期+基准」）
BASE_PX = {600: 3, 1200: 8}
# 600dpi 结构相位表（已验证）：全部相对 BASE
ROW0_SYNC = {0: 0, 1: -2, 2: 2, 3: -2}          # 页面首行：c%4 → dy
ROW0_REST = 0                                     # 分隔行（r%4==0, r>0）：全中心
COL0_LEFT = {1: 2, 2: -2, 3: 2}                  # 最左轴点列：r%4 → dx
COL0_REST = {1: 0, 2: 1, 3: 0}                   # 其余轴点列：r%4 → dx（r2 为 +1 半格，实测如此）
# 1200dpi 结构相位表（实测左上角偏移，相对 BASE=8；数据相位 = ±2）
ROW0_SYNC_1200 = {0: 0, 1: -4, 2: 4, 3: -4}
COL0_LEFT_1200 = {1: 3, 2: -5, 3: 3}
COL0_REST_1200 = {1: -1, 2: 2, 3: -1}

ENTRY_MIN = 56001
CONTENT_MAX = {600: 1000, 1200: 310}
ENTRY_MAX = 56494
ENTRY_3X3_MAX = 56310  # entry/3x3 素材仅 56001..56310


def load_table() -> dict[str, Any]:
    """加载码表（模块级缓存）。"""
    global _TABLE
    if _TABLE is None:
        path = Path(__file__).with_name("oid_codes.json")
        _TABLE = json.loads(path.read_text(encoding="utf-8"))
    return _TABLE


def code_bits(value: int, aux: dict[str, Any]) -> str:
    """取码字 18bit 串。value：内容码（25000+value 的 value 部分）或入口码。"""
    table = load_table()
    entry = _is_entry(value, aux)
    if entry:
        bits = table["entry"].get(str(value))
        if bits is None:
            raise ValueError(f"入口码 {value} 不在已采集码表（{ENTRY_MIN}..{ENTRY_MAX}）内")
        return bits
    dpi = _dpi(aux)
    v = int(value)
    if v < 1 or v > CONTENT_MAX[dpi]:
        raise ValueError(
            f"内容码 value={v} 超出 {dpi}dpi 已采集范围 1..{CONTENT_MAX[dpi]}（未采集码域已禁用）")
    return table["content"][str(v)]


def _is_entry(value: int, aux: dict[str, Any]) -> bool:
    if isinstance(aux, dict) and aux.get("entry") is not None:
        return bool(aux["entry"])
    return int(value) >= ENTRY_MIN


def _dpi(aux: dict[str, Any]) -> int:
    """归一化 dpi；入口码固定 600（原版素材仅一套）。"""
    if aux.get("entry"):
        return 600
    dpi = str(aux.get("dpi", "600"))
    if dpi not in ("600", "1200"):
        raise ValueError("码点精度仅支持 600 或 1200 DPI")
    return int(dpi)


def _dot_px(aux: dict[str, Any], dpi: int, entry: bool) -> int:
    """点块边长 px。aux 支持数值或字符串 dotSize，默认为 2。"""
    size = str(aux.get("dotSize", "2"))
    if size not in ("1", "2", "3"):
        raise ValueError("码点大小仅支持 1、2、3 像素")
    if not entry and dpi == 1200 and size == "1":
        raise ValueError("1200 DPI 仅支持 2 或 3 像素码点")
    return int(size)


def phase_at(bits: str, rr: int, cc: int, dpi: int) -> tuple[int, int]:
    """数据格 (rr,cc)（rr,cc∈{1,2,3}）的点相位（600: ±1px / 1200: ±2px）。"""
    i = (rr - 1) * 3 + (cc - 1)
    sign = 1 if dpi == 600 else 2
    dx = (1 if bits[i * 2] == "1" else -1) * sign
    dy = (1 if bits[i * 2 + 1] == "1" else -1) * sign
    return dx, dy


def dot_rects(value: int, aux: dict[str, Any], px_window: tuple[int, int, int, int]) -> list[tuple[int, int, int, int]]:
    """计算码点点块的像素矩形列表（窗口裁剪后）。

    px_window: (x0, y0, x1, y1) 全局像素窗口（左闭右开）。返回 (x, y, w, h) 列表。
    """
    entry = _is_entry(value, aux)
    dpi = 600 if entry else _dpi(aux)
    dot = _dot_px(aux, dpi, entry)
    bits = code_bits(value, aux)
    period = PERIOD_PX[dpi]
    base = BASE_PX[dpi]
    wx0, wy0, wx1, wy1 = px_window
    out: list[tuple[int, int, int, int]] = []
    # 窗口覆盖的格范围
    gr0 = wy0 // period
    gr1 = (wy1 + period - 1) // period
    gc0 = wx0 // period
    gc1 = (wx1 + period - 1) // period
    shrink = 0 if dpi == 600 else 1  # 1200dpi 数据/结构块左上角含实测 -1px 偏移
    for gr in range(gr0, gr1):
        for gc in range(gc0, gc1):
            rr, cc = gr % 4, gc % 4
            cell = None
            if rr in (1, 2, 3) and cc in (1, 2, 3):
                dx, dy = phase_at(bits, rr, cc, dpi)  # 已含 dpi 相位比例
                cell = (gc * period + base + dx - shrink,
                        gr * period + base + dy - shrink)
            else:
                org = dot_rects_struct(gr, gc, dpi)
                if org is None:
                    continue
                cell = org
            x0, y0 = cell
            # 窗口裁剪（部分相交保留，像素级 ceil 边界）
            cx0, cy0 = max(x0, wx0), max(y0, wy0)
            cx1, cy1 = min(x0 + dot, wx1), min(y0 + dot, wy1)
            if cx0 < cx1 and cy0 < cy1:
                out.append((cx0, cy0, cx1 - cx0, cy1 - cy0))
    return out


def dot_rects_struct(gr: int, gc: int, dpi: int) -> tuple[int, int] | None:
    """结构格点块左上角全局像素坐标（无点返回 None）。"""
    rr, cc = gr % 4, gc % 4
    period = PERIOD_PX[dpi]
    base = BASE_PX[dpi]
    if dpi == 600:
        if rr == 0:
            dy = ROW0_SYNC[cc] if gr < 4 else ROW0_REST
            return (gc * period + base, gr * period + base + dy)
        if cc == 0:
            dx = COL0_LEFT[rr] if gc < 4 else COL0_REST[rr]
            return (gc * period + base + dx, gr * period + base)
        return None
    if rr == 0:
        dy = ROW0_SYNC_1200[cc] if gr < 4 else 0
        return (gc * period + base - 1, gr * period + base - 1 + dy)
    if cc == 0:
        dx = COL0_LEFT_1200[rr] if gc < 4 else COL0_REST_1200[rr]
        return (gc * period + base + dx, gr * period + base - 1)
    return None


def draw_dots(page: pymupdf.Page, rect: pymupdf.Rect, value: int, aux: dict[str, Any]) -> int:
    """在 page 的 rect 窗口绘制码点层（透明底黑点），返回插入图像的 xref。

    - value：内容码值（原码 25000+value 的 value 部分，1..1000；1200dpi 仅 1..310）
      或入口码（56001..56494，按 value 域自动识别，也可用 aux["entry"] 显式指定）
    - aux：{"dpi": 600|1200, "dotSize": 1|2|3}；入口固定 600dpi 不随 aux 缩放（原版语义）
    - 码点相位对齐页面全局像素栅格（原点=页面左上角），窗口边缘码点按像素裁剪。
    """
    entry = _is_entry(value, aux)
    dpi = 600 if entry else _dpi(aux)
    dot = _dot_px(aux, dpi, entry)
    if entry and dot == 3 and int(value) > ENTRY_3X3_MAX:
        raise ValueError(
            f"入口码 {value} 超出 entry/3x3 素材范围（{ENTRY_MIN}..{ENTRY_3X3_MAX}），原版无此素材")
    ptp = PT_PER_PX[dpi]
    rect = pymupdf.Rect(rect) & page.rect
    if rect.is_empty or not all(math.isfinite(v) for v in rect):
        raise ValueError("码点区域为空或坐标无效")
    # 向内取整，保证码点不越过区域边界，像素保持实际尺寸。
    px0, py0 = math.ceil(rect.x0 / ptp), math.ceil(rect.y0 / ptp)
    px1, py1 = math.floor(rect.x1 / ptp), math.floor(rect.y1 / ptp)
    w, h = px1 - px0, py1 - py0
    if w <= 0 or h <= 0 or w * h > 100_000_000:
        raise ValueError("码点区域过小或过大，请调整铺码区域")
    # 先生成覆盖首行/首列特殊定位点及普通重复区的模板，再用全局坐标采样。
    period = PERIOD_PX[dpi] * 4
    template = np.zeros((period * 2, period * 2), dtype=np.uint8)
    for x, y, ww, hh in dot_rects(int(value), aux, (0, 0, period * 2, period * 2)):
        template[y:y + hh, x:x + ww] = 255
    xs = np.arange(px0, px1)
    xs = np.where(xs < period, xs, period + xs % period)
    last_xref = 0
    # 分带限制峰值内存；所有带共享同一全局像素相位，接缝不重采样。
    for top in range(py0, py1, 1024):
        bottom = min(top + 1024, py1)
        ys = np.arange(top, bottom)
        ys = np.where(ys < period, ys, period + ys % period)
        alpha = template[ys[:, None], xs[None, :]]
        samples = np.zeros((bottom - top, w, 2), dtype=np.uint8)
        samples[..., 1] = alpha
        pix = pymupdf.Pixmap(pymupdf.csGRAY, w, bottom - top, samples.tobytes(), True)
        target = pymupdf.Rect(px0 * ptp, top * ptp, px1 * ptp, bottom * ptp)
        last_xref = page.insert_image(target, pixmap=pix, keep_proportion=False)
        page.parent.xref_set_key(last_xref, "Interpolate", "false")
    return last_xref
