"""导出包必须保留码值与音频的一一对应，不能静默跳过坏音频。"""
from pathlib import Path

import numpy as np
import pytest

from worker import export
from worker.storage import LocalStorage


def _project(storage: LocalStorage):
    storage.write_json("aux-code.json", {"enabled": True})
    storage.write_json("book-alignment.json", {"alignments": []})
    storage.write_bytes("book.pdf", b"source")
    return {"audioMode": "single", "title": "导出回归"}


def _region(code, entry=False):
    return {"boxKey": f"r{code}", "pageIndex": 1, "code": code, "isEntry": entry,
            "box": {"x": code * 20, "y": 0, "width": 10, "height": 10},
            "audio": {"segments": [{"start": 0, "end": 1}]}, "repeat": 1,
            "audioKey": f"audio:{code}"}


def _patch_layout(monkeypatch, regions):
    monkeypatch.setattr(export, "plan_regions", lambda *args: regions)
    monkeypatch.setattr(export, "assign_codes", lambda *args: regions)
    monkeypatch.setattr(export, "build_pdfs", lambda *args, **kwargs: {"content": b"pdf"})


@pytest.mark.parametrize("entry", [False, True])
def test_empty_audio_fails_without_publishing(tmp_path, monkeypatch, entry):
    storage = LocalStorage(tmp_path / "storage")
    project = _project(storage)
    regions = [_region(25001)] + ([_region(56001, True)] if entry else [])
    _patch_layout(monkeypatch, regions)
    clips = iter([np.ones(1600, dtype=np.int16), np.zeros(0, dtype=np.int16)] if entry
                 else [np.zeros(0, dtype=np.int16)])
    monkeypatch.setattr(export, "render_clip", lambda *args: next(clips))
    monkeypatch.setattr(export.audio_mod, "encode_mp3", lambda samples, rate, dst: Path(dst).write_bytes(b"mp3"))
    work = tmp_path / "work"
    work.mkdir()
    with pytest.raises(export.ExportError, match="入口码 56001.*为空" if entry else "内容码 25001.*为空"):
        export.run_export(storage, project, "empty", "oid_zip", work)
    assert not storage.exists("exports/empty.zip")


def test_unsupported_image_codes_fail_explicitly(tmp_path):
    storage = LocalStorage(tmp_path / "storage")
    project = _project(storage)
    storage.write_json("aux-code.json", {"enabled": True, "imageCode": "page"})
    with pytest.raises(export.ExportError, match="图片自动铺码尚未支持"):
        export.run_export(storage, project, "images", "oid_zip", tmp_path)
    assert not storage.exists("exports/images.zip")


def test_nob_export_preserves_gaps_and_adds_silent_entry(tmp_path, monkeypatch):
    import io
    import json
    import zipfile
    from worker import nob

    storage = LocalStorage(tmp_path / "storage")
    project = _project(storage)
    regions = [_region(25002), _region(25004)]
    _patch_layout(monkeypatch, regions)
    monkeypatch.setattr(export, "render_clip", lambda *args: np.ones(1600, dtype=np.int16))
    work = tmp_path / "work"
    work.mkdir()
    export.run_export(storage, project, "complete", "oid_zip", work)
    with zipfile.ZipFile(io.BytesIO(storage.read_bytes("exports/complete.zip"))) as bundle:
        manifest = json.loads(bundle.read("codes.json"))
        assert manifest["silentPaddingCodes"] == [25003]
        assert manifest["silentEntry"] is True
        assert [r["code"] for r in manifest["regions"]] == [25002, 25004]
        parsed = nob.parse_nob(bundle.read(manifest["nobFile"]))
        nob.validate_nob(bundle.read(manifest["nobFile"]))
        assert {s.oid for s in parsed.segments} == {25002, 25003, 25004, 56001}
        for segment in parsed.segments:
            name = "cover.mp3" if segment.oid == 56001 else f"1/{segment.oid}.mp3"
            assert segment.data == bundle.read(name)
        assert "占位点阵" not in bundle.read("readme.txt").decode("utf-8")


def test_remove_black_keeps_content_cmyk_without_k():
    import pymupdf

    src = pymupdf.open()
    page = src.new_page(width=144, height=144)
    page.draw_rect(page.rect, fill=(0, 0, 0))
    result = export.build_pdfs(src.tobytes(), None, [], export.normalize_aux({"removeBlack": "remove"}), False)
    src.close()
    with pymupdf.open(stream=result["content"], filetype="pdf") as doc:
        image = doc[0].get_images()[0]
        pix = pymupdf.Pixmap(doc, image[0])
        assert pix.colorspace.n == 4 and not pix.alpha
        channels = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, 4)
        assert not channels[..., 3].any()
        assert channels[..., :3].min() >= 250
