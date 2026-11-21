"""入口码贴纸自定义位置（entryRect）单元测试（不依赖 server/OSS）。运行：cd yueya-worker && python -m pytest -q tests"""
from __future__ import annotations

import pymupdf

from worker import export

PAPER = (210 * export.MM, 297 * export.MM)  # A4 纸张 pt


def _aux(entry_rect):
    return export.normalize_aux({"entryRect": entry_rect, "entrySizeMm": 25})


def test_normalize_entry_rect():
    # dict → float 的 {x,y,w,h}：越界夹到 [0,1]，非法值取 0
    r = export.normalize_aux({"entryRect": {"x": -0.2, "y": 1.5, "w": "0.3", "h": "abc"}})["entryRect"]
    assert r == {"x": 0.0, "y": 1.0, "w": 0.3, "h": 0.0}
    # 缺键取 0；NaN/inf 非法
    r = export.normalize_aux({"entryRect": {"x": float("nan"), "w": float("inf")}})["entryRect"]
    assert r == {"x": 0.0, "y": 0.0, "w": 0.0, "h": 0.0}
    # 不是 dict 一律为 None
    for v in (None, [0.1, 0.2, 0.3, 0.4], "0.5", 5):
        assert export.normalize_aux({"entryRect": v})["entryRect"] is None


def test_entry_rect_center_mapping():
    # x=0.5,y=0.5：外框左上角落在页面中部，点码正方形居中于外框内
    aux = _aux({"x": 0.5, "y": 0.5, "w": 0, "h": 0})
    r = export._entry_rect(aux, PAPER, PAPER, (1.0, 0.0, 0.0))  # 源页=纸张 → scale=1、无偏移
    frame = 25 * 1.18 * export.MM
    side = 25 * export.MM
    assert abs(r.x0 - (0.5 * PAPER[0] + (frame - side) / 2)) < 1e-6
    assert abs(r.y0 - (0.5 * PAPER[1] + (frame - side) / 2)) < 1e-6
    assert abs(r.width - side) < 1e-6 and abs(r.height - side) < 1e-6
    # 外框中心 = 页面中心 + frame/2，即页面中部附近
    assert abs((r.x0 + r.x1) / 2 - (0.5 * PAPER[0] + frame / 2)) < 1e-6


def test_entry_rect_uses_layout_scale():
    # 源页为 2 倍 A4 → scale=0.5、无偏移：位置按映射后的纸张 pt 计算
    aux = _aux({"x": 0.5, "y": 0.5, "w": 0, "h": 0})
    r = export._entry_rect(aux, PAPER, (2 * PAPER[0], 2 * PAPER[1]), (0.5, 0.0, 0.0))
    frame = 25 * 1.18 * export.MM
    assert abs(r.x0 - (0.5 * PAPER[0] + (frame - 25 * export.MM) / 2)) < 1e-6
    assert abs(r.y0 - (0.5 * PAPER[1] + (frame - 25 * export.MM) / 2)) < 1e-6


def test_entry_rect_ratio_frame():
    # 旧数据 w/h>0：外框按比例×源页尺寸×scale，点码为外框内居中、边长 min(外框宽,外框高)/1.18
    aux = _aux({"x": 0.0, "y": 0.0, "w": 0.5, "h": 0.4})
    r = export._entry_rect(aux, PAPER, PAPER, (1.0, 0.0, 0.0))
    fw, fh = 0.5 * PAPER[0], 0.4 * PAPER[1]
    side = min(fw, fh) / 1.18
    assert abs(r.x0 - (fw - side) / 2) < 1e-6  # 外框左上角在 (0,0)，点码内居中
    assert abs(r.y0 - (fh - side) / 2) < 1e-6
    assert abs(r.width - side) < 1e-6 and abs(r.height - side) < 1e-6


def test_entry_rect_size_from_entry_size_mm():
    # w=h=0：尺寸由 entrySizeMm 决定（点码边长 25mm、外框 25×1.18mm）
    aux = _aux({"x": 0.1, "y": 0.1, "w": 0, "h": 0})
    r = export._entry_rect(aux, PAPER, PAPER, (1.0, 0.0, 0.0))
    assert abs(r.width - 25 * export.MM) < 1e-6 and abs(r.height - 25 * export.MM) < 1e-6
    frame = 25 * 1.18 * export.MM
    assert abs((r.x0 + r.x1) / 2 - (0.1 * PAPER[0] + frame / 2)) < 1e-6


def test_entry_rect_shifted_into_page():
    # 越界（x=1,y=1）：整体平移回页面内（贴右/下边），而不是裁剪
    aux = _aux({"x": 1.0, "y": 1.0, "w": 0, "h": 0})
    r = export._entry_rect(aux, PAPER, PAPER, (1.0, 0.0, 0.0))
    assert r.x0 >= -1e-9 and r.y0 >= -1e-9
    assert abs(r.x1 - PAPER[0]) < 1e-6 and abs(r.y1 - PAPER[1]) < 1e-6
    assert abs(r.width - 25 * export.MM) < 1e-6  # 尺寸不变，只平移
    # 带偏移（scale<1 时 ox/oy>0）同样平移回页面内
    layout = (0.5, 10.0, 20.0)
    r = export._entry_rect(aux, PAPER, (2 * PAPER[0], 2 * PAPER[1]), layout)
    assert r.x0 >= -1e-9 and r.y0 >= -1e-9 and r.x1 <= PAPER[0] + 1e-9 and r.y1 <= PAPER[1] + 1e-9


def test_entry_rect_corner_fallback():
    # entryRect=None：按 entryCorner 离纸边 8mm 放置（原逻辑不变）
    aux = _aux(None)
    m, s = 8 * export.MM, 25 * export.MM
    r = export._entry_rect(aux, PAPER, PAPER, (1.0, 0.0, 0.0))
    assert abs(r.x0 - (PAPER[0] - m - s)) < 1e-6 and abs(r.y0 - m) < 1e-6  # 默认 tr
    for corner, x0, y0 in (("tl", m, m), ("bl", m, PAPER[1] - m - s), ("br", PAPER[0] - m - s, PAPER[1] - m - s)):
        aux["entryCorner"] = corner
        r = export._entry_rect(aux, PAPER, PAPER, (1.0, 0.0, 0.0))
        assert abs(r.x0 - x0) < 1e-6 and abs(r.y0 - y0) < 1e-6


def test_normalize_entry_placement_and_page_size():
    # entryPlacement 只接受 first/cover；已取消的 all 和其他非法值都回退 first
    assert export.normalize_aux({"entryPlacement": "cover"})["entryPlacement"] == "cover"
    assert export.normalize_aux({"entryPlacement": "all"})["entryPlacement"] == "first"
    assert export.normalize_aux({"entryPlacement": "bogus"})["entryPlacement"] == "first"
    # 入口页点码边长：默认铺满，上限 = floor((纸张短边-16)/1.18)，保证贴纸外框不出纸；A4 为 164
    assert export.normalize_aux({})["entryPageSizeMm"] == 164.0
    assert export.normalize_aux({"paper": "A5"})["entryPageSizeMm"] == 111.0
    assert export.normalize_aux({"entryPageSizeMm": 5})["entryPageSizeMm"] == 12.0
    assert export.normalize_aux({"entryPageSizeMm": 999})["entryPageSizeMm"] == 164.0
    # A5 竖版短边 148 → (148-16)/1.18 → 111；自定义纸张最窄 30mm → (30-16)/1.18=11，托底 12（paper_size_mm 已把更窄的值夹到 30）
    assert export.normalize_aux({"entryPageSizeMm": 999, "paper": "A5"})["entryPageSizeMm"] == 111.0
    assert export.normalize_aux({"entryPageSizeMm": 50, "paper": "custom", "customPaperMm": {"w": 30, "h": 300}})["entryPageSizeMm"] == 12.0
    assert export.normalize_aux({"entryPageSizeMm": 50, "paper": "custom", "customPaperMm": {"w": 20, "h": 300}})["entryPageSizeMm"] == 12.0
    # 外框 = 点码 × 1.18，A4 竖版上限 164 的外框约 193.5mm，落在 210-16 之内
    assert 164.0 * export.ENTRY_FRAME_RATIO <= 210 - 2 * export.ENTRY_MARGIN_MM


def test_cover_entry_rect_centered():
    aux = export.normalize_aux({"entryPlacement": "cover", "entryPageSizeMm": 80})
    r = export._cover_entry_rect(aux, PAPER)
    side = 80 * export.MM
    assert abs(r.width - side) < 1e-6 and abs(r.height - side) < 1e-6
    assert abs((r.x0 + r.x1) / 2 - PAPER[0] / 2) < 1e-6
    assert abs((r.y0 + r.y1) / 2 - PAPER[1] / 2) < 1e-6


def _two_page_pdf() -> bytes:
    src = pymupdf.open()
    src.new_page(width=595, height=842).insert_text((72, 100), "page one")
    src.new_page(width=595, height=842).insert_text((72, 100), "page two")
    data = src.tobytes()
    src.close()
    return data


def test_build_pdfs_cover_adds_entry_page():
    # cover：内容 PDF 多出一页入口页在最前，贴纸只画在入口页，原第 1 页不再有贴纸
    aux = export.normalize_aux({"entryPlacement": "cover", "entryPageSizeMm": 80})
    out = export.build_pdfs(_two_page_pdf(), None, [], aux, with_entry_sticker=True)
    doc = pymupdf.open(stream=out["content"], filetype="pdf")
    assert doc.page_count == 3
    cover, first = doc[0], doc[1]
    # 入口页：有边框、ENTRY 文本、点码图片，无页码；内容页：无贴纸边框、页码仍从 1 起
    cover_lines = [ln for ln in cover.get_text().splitlines() if ln.strip()]
    first_lines = [ln for ln in first.get_text().splitlines() if ln.strip()]
    assert cover.get_drawings() and cover.get_images()
    assert "ENTRY 56001" in cover_lines and "1" not in cover_lines
    assert not first.get_drawings() and not any(ln.startswith("ENTRY") for ln in first_lines)
    assert "page one" in first_lines and "1" in first_lines
    # 入口页点码居中、边长 80mm
    img_rect = cover.get_image_rects(cover.get_images()[0][0])[0]
    assert abs(img_rect.width - 80 * export.MM) < 1 and abs((img_rect.x0 + img_rect.x1) / 2 - PAPER[0] / 2) < 1
    doc.close()


def test_build_pdfs_cover_separate_mode_adds_codes_page():
    # 图码分离：码点层也多出一页，与内容层页数一致
    aux = export.normalize_aux({"entryPlacement": "cover", "printMode": "separate"})
    out = export.build_pdfs(_two_page_pdf(), None, [], aux, with_entry_sticker=True)
    content = pymupdf.open(stream=out["content"], filetype="pdf")
    codes = pymupdf.open(stream=out["codes"], filetype="pdf")
    assert content.page_count == codes.page_count == 3
    assert codes[0].get_images()  # 入口页码点在码点层
    assert not content[0].get_images()  # 内容层入口页只有边框与文字
    content.close()
    codes.close()


def test_build_pdfs_cover_ignored_when_entry_box_set():
    # 指定了入口区域（with_entry_sticker=False）时不加入口页，页数不变
    aux = export.normalize_aux({"entryPlacement": "cover"})
    out = export.build_pdfs(_two_page_pdf(), None, [], aux, with_entry_sticker=False)
    doc = pymupdf.open(stream=out["content"], filetype="pdf")
    assert doc.page_count == 2
    doc.close()


def test_build_pdfs_first_placement_unchanged():
    # 回归：首页仍只在第 1 页贴贴纸、页数不变
    aux = export.normalize_aux({"entryPlacement": "first"})
    out = export.build_pdfs(_two_page_pdf(), None, [], aux, with_entry_sticker=True)
    doc = pymupdf.open(stream=out["content"], filetype="pdf")
    assert doc.page_count == 2
    assert doc[0].get_drawings() and not doc[1].get_drawings()
    doc.close()


def test_build_pdfs_legacy_all_behaves_as_first():
    # 旧数据里的 all（每页都铺）已取消：只有第 1 页贴贴纸
    aux = export.normalize_aux({"entryPlacement": "all"})
    out = export.build_pdfs(_two_page_pdf(), None, [], aux, with_entry_sticker=True)
    doc = pymupdf.open(stream=out["content"], filetype="pdf")
    assert doc.page_count == 2
    assert doc[0].get_drawings() and not doc[1].get_drawings()
    doc.close()


def test_build_pdfs_with_entry_rect():
    # 端到端冒烟：build_pdfs 用 entryRect 正常出 PDF，点码矩形落在页面内
    src = pymupdf.open()
    src.new_page(width=595, height=842).insert_text((72, 100), "hello")
    pdf_bytes = src.tobytes()
    src.close()
    aux = _aux({"x": 0.9, "y": 0.9, "w": 0, "h": 0})  # 靠右下角，触发平移
    out = export.build_pdfs(pdf_bytes, None, [], aux, with_entry_sticker=True)
    assert out["content"]
    doc = pymupdf.open(stream=out["content"], filetype="pdf")
    assert doc.page_count == 1
    page = doc[0]
    drawings = page.get_drawings()
    assert drawings  # 贴纸边框已绘制
    rect = pymupdf.Rect(page.rect)
    assert all(d["rect"].x0 >= -1 and d["rect"].y0 >= -1 for d in drawings)
    assert all(d["rect"].x1 <= rect.x1 + 1 and d["rect"].y1 <= rect.y1 + 1 for d in drawings)
    doc.close()


def test_original_paper_normalize_and_size():
    # original 纸张合法，非法纸张回退 A4
    assert export.normalize_aux({"paper": "original"})["paper"] == "original"
    assert export.normalize_aux({"paper": "letter"})["paper"] == "A4"
    # paper=original 且未知原书尺寸时，保留较大 entryPageSizeMm（不超过 400），避免大书被按 A4 误裁
    assert export.normalize_aux({"paper": "original", "entryPageSizeMm": 220})["entryPageSizeMm"] == 220.0
    assert export.normalize_aux({"paper": "original", "entryPageSizeMm": 999})["entryPageSizeMm"] == 400.0
    # 提供原书尺寸时精确按短边夹取，且不受 orientation 影响（横版原书即使 orientation=portrait 也保留宽>高）
    aux = export.normalize_aux({"paper": "original", "orientation": "portrait", "entryPageSizeMm": 999}, original_mm=(260, 180))
    assert export.paper_size_mm(aux, original_mm=(260, 180)) == (260.0, 180.0)
    # floor((180 - 16) / 1.18) = 138
    assert aux["entryPageSizeMm"] == 138.0


def test_build_pdfs_original_paper_keeps_each_page_size():
    # 混合尺寸源 PDF：第 1 页 260×180mm 横版，第 2 页 150×150mm 方形
    w1, h1 = 260 * export.MM, 180 * export.MM
    w2, h2 = 150 * export.MM, 150 * export.MM
    src = pymupdf.open()
    src.new_page(width=w1, height=h1).insert_text((40, 60), "landscape page")
    src.new_page(width=w2, height=h2).insert_text((40, 60), "square page")
    pdf_bytes = src.tobytes()
    src.close()

    # 即使 orientation=portrait，也按原 PDF 各页尺寸与方向输出；图码分离同样一致
    aux = export.normalize_aux({"paper": "original", "orientation": "portrait", "printMode": "separate", "entryPlacement": "cover"})
    out = export.build_pdfs(pdf_bytes, None, [], aux, with_entry_sticker=True)
    content = pymupdf.open(stream=out["content"], filetype="pdf")
    codes = pymupdf.open(stream=out["codes"], filetype="pdf")
    assert content.page_count == codes.page_count == 3
    # 入口页沿用第 1 页尺寸，内容页 1/2 各自保留原尺寸
    for doc in (content, codes):
        assert abs(doc[0].rect.width - w1) < 0.5 and abs(doc[0].rect.height - h1) < 0.5
        assert abs(doc[1].rect.width - w1) < 0.5 and abs(doc[1].rect.height - h1) < 0.5
        assert abs(doc[2].rect.width - w2) < 0.5 and abs(doc[2].rect.height - h2) < 0.5
    # 入口页默认铺满：按第 1 页短边 180mm 夹取为 138mm 并居中（oid.draw_dots 可能分带插图，求并集）
    img_rect = pymupdf.Rect()
    for img in codes[0].get_images():
        img_rect |= codes[0].get_image_rects(img[0])[0]
    assert abs(img_rect.width - 138 * export.MM) < 1 and abs(img_rect.height - 138 * export.MM) < 1
    assert abs((img_rect.x0 + img_rect.x1) / 2 - w1 / 2) < 1
    assert abs((img_rect.y0 + img_rect.y1) / 2 - h1 / 2) < 1
    content.close()
    codes.close()


def test_build_pdfs_original_paper_large_cover_not_clipped_to_a4():
    # 300×300mm 大尺寸原版书，用户设置入口页点码 220mm（超过 A4 的 164mm），导出应完整保留 220mm
    side_pt = 300 * export.MM
    src = pymupdf.open()
    src.new_page(width=side_pt, height=side_pt).insert_text((40, 60), "big page")
    pdf_bytes = src.tobytes()
    src.close()

    aux = export.normalize_aux({"paper": "original", "entryPlacement": "cover", "entryPageSizeMm": 220})
    out = export.build_pdfs(pdf_bytes, None, [], aux, with_entry_sticker=True)
    doc = pymupdf.open(stream=out["content"], filetype="pdf")
    assert doc.page_count == 2
    assert abs(doc[0].rect.width - side_pt) < 0.5 and abs(doc[0].rect.height - side_pt) < 0.5
    img_rect = doc[0].get_image_rects(doc[0].get_images()[0][0])[0]
    assert abs(img_rect.width - 220 * export.MM) < 1
    doc.close()
