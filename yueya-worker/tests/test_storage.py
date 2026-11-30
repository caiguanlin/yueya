"""OssStorage 单元测试（不访问真实 OSS）。"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

import oss2

from worker.storage import OssStorage


def test_oss_upload_from_uses_tempdir_resumable_store(monkeypatch, tmp_path: Path):
    captured: dict = {}

    def fake_resumable_upload(bucket, key, filename, store=None, headers=None, **kwargs):
        captured["bucket"] = bucket
        captured["key"] = key
        captured["filename"] = filename
        captured["store"] = store
        captured["headers"] = headers

    monkeypatch.setattr(oss2, "resumable_upload", fake_resumable_upload)

    file_path = tmp_path / "export.zip"
    file_path.write_bytes(b"zip-bytes")
    fake_bucket = object()

    storage = OssStorage("users/1/book-projects/2/", fake_bucket)
    key = storage.upload_from("exports/99.zip", file_path, "application/zip")

    assert key == "users/1/book-projects/2/exports/99.zip"
    assert captured["bucket"] is fake_bucket
    assert captured["key"] == key
    assert captured["filename"] == str(file_path)
    assert captured["headers"] == {"Content-Type": "application/zip"}
    assert isinstance(captured["store"], oss2.ResumableStore)
    expected_dir = os.path.join(tempfile.gettempdir(), ".py-oss-upload")
    assert captured["store"].dir == expected_dir
