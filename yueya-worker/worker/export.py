"""点读导出（规格第 10 节）：区域与音频规划 → 内容码分配 → 音频剪辑 → 内容 PDF + 码点层 → ZIP。

码点由有限实测码表生成，音频与入口码在导出时保持一致。硬件识别仍须按型号与打印条件验收。
"""
from __future__ import annotations

import copy
import io
import json
import math
import re
import zipfile
from pathlib import Path
from typing import Any, Callable

import numpy as np

from . import audio as audio_mod
from . import oid

AUX_DEFAULTS: dict[str, Any] = {
    "enabled": False, "entryCode": 56001, "contentStartCode": 25001,
    "level": "paragraph", "printMode": "integrated", "dpi": "600", "dotSize": "2",
    "removeBlack": "keep", "paper": "A4", "customPaperMm": {"w": 210, "h": 297},
    "orientation": "portrait", "lineMerge": "normal", "boxPadding": "12",
    "imageCode": "off", "entryRect": None, "entryPos": None,
    # entryPageSizeMm 写上限值，normalize_aux 按纸张夹到 entry_page_max_mm，即入口页默认铺满
    "entryPlacement": "first", "entryCorner": "tr", "entrySizeMm": 25, "entryPageSizeMm": 400,
    "entryStyle": "focus", "entryBoxKey": None, "bindingPageNumbers": True,
}
PAPERS_MM = {"A4": (210, 297), "A5": (148, 210), "B5": (176, 250)}
MIN_SEGMENT = 0.005
MM = 72 / 25.4  # pt per mm
# 入口贴纸离纸边留白、入口页点码边长上限（mm）、贴纸外框/点码比，与前端 editorTypes.ts 一致
ENTRY_MARGIN_MM = 8.0
ENTRY_PAGE_SIZE_CAP_MM = 400.0
ENTRY_FRAME_RATIO = 1.18


class ExportError(RuntimeError):
    pass


def _clamp01(v: Any) -> float:
    """比例值归一化：非法（非数字/NaN/inf）取 0，合法值夹到 [0,1]。"""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(f):
        return 0.0
    return max(0.0, min(1.0, f))


def normalize_aux(raw: dict[str, Any] | None, original_mm: tuple[float, float] | None = None) -> dict[str, Any]:
    aux = copy.deepcopy(AUX_DEFAULTS)
    if isinstance(raw, dict):
        for k, v in raw.items():
            if k in aux and v is not None or k in ("entryRect", "entryPos", "entryBoxKey"):
                aux[k] = v
    aux["dpi"] = str(aux["dpi"]) if str(aux["dpi"]) in ("600", "1200") else "600"
    allowed_dot = ("1", "2", "3") if aux["dpi"] == "600" else ("2", "3")
    if str(aux["dotSize"]) not in allowed_dot:
        aux["dotSize"] = "2"
    aux["dotSize"] = str(aux["dotSize"])
    if aux["level"] not in ("page", "paragraph", "sentence"):
        aux["level"] = "paragraph"
    if aux["printMode"] not in ("integrated", "separate"):
        aux["printMode"] = "integrated"
    if aux["paper"] not in ("A4", "A5", "B5", "original", "custom"):
        aux["paper"] = "A4"
    # 「每页都铺」(all) 已取消，旧数据连同其他非法值一起回退 first
    if aux["entryPlacement"] not in ("first", "cover"):
        aux["entryPlacement"] = "first"
    try:
        aux["contentStartCode"] = int(aux["contentStartCode"])
        aux["entryCode"] = int(aux["entryCode"])
        aux["boxPadding"] = float(aux["boxPadding"])
        aux["entrySizeMm"] = max(12.0, min(40.0, float(aux["entrySizeMm"])))
        # 入口页点码按纸张夹取（与前端 normalizeAuxCode 一致），paper=original 且未知原书尺寸时暂按总上限 400
        aux["entryPageSizeMm"] = max(12.0, min(entry_page_max_mm(aux, original_mm), float(aux["entryPageSizeMm"])))
    except (TypeError, ValueError) as e:
        raise ExportError(f"辅码设置无效：{e}") from e
    if aux["removeBlack"] not in ("keep", "remove"):
        raise ExportError("去黑设置无效")
    # 入口码贴纸自定义位置：前端存贴纸外框 {x,y,w,h}（相对源页宽高的比例 0–1）。
    # 统一转成 float 并夹到 [0,1]（非法值取 0）；不是 dict 一律视为未设置。
    er = aux.get("entryRect")
    if isinstance(er, dict):
        aux["entryRect"] = {k: _clamp01(er.get(k)) for k in ("x", "y", "w", "h")}
    else:
        aux["entryRect"] = None
    return aux


def content_code_limit(aux: dict[str, Any]) -> int:
    return 26000 if aux["dpi"] == "600" else 25310


def paper_size_mm(aux: dict[str, Any], original_mm: tuple[float, float] | None = None) -> tuple[float, float]:
    if aux["paper"] == "original":
        if original_mm is not None and original_mm[0] > 0 and original_mm[1] > 0:
            # 原版直接保留原 PDF 宽高与方向，不受 orientation 影响
            return float(original_mm[0]), float(original_mm[1])
        return float(PAPERS_MM["A4"][0]), float(PAPERS_MM["A4"][1])
    if aux["paper"] == "custom":
        c = aux.get("customPaperMm") or {}
        w = max(30.0, min(600.0, float(c.get("w") or 210)))
        h = max(30.0, min(600.0, float(c.get("h") or 297)))
    else:
        w, h = PAPERS_MM.get(aux["paper"], PAPERS_MM["A4"])
    if aux["orientation"] == "landscape":
        w, h = max(w, h), min(w, h)
    else:
        w, h = min(w, h), max(w, h)
    return float(w), float(h)


def _entry_page_max_for_mm(w: float, h: float) -> float:
    frame_max = math.floor(min(w, h)) - 2 * ENTRY_MARGIN_MM
    return max(12.0, min(ENTRY_PAGE_SIZE_CAP_MM, float(math.floor(frame_max / ENTRY_FRAME_RATIO))))


def entry_page_max_mm(aux: dict[str, Any], original_mm: tuple[float, float] | None = None) -> float:
    """入口页点码边长上限（mm）：让贴纸外框（点码 × 1.18）落在纸张短边减两侧留白之内，再不超过 400；
    最小 12 保证范围有效。A4 竖版为 164。与前端 entryPageMaxMm 一致。
    paper=original 且未提供原书尺寸时返回 400，由 build_pdfs 按实际首页尺寸夹取。"""
    if aux["paper"] == "original" and not (original_mm is not None and original_mm[0] > 0 and original_mm[1] > 0):
        return ENTRY_PAGE_SIZE_CAP_MM
    w, h = paper_size_mm(aux, original_mm)
    return _entry_page_max_for_mm(w, h)


# ---------------------------------------------------------------- 区域规划
def _ranges_key(segments: list[dict[str, float]]) -> str:
    return "ranges:" + ";".join(f"{s['start']:.3f}-{s['end']:.3f}" for s in segments)


def audio_key(audio: dict[str, Any], repeat: int = 1) -> str | None:
    if audio.get("sourceFile"):
        # 同一文件的不同裁剪是不同音频，须分到不同码值
        key = f"file:{audio['sourceFile']}" + (f"@{_ranges_key(audio['segments'])}" if audio.get("segments") else "")
    elif audio.get("sourceFiles"):
        key = "files:" + ";".join(audio["sourceFiles"])
    elif audio.get("segments"):
        key = _ranges_key(audio["segments"])
    else:
        return None
    return key + (f"|x{repeat}" if repeat > 1 else "")


def _clean_segments(segs: list[dict[str, float]]) -> list[dict[str, float]]:
    out = [{"start": float(s["start"]), "end": float(s["end"])} for s in segs
           if s.get("start", -1) is not None and float(s.get("start", -1)) >= 0
           and float(s["end"]) - float(s["start"]) > MIN_SEGMENT]
    return sorted(out, key=lambda s: s["start"])


def _custom_crop(entry: dict[str, Any]) -> list[dict[str, float]]:
    """自定义音源的可选裁剪 start/end（秒，相对该文件）；缺省或无效时整段播放。"""
    s, e = entry.get("start"), entry.get("end")
    if not isinstance(s, (int, float)) or not isinstance(e, (int, float)):
        return []
    return _clean_segments([{"start": s, "end": e}])


def _pad(box: dict[str, float], pad: float) -> dict[str, float]:
    return {"x": box["x"] - pad, "y": box["y"] - pad, "width": box["width"] + 2 * pad,
            "height": box["height"] + 2 * pad}


def _pad_in_page(box: dict[str, float], pad: float, page_size: tuple[float, float] | None) -> dict[str, float]:
    """按 boxPadding 四周外扩，但每条边最多扩到原页边界 [0, pw] × [0, ph]，不超出原图片范围。"""
    if pad <= 0:
        return dict(box)
    x0, y0 = box["x"], box["y"]
    x1, y1 = x0 + box["width"], y0 + box["height"]
    nx0 = max(0.0, x0 - pad) if x0 >= 0 else x0 - pad
    ny0 = max(0.0, y0 - pad) if y0 >= 0 else y0 - pad
    nx1, ny1 = x1 + pad, y1 + pad
    if page_size:
        pw, ph = page_size
        if pw > 0 and x1 <= pw:
            nx1 = min(pw, nx1)
        if ph > 0 and y1 <= ph:
            ny1 = min(ph, ny1)
    return {"x": nx0, "y": ny0, "width": nx1 - nx0, "height": ny1 - ny0}


def _union(boxes: list[dict[str, float]]) -> dict[str, float]:
    x0 = min(b["x"] for b in boxes)
    y0 = min(b["y"] for b in boxes)
    x1 = max(b["x"] + b["width"] for b in boxes)
    y1 = max(b["y"] + b["height"] for b in boxes)
    return {"x": x0, "y": y0, "width": x1 - x0, "height": y1 - y0}


def _paragraphs(sentences: list[dict[str, Any]], merge: str,
                solo: Callable[[dict[str, Any]], bool] = lambda s: False) -> list[list[dict[str, Any]]]:
    """同页相邻句合并为段落，遇分栏断开。同一行（顶边差 < 半行高）须水平间距 < 1 行高；
    上下相邻须水平方向有重叠，垂直间距 off 不合并、normal < 0.8 行高、loose < 1.6 行高。
    solo 为真的句子单独成段。"""
    factor = {"off": -1e9, "normal": 0.8, "loose": 1.6}.get(merge, 0.8)
    groups: list[list[dict[str, Any]]] = []
    for s in sentences:
        if groups and not solo(s):
            last = groups[-1][-1]
            if not solo(last) and last["pageIndex"] == s["pageIndex"] and last.get("box") and s.get("box"):
                lb, sb = last["box"], s["box"]
                line_h = min(lb["height"], sb["height"]) or 1
                gap = sb["y"] - (lb["y"] + lb["height"])
                h_gap = max(sb["x"] - (lb["x"] + lb["width"]), lb["x"] - (sb["x"] + sb["width"]))
                same_line = abs(sb["y"] - lb["y"]) < line_h * 0.5 and h_gap < line_h
                stacked = factor > 0 and gap < line_h * factor and h_gap < 0
                if same_line or stacked:
                    groups[-1].append(s)
                    continue
        groups.append([s])
    return groups


def plan_regions(project: dict[str, Any], ocr: dict[str, Any] | None, alignment: dict[str, Any] | None,
                 mapping: dict[str, Any] | None, custom_codes: dict[str, Any] | None,
                 custom_audio: dict[str, Any] | None, aux: dict[str, Any]) -> list[dict[str, Any]]:
    """返回区域列表 [{boxKey,pageIndex(1起始),box(OCR px),audio,repeat,priority,custom}]。"""
    mode = project.get("audioMode") or "single"
    alignment = alignment or {}
    manual = alignment.get("manualRanges") or {}
    excluded = set(alignment.get("excludedBoxKeys") or [])
    repeats = alignment.get("repeatCounts") or {}
    overrides = alignment.get("boxOverrides") or {}
    custom_entries = (custom_audio or {}).get("entries") or {}
    pad = float(aux["boxPadding"])
    page_sizes = {
        int(p["index"]): (float(p.get("width") or 0), float(p.get("height") or 0))
        for p in (ocr or {}).get("pages") or []
        if p.get("index") is not None
    }
    regions: list[dict[str, Any]] = []

    def add(key: str, page: int, box: dict[str, float] | None, audio: dict[str, Any] | None,
            priority: int = 1, custom: bool = False, apply_pad: bool | None = None) -> None:
        if key in excluded or not box or not page:
            return
        box = overrides.get(key) or box
        if key in custom_entries and custom_entries[key].get("fileName"):
            audio = {"sourceFile": custom_entries[key]["fileName"], "segments": _custom_crop(custom_entries[key])}
        elif key in manual:
            m = manual[key]
            audio = {"segments": _clean_segments([{"start": m.get("start", -1), "end": m.get("end", -1)}])}
        if not audio or not (audio.get("sourceFile") or audio.get("sourceFiles") or audio.get("segments")):
            return
        rep = max(1, min(9, int(repeats.get(key, 1) or 1)))
        should_pad = (not custom) if apply_pad is None else apply_pad
        page_idx = int(page)
        padded = _pad_in_page(box, pad, page_sizes.get(page_idx)) if should_pad else dict(box)
        regions.append({"boxKey": key, "pageIndex": page_idx, "box": padded,
                        "rawBox": dict(box), "audio": audio, "repeat": rep, "priority": priority, "custom": custom})

    sentences = (ocr or {}).get("sentences") or []

    def skey(s: dict[str, Any]) -> str:
        return f"p{s['pageIndex']}:s{s['sentenceIndex']}"

    # 编辑器的删框、改框、改音频都按句记 p<page>:s<i>，段落/整页区域键对不上：分组前剔除删掉的句子、
    # 换上改过的框；单独设过音频或设为入口的句子单独成段。否则这些编辑在导出时不生效
    kept = [{**s, "box": overrides[skey(s)]} if overrides.get(skey(s)) else s
            for s in sentences if skey(s) not in excluded]

    def solo(s: dict[str, Any]) -> bool:
        k = skey(s)
        return (k in manual or bool((custom_entries.get(k) or {}).get("fileName"))
                or int(repeats.get(k, 1) or 1) > 1 or aux.get("entryBoxKey") == k)

    times = {a["sentenceIndex"]: a for a in alignment.get("alignments") or []}

    def seg_of(s: dict[str, Any]) -> list[dict[str, float]]:
        a = times.get(s["sentenceIndex"])
        return _clean_segments([a]) if a else []

    if mode == "single":
        level = aux["level"]
        if level == "sentence":
            for s in sentences:
                add(f"p{s['pageIndex']}:s{s['sentenceIndex']}", s["pageIndex"], s.get("box"),
                    {"segments": seg_of(s)})
        elif level == "paragraph":
            for group in _paragraphs([s for s in kept if s.get("box")], aux["lineMerge"], solo):
                segs = _clean_segments([x for s in group for x in seg_of(s)])
                key = f"p{group[0]['pageIndex']}:s{group[0]['sentenceIndex']}" if len(group) == 1 \
                    else f"seg:{group[0]['sentenceIndex']}-{group[-1]['sentenceIndex']}"
                add(key, group[0]["pageIndex"], _union([s["box"] for s in group]), {"segments": segs})
        else:
            for p in (ocr or {}).get("pages") or []:
                ps = [s for s in kept if s["pageIndex"] == p["index"]]
                segs = _clean_segments([x for s in ps for x in seg_of(s)])
                box = {"x": 0, "y": 0, "width": p.get("width") or 0, "height": p.get("height") or 0}
                add(f"p{p['index']}:page", p["index"], box, {"segments": segs}, apply_pad=False)
    else:
        pages = {p["index"]: p for p in (ocr or {}).get("pages") or []}
        for e in (mapping or {}).get("entries") or []:
            page = e.get("pageIndex")
            if not page:
                continue
            box = e.get("box")
            if not box and page in pages:
                box = {"x": 0, "y": 0, "width": pages[page].get("width") or 0, "height": pages[page].get("height") or 0}
            key = f"p{page}:s{e['sentenceIndex']}" if mode == "tts" and e.get("sentenceIndex") is not None \
                else f"multi:{e['fileName']}"
            # multi 模式的框是手工放置/拉大的区域（或整页），不额外外扩；tts 仍是 OCR 句框，按 boxPadding 外扩
            add(key, page, box, {"sourceFile": e["fileName"], "segments": []}, apply_pad=(mode == "tts"))

    for r in (custom_codes or {}).get("regions") or []:
        page = r.get("pageIndex") or r.get("page")
        if r.get("id") is None or not page:
            continue
        box = {k: float(r.get(k) or 0) for k in ("x", "y", "width", "height")}
        base_audio = {"sourceFile": r["audioFileName"], "segments": []} if r.get("audioFileName") else None
        add(f"custom:{r['id']}", int(page), box, base_audio, priority=1, custom=True)
    _avoid_padding_overlap(regions)
    return regions


# 交集任一边不超过该值（OCR 像素，约 0.35mm）视为只是挨着，不算重叠。与前端 MIN_OVERLAP_PX 一致
MIN_OVERLAP_PX = 2


def _intersect(a: dict[str, float], b: dict[str, float]) -> dict[str, float] | None:
    """交集两边都超过 MIN_OVERLAP_PX 时返回交集，否则 None。"""
    x0, y0 = max(a["x"], b["x"]), max(a["y"], b["y"])
    x1 = min(a["x"] + a["width"], b["x"] + b["width"])
    y1 = min(a["y"] + a["height"], b["y"] + b["height"])
    if x1 - x0 > MIN_OVERLAP_PX and y1 - y0 > MIN_OVERLAP_PX:
        return {"x": x0, "y": y0, "width": x1 - x0, "height": y1 - y0}
    return None


def _touches(a: dict[str, float], b: dict[str, float]) -> bool:
    return (a["x"] < b["x"] + b["width"] and b["x"] < a["x"] + a["width"]
            and a["y"] < b["y"] + b["height"] and b["y"] < a["y"] + a["height"])


def _avoid_padding_overlap(regions: list[dict[str, Any]]) -> None:
    """点读面积外扩避让：原框彼此不重叠、只因外扩才相碰的两个同页区域，把相对的两边各缩到原框间隙的中点
    （上下左右都分开时取间隙大的那个方向）。只做收缩且全部以原框为准，与遍历顺序无关。
    原框本身就相交的留给 find_overlaps 报重叠。逐行对应前端 editorModel.avoidPaddingOverlap。"""
    padded = [dict(r["box"]) for r in regions]
    for i in range(len(regions)):
        for j in range(i + 1, len(regions)):
            a, b = regions[i], regions[j]
            if a["pageIndex"] != b["pageIndex"] or not _touches(padded[i], padded[j]) \
                    or _intersect(a["rawBox"], b["rawBox"]):
                continue
            ra, rb = a["rawBox"], b["rawBox"]
            gap_x = max(rb["x"] - (ra["x"] + ra["width"]), ra["x"] - (rb["x"] + rb["width"]))
            gap_y = max(rb["y"] - (ra["y"] + ra["height"]), ra["y"] - (rb["y"] + rb["height"]))
            if gap_x >= gap_y:
                # a 在左：a 的右边与 b 的左边相对；否则反之
                left, right = (a, b) if rb["x"] - (ra["x"] + ra["width"]) >= ra["x"] - (rb["x"] + rb["width"]) else (b, a)
                mid = (left["rawBox"]["x"] + left["rawBox"]["width"] + right["rawBox"]["x"]) / 2
                lbox, rbox = left["box"], right["box"]
                lbox["width"] = min(lbox["x"] + lbox["width"], mid) - lbox["x"]
                new_left = max(rbox["x"], mid)
                rbox["width"] = rbox["x"] + rbox["width"] - new_left
                rbox["x"] = new_left
            else:
                top, bottom = (a, b) if rb["y"] - (ra["y"] + ra["height"]) >= ra["y"] - (rb["y"] + rb["height"]) else (b, a)
                mid = (top["rawBox"]["y"] + top["rawBox"]["height"] + bottom["rawBox"]["y"]) / 2
                tb, bb = top["box"], bottom["box"]
                tb["height"] = min(tb["y"] + tb["height"], mid) - tb["y"]
                new_top = max(bb["y"], mid)
                bb["height"] = bb["y"] + bb["height"] - new_top
                bb["y"] = new_top


def find_overlaps(regions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """同页区域两两求交，返回 [{pageIndex, a, b, box}]，按页码、交集位置排序。"""
    out: list[dict[str, Any]] = []
    for i in range(len(regions)):
        for j in range(i + 1, len(regions)):
            a, b = regions[i], regions[j]
            if a["pageIndex"] != b["pageIndex"]:
                continue
            box = _intersect(a["box"], b["box"])
            if box:
                out.append({"pageIndex": a["pageIndex"], "a": a, "b": b, "box": box})
    return sorted(out, key=lambda c: (c["pageIndex"], c["box"]["y"], c["box"]["x"]))


def describe_overlaps(conflicts: list[dict[str, Any]], max_items: int = 5) -> str:
    """重叠报错文案，与前端 describeOverlaps 一致。"""
    def label(r: dict[str, Any]) -> str:
        return f"入口码 {r['code']}" if r.get("isEntry") else str(r["code"])

    items = [f"第 {c['pageIndex']} 页 {label(c['a'])} 与 {label(c['b'])}" for c in conflicts[:max_items]]
    more = f" 等 {len(conflicts)} 处" if len(conflicts) > max_items else ""
    return f"铺码区域重叠：{'、'.join(items)}{more}，请调整或删掉其中一个框"


def read_code_offsets(raw: Any) -> dict[str, int]:
    """alignment.codeOffsets：区域键 → 内容码偏移，只接受非负整数。"""
    out: dict[str, int] = {}
    if isinstance(raw, dict):
        for k, v in raw.items():
            if isinstance(v, bool) or not isinstance(v, (int, float)) or v < 0 or float(v) != int(v):
                continue
            out[str(k)] = int(v)
    return out


_SEG_KEY = re.compile(r"^seg:(\d+)-(\d+)$")
_SENT_KEY = re.compile(r"^p\d+:s(\d+)$")


def _key_sentence_range(key: str) -> tuple[int, int] | None:
    """区域键覆盖的句子区间：seg:<a>-<b> → (a,b)，p<page>:s<i> → (i,i)；整页、多音频、自定义区域没有。"""
    m = _SEG_KEY.match(key)
    if m:
        return int(m.group(1)), int(m.group(2))
    m = _SENT_KEY.match(key)
    if m:
        return int(m.group(1)), int(m.group(1))
    return None


def assign_codes(regions: list[dict[str, Any]], aux: dict[str, Any],
                 alignment: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """每个区域独占一个内容码（不按音频去重），码值 = contentStartCode + 偏移；普通区域先、自定义区域后，
    entryBoxKey 区域用入口码。偏移优先沿用 alignment.codeOffsets 里已持久化的值；没有的区域先找覆盖过
    同一句的失效旧键继承其偏移（段落删一句、拆并后仍用原码），再不然从最大偏移之后续编。删框不回收码值、
    也不重排其他区域，与前端 editorModel.planCodes 完全一致。"""
    offsets = read_code_offsets((alignment or {}).get("codeOffsets"))
    nxt = max(offsets.values(), default=-1) + 1
    limit = content_code_limit(aux)
    ordered = [r for r in regions if not r["custom"]] + [r for r in regions if r["custom"]]
    current = {r["boxKey"] for r in ordered}
    stale = [(_key_sentence_range(k), v) for k, v in offsets.items() if k not in current]
    # 当前区域已持久化的偏移，继承旧键时须避开，免得新区域抢走别人的码
    reserved = {offsets[r["boxKey"]] for r in ordered if r["boxKey"] in offsets}
    taken: set[int] = set()
    for r in ordered:
        if aux.get("entryBoxKey") and r["boxKey"] == aux["entryBoxKey"]:
            r["code"] = aux["entryCode"]
            r["isEntry"] = True
            continue
        key = audio_key(r["audio"], r["repeat"])
        if key is None:
            continue
        r["audioKey"] = key
        off = offsets.get(r["boxKey"])
        if off is not None and off in taken:
            off = None  # 持久化数据里偏移重复，后者改分
        if off is None:
            rng = _key_sentence_range(r["boxKey"])
            if rng:
                for s_rng, s_off in stale:
                    if not s_rng or s_rng[0] > rng[1] or rng[0] > s_rng[1] or s_off in reserved or s_off in taken:
                        continue
                    if off is None or s_off < off:
                        off = s_off
        if off is None:
            off = nxt
            nxt += 1
        taken.add(off)
        code = aux["contentStartCode"] + off
        if code > limit:
            raise ExportError(f"内容码超出上限 {limit}（{aux['dpi']} dpi），请减少区域后在编辑器点「重新编码」")
        r["code"] = code
    return [r for r in ordered if "code" in r]


# ---------------------------------------------------------------- 音频
class AudioSource:
    """按需解码项目内音频文件（16k mono int16）。"""

    def __init__(self, storage: Any, tmp: Path) -> None:
        self.storage = storage
        self.tmp = tmp
        self.cache: dict[str, np.ndarray] = {}

    def get(self, name: str) -> np.ndarray:
        if name not in self.cache:
            local = self.tmp / ("src-" + str(len(self.cache)) + Path(name).suffix)
            self.storage.download_to(name, local)
            self.cache[name] = audio_mod.decode_to_mono(local)
        return self.cache[name]


def render_clip(src: AudioSource, audio: dict[str, Any], repeat: int, main_audio: str = "audio.wav") -> np.ndarray:
    rate = audio_mod.TARGET_RATE
    if audio.get("sourceFile") or audio.get("sourceFiles"):
        files = [audio["sourceFile"]] if audio.get("sourceFile") else audio["sourceFiles"]
        parts = []
        for f in files:
            data = src.get(f)
            if audio.get("segments"):
                data = audio_mod.cut_segments(data, rate, audio["segments"])
            parts.append(data)
        clip = np.concatenate(parts) if parts else np.zeros(0, dtype=np.int16)
        if repeat > 1:
            clip = audio_mod.cut_segments(clip, rate, [{"start": 0, "end": len(clip) / rate}], repeat)
        return clip
    return audio_mod.cut_segments(src.get(main_audio), rate, audio["segments"], repeat)


# ---------------------------------------------------------------- PDF
def _layout(src_page: Any, paper_pt: tuple[float, float]) -> tuple[float, float, float]:
    cw, ch = src_page.rect.width, src_page.rect.height
    pw, ph = paper_pt
    scale = min(1.0, pw / cw, ph / ch)
    return scale, (pw - cw * scale) / 2, (ph - ch * scale) / 2


def _entry_rect(aux: dict[str, Any], paper_pt: tuple[float, float], src_pt: tuple[float, float],
                layout: tuple[float, float, float]) -> Any:
    """入口码贴纸矩形（点码区域）。entryRect 为前端贴纸外框 {x,y,w,h}（相对源页宽高的
    比例，已在 normalize_aux 归一化）：外框左上角按 _layout 的 scale/偏移映射到纸张 pt，
    外框边长按比例×源页尺寸×scale 计算（w/h<=0 时取 entrySizeMm×1.18），点码矩形为
    外框内居中、边长 entrySizeMm（有比例时取 min(外框宽,外框高)/1.18）的正方形，
    越出纸张时整体平移回页面内（不裁剪）。entryRect 为空时按 entryCorner 离纸边 8mm 放置。"""
    import pymupdf

    size = aux["entrySizeMm"] * MM
    pw, ph = paper_pt
    er = aux.get("entryRect")
    if isinstance(er, dict):
        scale, ox, oy = layout
        cw, ch = src_pt
        w, h = float(er.get("w") or 0), float(er.get("h") or 0)
        if w > 0 and h > 0:  # 旧数据：外框宽高占源页比例
            fw, fh = w * cw * scale, h * ch * scale
            side = min(fw, fh) / 1.18
        else:
            fw = fh = aux["entrySizeMm"] * 1.18 * MM
            side = size
        x0 = ox + float(er.get("x") or 0) * cw * scale
        y0 = oy + float(er.get("y") or 0) * ch * scale
        rect = pymupdf.Rect(x0 + (fw - side) / 2, y0 + (fh - side) / 2,
                            x0 + (fw + side) / 2, y0 + (fh + side) / 2)
        # 平移（不裁剪）到纸张页面内（矩形比页面还大的极端数据贴左/上边）
        dx = -rect.x0 if rect.x0 < 0 else (pw - rect.x1 if rect.x1 > pw else 0.0)
        dy = -rect.y0 if rect.y0 < 0 else (ph - rect.y1 if rect.y1 > ph else 0.0)
        return pymupdf.Rect(rect.x0 + dx, rect.y0 + dy, rect.x1 + dx, rect.y1 + dy)
    margin = ENTRY_MARGIN_MM * MM
    corner = aux.get("entryCorner") or "tr"
    x0 = margin if corner in ("tl", "bl") else pw - margin - size
    y0 = margin if corner in ("tl", "tr") else ph - margin - size
    return pymupdf.Rect(x0, y0, x0 + size, y0 + size)


def _cover_entry_rect(aux: dict[str, Any], paper_pt: tuple[float, float]) -> Any:
    """入口页（entryPlacement=cover）上的点码矩形：边长按入口页实际纸张夹取，纸张居中。"""
    import pymupdf

    max_mm = _entry_page_max_for_mm(paper_pt[0] / MM, paper_pt[1] / MM)
    size = max(12.0, min(max_mm, float(aux["entryPageSizeMm"]))) * MM
    pw, ph = paper_pt
    x0, y0 = (pw - size) / 2, (ph - size) / 2
    return pymupdf.Rect(x0, y0, x0 + size, y0 + size)


def _draw_entry_sticker(cp: Any, dp: Any, er: Any, aux: dict[str, Any]) -> None:
    """内容页画贴纸边框与 ENTRY 标注，码点层铺入口码点阵（integrated 时 cp 与 dp 是同一页）。"""
    import pymupdf

    cp.draw_rect(er, color=(0.9, 0.3, 0.2), width=1.2)
    cp.insert_textbox(pymupdf.Rect(er.x0, er.y1 + 1, er.x1 + 30, er.y1 + 14),
                      f"ENTRY {aux['entryCode']}", fontsize=7, color=(0.9, 0.3, 0.2))
    oid.draw_dots(dp, er, aux["entryCode"], aux)


def _draw_content(page: Any, source: Any, page_index: int, rect: Any, remove_black: bool) -> None:
    if not remove_black:
        page.show_pdf_page(rect, source, page_index)
        return
    import pymupdf
    from PIL import Image

    # 内容层去黑后再叠加独立黑色码点。CMY 保留深色视觉，K 通道恒为 0。
    source_page = source[page_index]
    width = math.ceil(source_page.rect.width * 300 / 72)
    height = math.ceil(source_page.rect.height * 300 / 72)
    if width * height > 60_000_000:
        raise ExportError("内容页过大，无法在 300 DPI 下去黑，请先裁切或缩小源 PDF")
    pix = source_page.get_pixmap(dpi=300, colorspace=pymupdf.csRGB, alpha=False)
    rgb = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, 3)
    cmyk = np.zeros((pix.height, pix.width, 4), dtype=np.uint8)
    cmyk[..., :3] = 255 - rgb
    buf = io.BytesIO()
    Image.fromarray(cmyk, "CMYK").save(buf, "JPEG", quality=95)
    page.insert_image(rect, stream=buf.getvalue(), keep_proportion=False)


def build_pdfs(pdf_bytes: bytes, ocr: dict[str, Any] | None, regions: list[dict[str, Any]],
               aux: dict[str, Any], with_entry_sticker: bool) -> dict[str, bytes]:
    """返回 {"content": bytes, "codes": bytes?}。integrated 只返回 content（含码点）。
    with_entry_sticker 且 entryPlacement=cover 时，在全部内容页之前插入一张只有入口码的入口页（不编页码）。
    paper=original 时每页按原 PDF 对应页尺寸输出（独立入口页按第 1 页尺寸），零缩放且不受 orientation 影响。"""
    import pymupdf

    original = aux["paper"] == "original"
    fixed_paper_pt: tuple[float, float] | None = None
    if not original:
        paper_mm = paper_size_mm(aux)
        fixed_paper_pt = (paper_mm[0] * MM, paper_mm[1] * MM)
    separate = aux["printMode"] == "separate"
    cover = with_entry_sticker and aux["entryPlacement"] == "cover"
    src = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    content = pymupdf.open()
    codes = pymupdf.open() if separate else None
    ocr_pages = {p["index"]: p for p in (ocr or {}).get("pages") or []}
    try:
        if cover:
            if original and len(src) > 0:
                cover_pt = (float(src[0].rect.width), float(src[0].rect.height))
            else:
                cover_pt = fixed_paper_pt or (PAPERS_MM["A4"][0] * MM, PAPERS_MM["A4"][1] * MM)
            cp = content.new_page(width=cover_pt[0], height=cover_pt[1])
            dp = codes.new_page(width=cover_pt[0], height=cover_pt[1]) if separate else cp
            _draw_entry_sticker(cp, dp, _cover_entry_rect(aux, cover_pt), aux)
        for i, sp in enumerate(src):
            page_no = i + 1
            page_pt = (float(sp.rect.width), float(sp.rect.height)) if original else fixed_paper_pt
            assert page_pt is not None
            scale, ox, oy = _layout(sp, page_pt)
            # OCR px → 源 pt：分轴换算 px * (源页宽/高 pt / OCR 宽/高 px)，缺省 /2
            op = ocr_pages.get(page_no) or {}
            kx = (sp.rect.width / op["width"]) if op.get("width") else 0.5
            ky = (sp.rect.height / op["height"]) if op.get("height") else kx

            def to_pt(b: dict[str, float], kx=kx, ky=ky, scale=scale, ox=ox, oy=oy) -> Any:
                return pymupdf.Rect(ox + b["x"] * kx * scale, oy + b["y"] * ky * scale,
                                    ox + (b["x"] + b["width"]) * kx * scale,
                                    oy + (b["y"] + b["height"]) * ky * scale)

            cp = content.new_page(width=page_pt[0], height=page_pt[1])
            src_rect = pymupdf.Rect(ox, oy, ox + sp.rect.width * scale, oy + sp.rect.height * scale)
            _draw_content(cp, src, i, src_rect, aux["removeBlack"] == "remove")
            dp = codes.new_page(width=page_pt[0], height=page_pt[1]) if separate else cp
            # 内容码点严格裁剪在源页内容区域（src_rect）内，不溢到目标纸张的白边
            content_rect = src_rect & pymupdf.Rect(0, 0, page_pt[0], page_pt[1])
            for r in sorted((r for r in regions if r["pageIndex"] == page_no), key=lambda r: r["priority"]):
                rect = to_pt(r["box"]) & content_rect
                if rect.is_empty:
                    continue
                value = r["code"] if r.get("isEntry") else r["code"] - 25000
                oid.draw_dots(dp, rect, value, aux)
            if with_entry_sticker and not cover and page_no == 1:
                er = _entry_rect(aux, page_pt, (sp.rect.width, sp.rect.height), (scale, ox, oy))
                if not er.is_empty:
                    _draw_entry_sticker(cp, dp, er, aux)
            if aux.get("bindingPageNumbers"):
                cp.insert_textbox(pymupdf.Rect(0, page_pt[1] - 22, page_pt[0], page_pt[1] - 8),
                                  str(page_no), fontsize=9, align=1, color=(0.3, 0.3, 0.3))
        out = {"content": content.tobytes(garbage=3, deflate=True)}
        if codes is not None:
            out["codes"] = codes.tobytes(garbage=3, deflate=True)
        return out
    finally:
        src.close()
        content.close()
        if codes is not None:
            codes.close()


README = """阅芽绘本点读导出包
====================================

内容：
  {pdf_names}
  {nob_name}   小蝌蚪 NOB V3 点读文件
  1/<code>.mp3   内容音频，文件名为内容码（{code_range}）
  {cover_line}
  codes.json     区域 → 码 → 音频 对照表

设置：dpi={dpi} 点大小={dot} 纸张={paper} 打印方式={mode} 层级={level}

重要说明：
  * 解压 ZIP 后，将 .nob 按对应小蝌蚪型号的说明导入；不要把 ZIP、PDF 或散装 MP3 当作点读文件。
    具体存储目录/配套软件依型号而异，本包未进行实体设备验收。
  * 先点入口码选择本书，再点内容区域；避免同时导入入口码相同的其他书籍。
  * 码点层使用已恢复的 OID 码表；具体点读笔型号与打印条件尚待实机验收。
  * removeBlack=remove 时，内容层以 300 DPI 转为 CMYK 且 K=0；码点保持独立物理精度。
  * PDF 必须按实际尺寸（100%）打印，禁止适合页面或多页拼版缩放。
{extra}"""


def run_export(storage: Any, project: dict[str, Any], export_id: str, export_type: str, tmp: Path,
               progress: Callable[[int], None] | None = None) -> dict[str, Any]:
    """执行导出并上传，返回 {fileKey, codeCount, regionCount}。"""
    prog = progress or (lambda _p: None)
    if export_type not in ("oid_zip", "pdf"):
        raise ExportError(f"不支持的导出类型：{export_type}")
    aux = normalize_aux(storage.read_json("aux-code.json"))
    if aux.get("imageCode") != "off":
        raise ExportError("图片自动铺码尚未支持，请关闭插图辅码，或使用手动铺码区域后再导出")
    ocr = storage.read_json("book-ocr-reviewed.json") or storage.read_json("book-ocr.json")
    mode = project.get("audioMode") or "single"
    alignment = storage.read_json("book-alignment.json")
    mapping = storage.read_json("book-audio-mapping.json")
    custom_codes = storage.read_json("book-custom-codes.json")
    custom_audio = storage.read_json("book-custom-audio.json")
    if mode == "single" and not alignment:
        raise ExportError("缺少 book-alignment.json，请先完成对齐")
    regions = plan_regions(project, ocr, alignment, mapping, custom_codes, custom_audio, aux)
    regions = assign_codes(regions, aux, alignment)
    if not regions:
        raise ExportError("没有可导出的点读区域（无已对齐句子、音频映射或自定义音频）")
    # 重叠处会印上两套码点、点读笔读不出，不产出这种包；编辑器用同一规则预先标红并禁用导出
    overlaps = find_overlaps(regions)
    if overlaps:
        raise ExportError(describe_overlaps(overlaps))
    code_count = len({r["code"] for r in regions if not r.get("isEntry")})
    prog(10)
    entry_region = next((r for r in regions if r.get("isEntry")), None)
    pdf_bytes = storage.read_bytes(project.get("sourceFileKey") or "book.pdf")
    pdfs = build_pdfs(pdf_bytes, ocr, regions, aux, with_entry_sticker=entry_region is None)
    prog(40)
    title = "".join(c for c in (project.get("title") or "book") if c not in '\\/:*?"<>|').strip() or "book"
    pdf_names = {"content": f"{title}.pdf", "codes": f"{title}-码点层.pdf"}
    if export_type == "pdf":
        if "codes" in pdfs:
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
                for k, data in pdfs.items():
                    z.writestr(pdf_names[k], data)
            key = storage.write_bytes(f"exports/{export_id}.zip", buf.getvalue(), "application/zip")
        else:
            key = storage.write_bytes(f"exports/{export_id}.pdf", pdfs["content"], "application/pdf")
        prog(100)
        return {"fileKey": key, "codeCount": code_count, "regionCount": len(regions)}

    src = AudioSource(storage, tmp)
    zip_path = tmp / f"{export_id}.zip"
    table = []
    by_code: dict[int, dict[str, Any]] = {}
    for r in regions:
        if not r.get("isEntry"):
            by_code.setdefault(r["code"], r)
        table.append({"boxKey": r["boxKey"], "pageIndex": r["pageIndex"], "code": r["code"],
                      "audioKey": r.get("audioKey"), "entry": bool(r.get("isEntry"))})
    rate = audio_mod.TARGET_RATE
    written = 0
    # 码值不再按音频去重，几个区域可能放同一段音频：按音频键缓存已编码的 mp3，直接复制一份不重复剪辑编码
    encoded: dict[str, Path] = {}
    nob_audio: dict[int, bytes] = {}
    cover_audio: bytes | None = None
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
        for k, data in pdfs.items():
            z.writestr(pdf_names[k], data)
        for n, (code, r) in enumerate(sorted(by_code.items())):
            akey = r.get("audioKey") or f"code:{code}"
            if akey not in encoded:
                clip = render_clip(src, r["audio"], r["repeat"])
                if len(clip) < rate * MIN_SEGMENT:
                    raise ExportError(f"内容码 {code} 的音频剪辑结果为空，请检查音频和时间范围")
                mp3 = tmp / f"{code}.mp3"
                audio_mod.encode_mp3(clip, rate, mp3)
                encoded[akey] = mp3
            nob_audio[code] = encoded[akey].read_bytes()
            z.writestr(f"1/{code}.mp3", nob_audio[code])
            written += 1
            prog(40 + int(50 * (n + 1) / max(1, len(by_code))))
        cover = False
        if entry_region is not None:
            clip = render_clip(src, entry_region["audio"], entry_region["repeat"])
            if len(clip) < rate * MIN_SEGMENT:
                raise ExportError(f"入口码 {aux['entryCode']} 的音频剪辑结果为空，请检查音频和时间范围")
            mp3 = tmp / "cover.mp3"
            audio_mod.encode_mp3(clip, rate, mp3)
            cover_audio = mp3.read_bytes()
            z.writestr("cover.mp3", cover_audio)
            cover = True
        if written == 0:
            raise ExportError("所有区域音频剪辑结果为空")
        codes_used = sorted(by_code)
        padding_codes = [code for code in range(codes_used[0], codes_used[-1] + 1) if code not in nob_audio]
        if padding_codes or cover_audio is None:
            silent = tmp / "silence.mp3"
            audio_mod.encode_mp3(np.zeros(rate // 4, dtype=np.int16), rate, silent)
            silence = silent.read_bytes()
            for code in padding_codes:
                nob_audio[code] = silence
                z.writestr(f"1/{code}.mp3", silence)
            if cover_audio is None:
                cover_audio = silence
                z.writestr("cover.mp3", cover_audio)
        from . import nob

        nob_name = nob.nob_filename(title, aux["entryCode"])
        nob_bytes = nob.build_nob(title, aux["entryCode"], nob_audio, cover_audio)
        nob.validate_nob(nob_bytes)
        z.writestr(nob_name, nob_bytes)
        z.writestr("codes.json", json.dumps({"entryCode": aux["entryCode"], "regions": table,
                                            "nobFile": nob_name, "silentPaddingCodes": padding_codes,
                                            "silentEntry": not cover, "hardwareVerified": False},
                                           ensure_ascii=False, indent=1))
        z.writestr("readme.txt", README.format(
            nob_name=nob_name,
            pdf_names="\n  ".join(pdf_names[k] for k in pdfs),
            code_range=f"{codes_used[0]}–{codes_used[-1]}" if codes_used else "无",
            cover_line="cover.mp3      入口音频" if cover else "cover.mp3      静音入口（未指定入口音频，点击后只选书）",
            dpi=aux["dpi"], dot=aux["dotSize"],
            paper="original" if aux["paper"] == "original" else f"{aux['paper']} {aux['orientation']}",
            mode=aux["printMode"], level=aux["level"],
            extra=f"  * 入口码 {aux['entryCode']}"
                  + ("（单独一页，位于内容页之前，不计入页码）" if entry_region is None and aux["entryPlacement"] == "cover" else "")
                  + (f"\n  * 为保持已有码值，空号码 {', '.join(map(str, padding_codes))} 以静音补齐；不新增铺码区域。" if padding_codes else "")
                  + "\n"))
    key = storage.upload_from(f"exports/{export_id}.zip", zip_path, "application/zip")
    prog(100)
    return {"fileKey": key, "codeCount": code_count, "regionCount": len(regions), "audioCount": written}
