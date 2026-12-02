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


def _blank_pdf(width: float = 200, height: float = 200) -> bytes:
    import pymupdf

    doc = pymupdf.open()
    doc.new_page(width=width, height=height)
    data = doc.tobytes()
    doc.close()
    return data


def _tone_wav(freq: float, seconds: float = 1.0, rate: int = 16000) -> bytes:
    t = np.arange(int(rate * seconds), dtype=np.float32) / rate
    samples = (np.sin(2 * np.pi * freq * t) * 12000).astype(np.int16)
    return export.audio_mod.wav_bytes(samples, rate)


def _setup_book(storage: LocalStorage, mode: str, *, alignments=None, manual_ranges=None,
                mapping_entries=None, custom_regions=None, custom_audio_entries=None):
    storage.write_json("aux-code.json", {"enabled": True, "level": "sentence"})
    storage.write_bytes("book.pdf", _blank_pdf())
    storage.write_json("book-ocr.json", {
        "pages": [{"index": 1, "width": 400, "height": 400}],
        "sentences": [{"pageIndex": 1, "sentenceIndex": 0, "box": {"x": 10, "y": 10, "width": 80, "height": 30}}],
    })
    if mode == "single" or alignments is not None or manual_ranges is not None:
        storage.write_json("book-alignment.json", {
            "alignments": alignments or [],
            "manualRanges": manual_ranges or {},
        })
    if mapping_entries is not None:
        storage.write_json("book-audio-mapping.json", {"entries": mapping_entries})
    if custom_regions is not None:
        storage.write_json("book-custom-codes.json", {"regions": custom_regions})
    if custom_audio_entries is not None:
        storage.write_json("book-custom-audio.json", {"entries": custom_audio_entries})
    return {"audioMode": mode, "title": "复制粘贴导出"}


def _read_zip(storage: LocalStorage, export_id: str) -> tuple[dict, dict[str, bytes]]:
    import io
    import json
    import zipfile

    with zipfile.ZipFile(io.BytesIO(storage.read_bytes(f"exports/{export_id}.zip"))) as z:
        manifest = json.loads(z.read("codes.json"))
        files = {name: z.read(name) for name in z.namelist()}
    return manifest, files


def test_single_mode_copied_custom_region_shares_audio_with_independent_code(tmp_path):
    storage = LocalStorage(tmp_path / "storage")
    storage.write_bytes("audio.wav", _tone_wav(440.0, 1.0))
    project = _setup_book(
        storage,
        "single",
        alignments=[{"sentenceIndex": 0, "start": 0.2, "end": 0.7}],
        manual_ranges={"custom:copy1": {"start": 0.2, "end": 0.7, "sentenceIndexes": [], "text": "原句"}},
        custom_regions=[{"id": "copy1", "pageIndex": 1, "x": 10, "y": 120, "width": 80, "height": 30}],
    )
    work = tmp_path / "work"
    work.mkdir()
    export.run_export(storage, project, "single_copy", "oid_zip", work)

    manifest, files = _read_zip(storage, "single_copy")
    by_key = {r["boxKey"]: r for r in manifest["regions"]}
    assert set(by_key) == {"p1:s0", "custom:copy1"}
    orig, copy = by_key["p1:s0"], by_key["custom:copy1"]
    assert orig["code"] != copy["code"]
    assert orig["audioKey"] == copy["audioKey"] == "ranges:0.200-0.700"
    assert files[f"1/{orig['code']}.mp3"] == files[f"1/{copy['code']}.mp3"]


def test_custom_audio_crop_shared_between_original_and_pasted_region(tmp_path):
    storage = LocalStorage(tmp_path / "storage")
    storage.write_bytes("audio.wav", _tone_wav(220.0, 1.0))
    storage.write_bytes("custom/voice.wav", _tone_wav(660.0, 1.0))
    crop = {"fileName": "custom/voice.wav", "start": 0.1, "end": 0.5}
    project = _setup_book(
        storage,
        "single",
        alignments=[{"sentenceIndex": 0, "start": 0.0, "end": 0.9}],
        custom_regions=[{"id": "copy2", "pageIndex": 1, "x": 10, "y": 120, "width": 80, "height": 30}],
        custom_audio_entries={"p1:s0": dict(crop), "custom:copy2": dict(crop)},
    )
    work = tmp_path / "work"
    work.mkdir()
    export.run_export(storage, project, "custom_crop_copy", "oid_zip", work)

    manifest, files = _read_zip(storage, "custom_crop_copy")
    by_key = {r["boxKey"]: r for r in manifest["regions"]}
    assert set(by_key) == {"p1:s0", "custom:copy2"}
    orig, copy = by_key["p1:s0"], by_key["custom:copy2"]
    assert orig["code"] != copy["code"]
    assert orig["audioKey"] == copy["audioKey"] == "file:custom/voice.wav@ranges:0.100-0.500"
    assert files[f"1/{orig['code']}.mp3"] == files[f"1/{copy['code']}.mp3"]

    mp3_path = work / "decoded.mp3"
    mp3_path.write_bytes(files[f"1/{copy['code']}.mp3"])
    decoded = export.audio_mod.decode_to_mono(mp3_path)
    assert 0.35 <= len(decoded) / export.audio_mod.TARGET_RATE <= 0.55


@pytest.mark.parametrize("mode,orig_key,entry_extra", [
    ("multi", "multi:clips/s1.wav", {}),
    ("tts", "p1:s0", {"sentenceIndex": 0}),
])
def test_multi_and_tts_copied_custom_region_uses_audio_file_name(tmp_path, mode, orig_key, entry_extra):
    storage = LocalStorage(tmp_path / "storage")
    storage.write_bytes("clips/s1.wav", _tone_wav(520.0, 0.6))
    project = _setup_book(
        storage,
        mode,
        mapping_entries=[{"fileName": "clips/s1.wav", "pageIndex": 1,
                          "box": {"x": 10, "y": 10, "width": 80, "height": 30}, **entry_extra}],
        custom_regions=[{"id": "copy3", "pageIndex": 1, "x": 10, "y": 120, "width": 80, "height": 30,
                         "audioFileName": "clips/s1.wav"}],
    )
    aux = export.normalize_aux(storage.read_json("aux-code.json"))
    ocr = storage.read_json("book-ocr.json")
    mapping = storage.read_json("book-audio-mapping.json")
    custom_codes = storage.read_json("book-custom-codes.json")

    planned = export.plan_regions(project, ocr, None, mapping, custom_codes, None, aux)
    assert {r["boxKey"] for r in planned} == {orig_key, "custom:copy3"}
    copied_plan = next(r for r in planned if r["boxKey"] == "custom:copy3")
    assert copied_plan["audio"] == {"sourceFile": "clips/s1.wav", "segments": []}

    assigned = export.assign_codes(planned, aux, None)
    assert len({r["code"] for r in assigned}) == 2
    assert all(r["audioKey"] == "file:clips/s1.wav" for r in assigned)

    work = tmp_path / "work"
    work.mkdir()
    export.run_export(storage, project, f"{mode}_copy", "oid_zip", work)

    manifest, files = _read_zip(storage, f"{mode}_copy")
    by_key = {r["boxKey"]: r for r in manifest["regions"]}
    assert set(by_key) == {orig_key, "custom:copy3"}
    assert by_key[orig_key]["code"] != by_key["custom:copy3"]["code"]
    assert by_key[orig_key]["audioKey"] == by_key["custom:copy3"]["audioKey"] == "file:clips/s1.wav"
    assert files[f"1/{by_key[orig_key]['code']}.mp3"] == files[f"1/{by_key['custom:copy3']['code']}.mp3"]


def test_custom_audio_and_manual_ranges_override_audio_file_name_priority(tmp_path):
    storage = LocalStorage(tmp_path / "storage")
    storage.write_bytes("audio.wav", _tone_wav(200.0, 0.8))
    storage.write_bytes("clips/base.wav", _tone_wav(330.0, 0.5))
    storage.write_bytes("clips/override.wav", _tone_wav(880.0, 0.5))
    project = _setup_book(
        storage,
        "multi",
        manual_ranges={
            "custom:p1": {"start": 0.0, "end": 0.3, "sentenceIndexes": []},
            "custom:p2": {"start": 0.0, "end": 0.3, "sentenceIndexes": []},
        },
        custom_regions=[
            {"id": "p1", "pageIndex": 1, "x": 10, "y": 10, "width": 80, "height": 30,
             "audioFileName": "clips/base.wav"},
            {"id": "p2", "pageIndex": 1, "x": 10, "y": 100, "width": 80, "height": 30,
             "audioFileName": "clips/base.wav"},
            {"id": "p3", "pageIndex": 1, "x": 10, "y": 200, "width": 80, "height": 30,
             "audioFileName": "clips/base.wav"},
        ],
        custom_audio_entries={"custom:p1": {"fileName": "clips/override.wav", "start": 0.0, "end": 0.4}},
    )
    aux = export.normalize_aux(storage.read_json("aux-code.json"))
    planned = export.plan_regions(
        project,
        storage.read_json("book-ocr.json"),
        storage.read_json("book-alignment.json"),
        None,
        storage.read_json("book-custom-codes.json"),
        storage.read_json("book-custom-audio.json"),
        aux,
    )
    by_key = {r["boxKey"]: r for r in planned}
    assert by_key["custom:p1"]["audio"] == {"sourceFile": "clips/override.wav", "segments": [{"start": 0.0, "end": 0.4}]}
    assert by_key["custom:p2"]["audio"] == {"segments": [{"start": 0.0, "end": 0.3}]}
    assert by_key["custom:p3"]["audio"] == {"sourceFile": "clips/base.wav", "segments": []}

    work = tmp_path / "work"
    work.mkdir()
    export.run_export(storage, project, "priority", "oid_zip", work)

    manifest, files = _read_zip(storage, "priority")
    m_by_key = {r["boxKey"]: r for r in manifest["regions"]}
    assert m_by_key["custom:p1"]["audioKey"] == "file:clips/override.wav@ranges:0.000-0.400"
    assert m_by_key["custom:p2"]["audioKey"] == "ranges:0.000-0.300"
    assert m_by_key["custom:p3"]["audioKey"] == "file:clips/base.wav"
    assert files[f"1/{m_by_key['custom:p1']['code']}.mp3"] != files[f"1/{m_by_key['custom:p3']['code']}.mp3"]
