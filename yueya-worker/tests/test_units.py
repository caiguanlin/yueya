"""纯函数单元测试（不依赖 server/OSS）。运行：cd yueya-worker && python -m pytest -q tests"""
from __future__ import annotations

from worker import align, export, ocr


def _line(text, x=0, y=0, w=100, h=20):
    words, pos = [], x
    for t in text.split():
        words.append({"text": t, "box": {"x": pos, "y": y, "width": 10 * len(t), "height": h}})
        pos += 10 * len(t) + 5
    return {"text": text, "box": {"x": x, "y": y, "width": w, "height": h}, "words": words}


def test_split_abbreviation_and_decimal():
    pts = ocr.split_text_points("Mr. Smith paid 3.5 dollars. He left! Then")
    assert len(pts) == 2  # 不在 Mr. 与 3.5 处断


def test_segment_max_six_fragments():
    lines = [_line(f"line {i} without end", y=i * 30) for i in range(8)]
    sents, blocks = ocr.segment_page(lines, 1)
    assert len(sents) == 2 and len(blocks) == 8
    assert blocks[5]["sentenceLocal"] == 0 and blocks[6]["sentenceLocal"] == 1


def test_assemble_indexes():
    pages = [{"index": 1, "width": 100, "height": 100}, {"index": 2, "width": 100, "height": 100}]
    book = ocr.assemble_book_ocr(pages, {1: {"lines": [_line("A cat. A dog.")]}, 2: {"lines": [_line("Bye.")]}})
    assert book["sentenceCount"] == 3
    assert [s["sentenceIndex"] for s in book["sentences"]] == [0, 1, 2]
    assert book["pages"][1] == {"index": 2, "width": 100, "height": 100, "sentenceStart": 2, "sentenceCount": 1}
    assert all(b["pageIndex"] >= 1 for b in book["blocks"])


def _book(texts):
    sents = [{"sentenceIndex": i, "pageIndex": 1, "text": t,
              "words": [{"text": w} for w in t.split()], "box": {"x": 0, "y": i * 30, "width": 50, "height": 20}}
             for i, t in enumerate(texts)]
    return {"pages": [{"index": 1, "width": 100, "height": 100, "sentenceStart": 0, "sentenceCount": len(sents)}],
            "sentences": sents}


def test_word_alignment_and_unmatched():
    book = _book(["I see a cat.", "Nothing here matches."])
    words = [{"text": t, "start": i * 0.5, "end": i * 0.5 + 0.4} for i, t in enumerate(["I", "see", "a", "cat"])]
    res = align.align(book, [{"start": 0, "end": 2, "text": "I see a cat"}], words)
    assert res["mode"] == "word" and res["matchedCount"] == 1
    a0, a1 = res["alignments"]
    assert a0["start"] == 0 and a0["end"] == 1.9 and len(a0["words"]) == 4
    assert a1["start"] == -1 and a1["end"] == -1 and all(w["start"] == -1 for w in a1["words"])


def test_preserve_manual_keys():
    old = {"manualRanges": {"p1:s0": {"start": 1, "end": 2}}, "excludedBoxKeys": ["x"], "repeatCounts": {"a": 2},
           "boxOverrides": {}, "codeOffsets": {"p1:s0": 0}, "alignments": []}
    new = align.merge_preserved({"alignments": [1]}, old)
    assert new["manualRanges"] and new["excludedBoxKeys"] == ["x"] and new["alignments"] == [1]
    assert new["codeOffsets"] == {"p1:s0": 0}  # 重对齐不丢码值


def test_codes_unique_per_region_and_limit():
    aux = export.normalize_aux({"level": "sentence"})
    book = _book(["One.", "Two.", "Three."])
    al = {"alignments": [{"sentenceIndex": 0, "start": 0, "end": 1}, {"sentenceIndex": 1, "start": 1, "end": 2},
                         {"sentenceIndex": 2, "start": -1, "end": -1}],
          "repeatCounts": {"p1:s1": 2}, "manualRanges": {"p1:s2": {"start": 0, "end": 1}}}
    regions = export.plan_regions({"audioMode": "single"}, book, al, None, None, None, aux)
    regions = export.assign_codes(regions, aux, al)
    by = {r["boxKey"]: r["code"] for r in regions}
    # s2 的手动时段与 s0 完全相同，以前按音频去重共用一码；现在每个区域独占一码，从起始码依次累加
    assert by == {"p1:s0": 25001, "p1:s1": 25002, "p1:s2": 25003}
    assert regions[1]["audioKey"].endswith("|x2")
    aux["contentStartCode"] = 25999
    try:
        export.assign_codes(export.plan_regions({"audioMode": "single"}, book, al, None, None, None, aux), aux, al)
        raise AssertionError("应超限")
    except export.ExportError:
        pass


def test_codes_follow_persisted_offsets_and_never_recycle():
    aux = export.normalize_aux({"level": "sentence"})
    book = _book(["One.", "Two.", "Three.", "Four."])
    al = {"alignments": [{"sentenceIndex": i, "start": i, "end": i + 1} for i in range(4)]}

    def codes(extra):
        regions = export.plan_regions({"audioMode": "single"}, book, {**al, **extra}, None, None, None, aux)
        return {r["boxKey"]: r["code"] for r in export.assign_codes(regions, aux, {**al, **extra})}

    assert codes({}) == {"p1:s0": 25001, "p1:s1": 25002, "p1:s2": 25003, "p1:s3": 25004}
    # 编辑器已持久化 s0..s2 的偏移并删掉 s1：s2 仍是 25003（不前移），新出现的 s3 从最大偏移之后续编
    saved = {"codeOffsets": {"p1:s0": 0, "p1:s1": 1, "p1:s2": 2}, "excludedBoxKeys": ["p1:s1"]}
    assert codes(saved) == {"p1:s0": 25001, "p1:s2": 25003, "p1:s3": 25004}
    # 恢复 s1 后拿回自己原来的码；偏移之间允许有空洞
    assert codes({"codeOffsets": {"p1:s0": 0, "p1:s1": 1, "p1:s2": 2, "p1:s3": 7}}) == \
        {"p1:s0": 25001, "p1:s1": 25002, "p1:s2": 25003, "p1:s3": 25008}
    # 设为入口的句子改用入口码，它的偏移仍留着，其他句子不前移
    aux_entry = export.normalize_aux({"level": "sentence", "entryBoxKey": "p1:s1"})
    regions = export.plan_regions({"audioMode": "single"}, book, al, None, None, None, aux_entry)
    full = {"codeOffsets": {"p1:s0": 0, "p1:s1": 1, "p1:s2": 2, "p1:s3": 3}}
    by = {r["boxKey"]: r["code"] for r in export.assign_codes(regions, aux_entry, full)}
    assert by == {"p1:s0": 25001, "p1:s1": 56001, "p1:s2": 25003, "p1:s3": 25004}
    # 坏数据：两个键同一偏移时后者改分，非法值忽略
    assert codes({"codeOffsets": {"p1:s0": 3, "p1:s1": 3, "p1:s2": -1, "p1:s3": "x"}}) == \
        {"p1:s0": 25004, "p1:s1": 25005, "p1:s2": 25006, "p1:s3": 25007}


def test_paragraph_keeps_code_when_members_change():
    aux = export.normalize_aux({"level": "paragraph", "boxPadding": 0})
    book = _book(["One.", "Two.", "Three.", "Four."])
    al = {"alignments": [{"sentenceIndex": i, "start": i, "end": i + 1} for i in range(4)]}

    def codes(extra):
        full = {**al, **extra}
        regions = export.plan_regions({"audioMode": "single"}, book, full, None, None, None, aux)
        return {r["boxKey"]: r["code"] for r in export.assign_codes(regions, aux, full)}

    assert codes({}) == {"seg:0-3": 25001}
    saved = {"codeOffsets": {"seg:0-3": 0}}
    # 删掉段首一句，段落键变成 seg:1-3，但覆盖同一批句子，沿用原码
    assert codes({**saved, "excludedBoxKeys": ["p1:s0"]}) == {"seg:1-3": 25001}
    # 把 s2 拖到右栏拆成三段：第一段继承原码，其余续编
    assert codes({**saved, "boxOverrides": {"p1:s2": _bx(500, 60)}}) == {"seg:0-1": 25001, "p1:s2": 25002, "p1:s3": 25003}
    # 已持久化给别的区域的偏移不会被新区域借走
    assert codes({"codeOffsets": {"seg:0-3": 0, "p1:s3": 0}, "boxOverrides": {"p1:s3": _bx(500, 90)}}) == \
        {"seg:0-2": 25002, "p1:s3": 25001}
    # 自定义区域、整页区域没有句子区间，不继承
    aux_page = export.normalize_aux({"level": "page"})
    regions = export.plan_regions({"audioMode": "single"}, book, al, None, None, None, aux_page)
    assert {r["boxKey"]: r["code"] for r in export.assign_codes(regions, aux_page, saved)} == {"p1:page": 25002}


def test_custom_audio_crop_and_reuse():
    aux = export.normalize_aux({"level": "sentence"})
    book = _book(["One.", "Two.", "Three."])
    al = {"alignments": [{"sentenceIndex": i, "start": i, "end": i + 1} for i in range(3)]}
    custom = {"entries": {
        "p1:s0": {"fileName": "custom-audio-a.mp3", "start": 1.0, "end": 2.5},
        "p1:s1": {"fileName": "custom-audio-a.mp3", "start": 3.0, "end": 4.0},
        "p1:s2": {"fileName": "custom-audio-a.mp3"},
    }}
    regions = export.plan_regions({"audioMode": "single"}, book, al, None, None, custom, aux)
    assert regions[0]["audio"] == {"sourceFile": "custom-audio-a.mp3", "segments": [{"start": 1.0, "end": 2.5}]}
    assert regions[2]["audio"]["segments"] == []  # 无裁剪整段播放
    regions = export.assign_codes(regions, aux)
    assert len({r["code"] for r in regions}) == 3
    assert regions[0]["audioKey"] == "file:custom-audio-a.mp3@ranges:1.000-2.500"
    assert regions[2]["audioKey"] == "file:custom-audio-a.mp3"


def test_excluded_sentence_dropped_from_paragraph_and_page():
    book = _book(["One.", "Two.", "Three."])
    al = {"alignments": [{"sentenceIndex": i, "start": i, "end": i + 1} for i in range(3)],
          "excludedBoxKeys": ["p1:s0"]}
    aux = export.normalize_aux({"level": "paragraph", "boxPadding": 0})
    regions = export.plan_regions({"audioMode": "single"}, book, al, None, None, None, aux)
    assert [r["boxKey"] for r in regions] == ["seg:1-2"]  # 删掉的句子不再并入段落
    assert regions[0]["box"] == {"x": 0, "y": 30, "width": 50, "height": 50}
    assert regions[0]["audio"]["segments"] == [{"start": 1.0, "end": 2.0}, {"start": 2.0, "end": 3.0}]
    al["excludedBoxKeys"] = ["p1:s0", "p1:s1", "p1:s2"]
    assert export.plan_regions({"audioMode": "single"}, book, al, None, None, None, aux) == []
    al["excludedBoxKeys"] = ["p1:s0"]
    aux = export.normalize_aux({"level": "page"})
    regions = export.plan_regions({"audioMode": "single"}, book, al, None, None, None, aux)
    assert regions[0]["boxKey"] == "p1:page" and len(regions[0]["audio"]["segments"]) == 2


def _boxed_book(boxes):
    sents = [{"sentenceIndex": i, "pageIndex": 1, "text": f"S{i}.", "words": [], "box": b} for i, b in enumerate(boxes)]
    return {"pages": [{"index": 1, "width": 1000, "height": 1000, "sentenceStart": 0, "sentenceCount": len(sents)}],
            "sentences": sents}


def _bx(x, y, w=50, h=20):
    return {"x": x, "y": y, "width": w, "height": h}


def test_paragraph_breaks_at_columns():
    aux = export.normalize_aux({"level": "paragraph", "boxPadding": 0})
    al = {"alignments": [{"sentenceIndex": i, "start": i, "end": i + 1} for i in range(2)]}

    def keys(boxes):
        return [r["boxKey"] for r in export.plan_regions({"audioMode": "single"}, _boxed_book(boxes), al,
                                                         None, None, None, aux)]

    assert keys([_bx(0, 0), _bx(60, 0)]) == ["seg:0-1"]  # 同一行、水平间距小于行高
    assert keys([_bx(0, 0), _bx(500, 0)]) == ["p1:s0", "p1:s1"]  # 同一高度但分栏
    assert keys([_bx(0, 0), _bx(20, 25)]) == ["seg:0-1"]  # 上下相邻、水平重叠
    assert keys([_bx(0, 0), _bx(500, 25)]) == ["p1:s0", "p1:s1"]  # 上下相邻但不在同一栏


def test_paragraph_honours_sentence_edits():
    book = _book(["One.", "Two.", "Three."])
    base = {"alignments": [{"sentenceIndex": i, "start": i, "end": i + 1} for i in range(3)]}

    def plan(extra=None, custom=None):
        aux = export.normalize_aux({"level": "paragraph", "boxPadding": 0})
        return export.plan_regions({"audioMode": "single"}, book, {**base, **(extra or {})}, None, None, custom, aux)

    # 改过的框参与分组：s2 拖到右栏后不再并入段落，区域用改过的框
    regions = plan({"boxOverrides": {"p1:s2": _bx(500, 60)}})
    assert [r["boxKey"] for r in regions] == ["seg:0-1", "p1:s2"]
    assert regions[1]["box"] == _bx(500, 60)
    # 单独设过音频区间、重复次数、自定义音源的句子单独出码
    regions = plan({"manualRanges": {"p1:s1": {"start": 5, "end": 6}}})
    assert [r["boxKey"] for r in regions] == ["p1:s0", "p1:s1", "p1:s2"]
    assert regions[1]["audio"]["segments"] == [{"start": 5.0, "end": 6.0}]
    regions = plan({"repeatCounts": {"p1:s1": 3}})
    assert regions[1]["boxKey"] == "p1:s1" and regions[1]["repeat"] == 3
    regions = plan(custom={"entries": {"p1:s0": {"fileName": "custom-audio-a.mp3"}}})
    assert [r["boxKey"] for r in regions] == ["p1:s0", "seg:1-2"]
    assert regions[0]["audio"]["sourceFile"] == "custom-audio-a.mp3"
    # 设为入口的句子单独成段并用入口码
    aux = export.normalize_aux({"level": "paragraph", "boxPadding": 0, "entryBoxKey": "p1:s2"})
    regions = export.assign_codes(export.plan_regions({"audioMode": "single"}, book, base, None, None, None, aux), aux, base)
    assert {r["boxKey"]: r["code"] for r in regions} == {"seg:0-1": 25001, "p1:s2": 56001}


def test_padding_overlap_avoidance():
    al = {"alignments": [{"sentenceIndex": i, "start": i, "end": i + 1} for i in range(3)]}
    aux = export.normalize_aux({"level": "sentence", "boxPadding": 12})

    def plan(boxes):
        return export.plan_regions({"audioMode": "single"}, _boxed_book(boxes), al, None, None, None, aux)

    # 页内水平相邻、原框间隙 10 < 2×12：相对两边各缩到间隙中点 x=125，其余三边仍外扩 12
    a, b = plan([_bx(20, 20, 100, 20), _bx(130, 20, 100, 20)])
    assert a["box"] == {"x": 8, "y": 8, "width": 117, "height": 44}
    assert b["box"] == {"x": 125, "y": 8, "width": 117, "height": 44}
    assert a["rawBox"] == _bx(20, 20, 100, 20) and export.find_overlaps([a, b]) == []
    # 贴页边（x=0, y=0）时不外扩出原页：左/上边夹在 0，相对两边仍缩到中点 x=105
    a, b = plan([_bx(0, 0, 100, 20), _bx(110, 0, 100, 20)])
    assert a["box"] == {"x": 0, "y": 0, "width": 105, "height": 32}
    assert b["box"] == {"x": 105, "y": 0, "width": 117, "height": 32}
    # 上下相邻同理：中点 y=45
    a, b = plan([_bx(20, 20, 100, 20), _bx(20, 50, 100, 20)])
    assert a["box"]["y"] + a["box"]["height"] == 45 and b["box"]["y"] == 45
    # 对角相邻（横向间隙 10、纵向间隙 4）：只在间隙大的横向收缩，纵向外扩照旧
    a, b = plan([_bx(20, 20, 100, 20), _bx(130, 44, 100, 20)])
    assert a["box"]["x"] + a["box"]["width"] == 125 and b["box"]["x"] == 125
    assert a["box"]["y"] == 8 and b["box"]["y"] == 32
    # 间隙够大（30 > 24）不动
    a, b = plan([_bx(20, 20, 100, 20), _bx(150, 20, 100, 20)])
    assert a["box"]["width"] == 124 and b["box"]["x"] == 138
    # 原框只压着 1 像素（不超过 MIN_OVERLAP_PX）仍视为挨着，缩到中点后互不相交
    a, b = plan([_bx(20, 20, 100, 20), _bx(119, 20, 100, 20)])
    assert a["box"]["x"] + a["box"]["width"] == 119.5 and b["box"]["x"] == 119.5
    assert export.find_overlaps([a, b]) == []
    # 自定义区域不外扩：自己的框不动，只有句框那一侧的外扩被收掉
    custom = {"regions": [{"id": "c1", "pageIndex": 1, "x": 130, "y": 20, "width": 50, "height": 20, "shape": "rect"}]}
    al_c = {**al, "manualRanges": {"custom:c1": {"start": 0, "end": 1}}}
    s, c = export.plan_regions({"audioMode": "single"}, _boxed_book([_bx(20, 20, 100, 20)]), al_c, None, custom, None, aux)
    assert c["box"] == {"x": 130.0, "y": 20.0, "width": 50.0, "height": 20.0}
    assert s["box"]["x"] + s["box"]["width"] == 125


def test_padding_clamped_to_page_and_skipped_for_multi():
    # 手动把识别框拉满整页：即使 boxPadding=12（甚至 60），外扩也严格限制在原页 [0, 1000] × [0, 1000] 内
    book = _boxed_book([_bx(100, 100, 200, 40)])
    al = {"alignments": [{"sentenceIndex": 0, "start": 0, "end": 1}],
          "boxOverrides": {"p1:s0": _bx(0, 0, 1000, 1000)}}
    aux = export.normalize_aux({"level": "sentence", "boxPadding": 60})
    r = export.plan_regions({"audioMode": "single"}, book, al, None, None, None, aux)[0]
    assert r["box"] == {"x": 0, "y": 0, "width": 1000, "height": 1000}

    # 贴近右下页边：只在页内侧外扩，右/下边不超过 1000
    al_br = {"alignments": [{"sentenceIndex": 0, "start": 0, "end": 1}],
             "boxOverrides": {"p1:s0": _bx(900, 950, 100, 50)}}
    aux12 = export.normalize_aux({"level": "sentence", "boxPadding": 12})
    r = export.plan_regions({"audioMode": "single"}, book, al_br, None, None, None, aux12)[0]
    assert r["box"] == {"x": 888, "y": 938, "width": 112, "height": 62}

    # multi 模式框都是手工拖放/拉大的，不额外加 boxPadding
    mapping = {"entries": [{"fileName": "a.mp3", "pageIndex": 1, "box": _bx(50, 60, 200, 150)}]}
    r = export.plan_regions({"audioMode": "multi"}, book, {}, mapping, None, None, aux12)[0]
    assert r["box"] == _bx(50, 60, 200, 150)

    # tts 模式仍是 OCR 文字框，按 boxPadding 外扩并钳制在原页内
    tts_mapping = {"entries": [{"fileName": "tts-0001.wav", "pageIndex": 1, "sentenceIndex": 0, "box": _bx(0, 50, 100, 20)}]}
    r = export.plan_regions({"audioMode": "tts"}, book, {}, tts_mapping, None, None, aux12)[0]
    assert r["box"] == {"x": 0, "y": 38, "width": 112, "height": 44}


def test_build_pdfs_clips_dots_to_source_content_rect():
    """方形源图排到 A5（上下留白）和 A4（四边留白）时，码点必须严格裁在原图范围内，绝不溢到纸张白边。"""
    import pymupdf

    side_pt = 150 * export.MM  # 150×150mm 方形绘本页
    src = pymupdf.open()
    src.new_page(width=side_pt, height=side_pt).draw_rect(pymupdf.Rect(0, 0, side_pt, side_pt), color=(0, 0, 1))
    pdf_bytes = src.tobytes()
    src.close()

    ocr_w, ocr_h = int(round(side_pt * 2)), int(round(side_pt * 2))
    ocr_data = {"pages": [{"index": 1, "width": ocr_w, "height": ocr_h}]}
    # 故意传入四周各超界 24px 的区域，验证 build_pdfs 自身也会严格裁到 src_rect
    oversized_region = [{"pageIndex": 1, "priority": 1, "code": 25001,
                         "box": {"x": -24, "y": -24, "width": ocr_w + 48, "height": ocr_h + 48}}]

    for paper in ("A5", "A4"):
        aux = export.normalize_aux({"paper": paper, "orientation": "portrait", "printMode": "separate"})
        out = export.build_pdfs(pdf_bytes, ocr_data, oversized_region, aux, with_entry_sticker=False)
        codes_doc = pymupdf.open(stream=out["codes"], filetype="pdf")
        try:
            page = codes_doc[0]
            pw, ph = page.rect.width, page.rect.height
            scale = min(1.0, pw / side_pt, ph / side_pt)
            ox, oy = (pw - side_pt * scale) / 2, (ph - side_pt * scale) / 2
            expected = pymupdf.Rect(ox, oy, ox + side_pt * scale, oy + side_pt * scale)
            imgs = page.get_images()
            assert imgs
            rects = [page.get_image_rects(img[0])[0] for img in imgs]
            union = pymupdf.Rect()
            for r in rects:
                assert r.x0 >= expected.x0 - 0.1
                assert r.y0 >= expected.y0 - 0.1
                assert r.x1 <= expected.x1 + 0.1
                assert r.y1 <= expected.y1 + 0.1
                union |= r
            assert abs(union.x0 - expected.x0) < 0.5
            assert abs(union.y0 - expected.y0) < 0.5
            assert abs(union.x1 - expected.x1) < 0.5
            assert abs(union.y1 - expected.y1) < 0.5
        finally:
            codes_doc.close()


def test_real_overlap_reported_and_blocks_export():
    al = {"alignments": [{"sentenceIndex": i, "start": i, "end": i + 1} for i in range(3)]}
    aux = export.normalize_aux({"level": "sentence", "boxPadding": 0})
    book = _boxed_book([_bx(0, 0, 100, 40), _bx(60, 20, 100, 40), _bx(500, 500)])
    regions = export.plan_regions({"audioMode": "single"}, book, al, None, None, None, aux)
    regions = export.assign_codes(regions, aux, al)
    # 原框本身相交：不避让，报重叠并给出交集
    assert regions[0]["box"] == _bx(0, 0, 100, 40)
    ov = export.find_overlaps(regions)
    assert len(ov) == 1 and ov[0]["pageIndex"] == 1 and ov[0]["box"] == {"x": 60, "y": 20, "width": 40, "height": 20}
    assert export.describe_overlaps(ov) == "铺码区域重叠：第 1 页 25001 与 25002，请调整或删掉其中一个框"
    # 超过 5 处只列前 5 处并给总数；入口区域标「入口码」
    many = [{"pageIndex": p, "a": {"code": 25001}, "b": {"code": 56001, "isEntry": True}, "box": {}} for p in range(1, 8)]
    msg = export.describe_overlaps(many)
    assert msg.startswith("铺码区域重叠：第 1 页 25001 与 入口码 56001、") and " 等 7 处，" in msg and "第 6 页" not in msg
    # 只挨着不算：交集某边不超过 2 像素
    touching = export.plan_regions({"audioMode": "single"}, _boxed_book([_bx(0, 0, 100, 40), _bx(98, 0, 100, 40)]), al,
                                   None, None, None, aux)
    assert export.find_overlaps(touching) == []


def test_aux_defaults():
    aux = export.normalize_aux(None)
    assert aux["entryCode"] == 56001 and aux["contentStartCode"] == 25001 and aux["boxPadding"] == 12
    assert export.paper_size_mm(aux) == (210, 297)
