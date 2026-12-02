"""自制教辅（一词百练）ai_oid 与 ai_http 单元测试（不依赖外网、OSS 或真实 Kitten 模型）。"""
from __future__ import annotations

import base64
import io
import json
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import numpy as np
import pymupdf
import pytest
from PIL import Image

from worker import ai_http, ai_oid, audio, oid, tts


def _make_sample_png(width: int = 900, height: int = 1600) -> bytes:
    """生成一张简洁的 900×1600 测试 PNG。"""
    im = Image.new("RGB", (width, height), (248, 244, 234))
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def _decode_mp3_samples(mp3_bytes: bytes, tmp_path: Path, name: str = "out.mp3") -> np.ndarray:
    assert len(mp3_bytes) > 100
    # 标准 MP3 头：ID3 标签或 MPEG 帧同步字节 0xFF 0xE0..0xFF
    assert mp3_bytes.startswith(b"ID3") or (mp3_bytes[0] == 0xFF and (mp3_bytes[1] & 0xE0) == 0xE0)
    mp3_path = tmp_path / name
    mp3_path.write_bytes(mp3_bytes)
    samples = audio.decode_to_mono(mp3_path, rate=24000)
    assert samples.size > 0
    return samples


# ---------------------------------------------------------------- render_oid_overlay
def test_render_oid_overlay_size_pure_black_alpha_and_real_table():
    w, h = 256, 192
    regions = [
        {"oidNumber": 1, "x": 16, "y": 24, "w": 96, "h": 96, "priority": 1},
        {"oidNumber": 56001, "x": 160, "y": 16, "w": 64, "h": 64, "priority": 2, "entry": True},
    ]
    png_bytes = ai_oid.render_oid_overlay(w, h, "600", "2", regions)

    with Image.open(io.BytesIO(png_bytes)) as im:
        assert im.mode == "RGBA"
        assert im.size == (w, h)
        arr = np.asarray(im)

    # 所有像素 RGB 均为纯黑 (0, 0, 0)，alpha 仅含 0 或 255
    assert np.all(arr[..., :3] == 0)
    assert set(np.unique(arr[..., 3]).tolist()) == {0, 255}

    alpha = arr[..., 3]
    # 区域外保持全透明
    assert np.all(alpha[:16, :] == 0)
    assert np.all(alpha[120:, :] == 0)

    # 内容区像素与 worker.oid.dot_rects 逐像素一致
    expect_content = np.zeros((96, 96), dtype=np.uint8)
    for rx, ry, rw, rh in oid.dot_rects(1, {"dpi": 600, "dotSize": 2}, (16, 24, 112, 120)):
        expect_content[ry - 24:ry - 24 + rh, rx - 16:rx - 16 + rw] = 255
    assert np.array_equal(alpha[24:120, 16:112], expect_content)

    # 入口区像素与 worker.oid.dot_rects 逐像素一致
    expect_entry = np.zeros((64, 64), dtype=np.uint8)
    for rx, ry, rw, rh in oid.dot_rects(56001, {"dpi": 600, "dotSize": 2, "entry": True}, (160, 16, 224, 80)):
        expect_entry[ry - 16:ry - 16 + rh, rx - 160:rx - 160 + rw] = 255
    assert np.array_equal(alpha[16:80, 160:224], expect_entry)


def test_render_oid_overlay_priority_override_clears_overlap():
    """高优先级入口区（即使排在输入列表前面）必须先清 alpha 再铺码，完全覆盖交叠的低优先级内容区。"""
    w, h = 160, 160
    overlap = (40, 40, 104, 104)  # x0, y0, x1, y1
    regions = [
        # 故意把高优先级入口区写在前面，验证按 priority 升序排序
        {"oidNumber": 56001, "x": 40, "y": 40, "w": 64, "h": 64, "priority": 2, "entry": True},
        {"oidNumber": 1, "x": 16, "y": 16, "w": 112, "h": 112, "priority": 1},
    ]
    png_bytes = ai_oid.render_oid_overlay(w, h, "600", "2", regions)
    only_entry_bytes = ai_oid.render_oid_overlay(
        w, h, "600", "2",
        [{"oidNumber": 56001, "x": 40, "y": 40, "w": 64, "h": 64, "priority": 2, "entry": True}],
    )
    only_content_bytes = ai_oid.render_oid_overlay(
        w, h, "600", "2",
        [{"oidNumber": 1, "x": 16, "y": 16, "w": 112, "h": 112, "priority": 1}],
    )

    arr = np.asarray(Image.open(io.BytesIO(png_bytes)))[..., 3]
    arr_entry = np.asarray(Image.open(io.BytesIO(only_entry_bytes)))[..., 3]
    arr_content = np.asarray(Image.open(io.BytesIO(only_content_bytes)))[..., 3]

    x0, y0, x1, y1 = overlap
    # 确认入口码与内容码在交叠区本身图案不同（防止测试退化）
    assert not np.array_equal(arr_entry[y0:y1, x0:x1], arr_content[y0:y1, x0:x1])
    # 交叠区域与纯入口区逐像素一致（低优先级内容码点已被彻底清除）
    assert np.array_equal(arr[y0:y1, x0:x1], arr_entry[y0:y1, x0:x1])
    # 非交叠内容区保留原内容码图案
    assert np.array_equal(arr[16:40, 16:40], arr_content[16:40, 16:40])


def test_render_oid_overlay_fallback_when_code_or_table_missing(monkeypatch):
    """缺码号或码表不可用时不崩溃，且走确定性算法兜底生成一致的非空点阵。"""
    regions = [{"oidNumber": 99999, "x": 0, "y": 0, "w": 96, "h": 96, "priority": 1}]
    out1 = ai_oid.render_oid_overlay(128, 128, "600", "2", regions)
    out2 = ai_oid.render_oid_overlay(128, 128, "600", "2", regions)
    assert out1 == out2

    arr1 = np.asarray(Image.open(io.BytesIO(out1)))
    assert np.all(arr1[..., :3] == 0)
    assert np.any(arr1[..., 3] == 255)

    # 模拟 oid_codes.json 丢失
    def _boom():
        raise FileNotFoundError("oid_codes.json missing")

    monkeypatch.setattr(oid, "load_table", _boom)
    assert ai_oid.is_oid_available() is False
    out3 = ai_oid.render_oid_overlay(
        128, 128, "1200", "1",  # 1200dpi dotSize=1 自动回退 2
        [{"oidNumber": 1, "x": -10, "y": -10, "w": 90, "h": 90, "priority": 1}],
    )
    arr3 = np.asarray(Image.open(io.BytesIO(out3)))
    assert arr3.shape == (128, 128, 4)
    assert np.all(arr3[..., :3] == 0)
    assert np.any(arr3[..., 3] == 255)


# ---------------------------------------------------------------- compose_single_page_pdf
def test_compose_single_page_pdf_a4_portrait_with_and_without_overlay():
    img_png = _make_sample_png(900, 1600)
    overlay_png = ai_oid.render_oid_overlay(
        900,
        1600,
        "600",
        "2",
        [
            {"oidNumber": 1, "x": 44, "y": 676, "w": 248, "h": 248, "priority": 1},
            {"oidNumber": 56001, "x": 806, "y": 34, "w": 60, "h": 60, "priority": 2, "entry": True},
        ],
    )

    # 带码层 PDF
    pdf_with_overlay = ai_oid.compose_single_page_pdf(210.0, 297.0, img_png, overlay_png)
    with pymupdf.open(stream=pdf_with_overlay, filetype="pdf") as doc:
        assert len(doc) == 1
        page = doc[0]
        assert abs(page.rect.width - 595.28) < 0.5
        assert abs(page.rect.height - 841.89) < 0.5
        images = page.get_images(full=True)
        assert len(images) == 2

        # 第一张：原图按 8mm 边距等比居中
        margin_pt = 8.0 * 72.0 / 25.4
        rects_img = page.get_image_rects(images[0][0])
        assert len(rects_img) == 1
        r0 = rects_img[0]
        assert abs(r0.y0 - margin_pt) < 0.5
        assert abs((page.rect.height - r0.y1) - margin_pt) < 0.5
        assert abs((r0.x0 + r0.x1) / 2.0 - page.rect.width / 2.0) < 0.5
        assert abs((r0.width / r0.height) - (900.0 / 1600.0)) < 0.01

        # 第二张：整页透明黑点叠层（带 SMask 且 Interpolate=false）
        overlay_xref = images[1][0]
        rects_ov = page.get_image_rects(overlay_xref)
        assert len(rects_ov) == 1
        r1 = rects_ov[0]
        assert abs(r1.x0) < 0.5 and abs(r1.y0) < 0.5
        assert abs(r1.width - page.rect.width) < 0.5
        assert abs(r1.height - page.rect.height) < 0.5
        stype, _ = doc.xref_get_key(overlay_xref, "SMask")
        assert stype == "xref"
        _, interp = doc.xref_get_key(overlay_xref, "Interpolate")
        assert interp == "false"

    # 无码层 PDF（enabled=false 路径）
    pdf_plain = ai_oid.compose_single_page_pdf(210.0, 297.0, img_png, None)
    with pymupdf.open(stream=pdf_plain, filetype="pdf") as doc:
        assert len(doc) == 1
        assert abs(doc[0].rect.width - 595.28) < 0.5
        assert abs(doc[0].rect.height - 841.89) < 0.5
        assert len(doc[0].get_images(full=True)) == 1


# ---------------------------------------------------------------- synthesize_mp3
def test_synthesize_mp3_mock_fallback_produces_valid_mp3(monkeypatch, tmp_path):
    monkeypatch.setattr(tts, "_cache", {})
    monkeypatch.setenv("KITTEN_MODEL_DIR", str(tmp_path / "missing-kitten-model"))

    mp3_bytes, is_mock = ai_oid.synthesize_mp3("This is a apple.", voice="Bella", speed=1.0)
    assert is_mock is True
    samples = _decode_mp3_samples(mp3_bytes, tmp_path, "mock.mp3")
    # 提示音应包含真实非静音波形
    assert int(np.max(np.abs(samples))) > 500


def test_synthesize_mp3_uses_real_tts_when_model_available(monkeypatch, tmp_path):
    calls: list[dict[str, Any]] = []

    class FakeKitten:
        def generate(self, text: str, voice: str, speed: float, clean_text: bool) -> np.ndarray:
            calls.append({"text": text, "voice": voice, "speed": speed, "clean_text": clean_text})
            t = np.linspace(0, 0.25, 6000, endpoint=False, dtype=np.float32)
            return 0.5 * np.sin(2.0 * np.pi * 440.0 * t)

    monkeypatch.setattr(tts, "_cache", {})
    monkeypatch.setattr(tts, "_load_model", lambda _path: FakeKitten())
    monkeypatch.setenv("KITTEN_MODEL_DIR", str(tmp_path / "fake-model"))

    mp3_bytes, is_mock = ai_oid.synthesize_mp3("My apple is red.", voice="Leo", speed=1.3)
    assert is_mock is False
    assert calls == [{
        "text": "My apple is red.",
        "voice": "expr-voice-5-m",
        "speed": pytest.approx(1.3),
        "clean_text": True,
    }]
    samples = _decode_mp3_samples(mp3_bytes, tmp_path, "real.mp3")
    assert int(np.max(np.abs(samples))) > 500


def test_synthesize_mp3_empty_text_raises():
    with pytest.raises(ValueError, match="TTS 文本为空"):
        ai_oid.synthesize_mp3("   ", voice="Bella", speed=1.0)


# ---------------------------------------------------------------- ai_http
def _http_json(
    url: str,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, Any]]:
    req_headers = dict(headers or {})
    data: bytes | None = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode("utf-8"))


@pytest.fixture
def running_http_server():
    servers: list[tuple[ai_http.AiHttpServer, threading.Thread]] = []

    def _start(worker_token: str) -> str:
        srv = ai_http.create_server(host="127.0.0.1", port=0, worker_token=worker_token)
        th = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        th.start()
        servers.append((srv, th))
        host, port = srv.server_address[:2]
        return f"http://{host}:{port}"

    yield _start

    for srv, th in servers:
        srv.shutdown()
        srv.server_close()
        th.join(timeout=3)


def test_ai_http_auth_and_all_routes(running_http_server, monkeypatch, tmp_path):
    monkeypatch.setattr(tts, "_cache", {})
    monkeypatch.setenv("KITTEN_MODEL_DIR", str(tmp_path / "no-model"))

    token = "test-secret-token-8091"
    base = running_http_server(token)
    auth = {"X-Worker-Token": token}

    # 1. 鉴权拦截：缺 token 与错 token 返回 401
    status, _ = _http_json(f"{base}/internal/ai/health")
    assert status == 401
    status, _ = _http_json(f"{base}/internal/ai/health", headers={"X-Worker-Token": "wrong"})
    assert status == 401

    # 2. 健康检查
    status, body = _http_json(f"{base}/internal/ai/health", headers=auth)
    assert status == 200
    assert body["ok"] is True
    assert body["oidAvailable"] is True
    assert body["kittenAvailable"] is False

    # 3. POST /internal/ai/oid-overlay
    status, ov = _http_json(
        f"{base}/internal/ai/oid-overlay",
        method="POST",
        payload={
            "width": 200,
            "height": 160,
            "dpi": "600",
            "dotSize": "2",
            "regions": [
                {"oidNumber": 1, "x": 16, "y": 16, "w": 64, "h": 64, "priority": 1},
                {"oidNumber": 56001, "x": 120, "y": 16, "w": 48, "h": 48, "priority": 2, "entry": True},
            ],
        },
        headers=auth,
    )
    assert status == 200
    assert (ov["width"], ov["height"]) == (200, 160)
    ov_png = base64.b64decode(ov["imageBase64"])
    with Image.open(io.BytesIO(ov_png)) as im:
        assert im.mode == "RGBA"
        assert im.size == (200, 160)

    # 4. POST /internal/ai/compose-pdf
    sample_png_b64 = base64.b64encode(_make_sample_png(900, 1600)).decode("ascii")
    status, pdf_res = _http_json(
        f"{base}/internal/ai/compose-pdf",
        method="POST",
        payload={
            "pageWidthMm": 210,
            "pageHeightMm": 297,
            "imageBase64": sample_png_b64,
            "overlayBase64": ov["imageBase64"],
        },
        headers=auth,
    )
    assert status == 200
    pdf_bytes = base64.b64decode(pdf_res["pdfBase64"])
    with pymupdf.open(stream=pdf_bytes, filetype="pdf") as doc:
        assert len(doc) == 1
        assert abs(doc[0].rect.width - 595.28) < 0.5
        assert abs(doc[0].rect.height - 841.89) < 0.5

    # 5. POST /internal/ai/tts
    status, tts_res = _http_json(
        f"{base}/internal/ai/tts",
        method="POST",
        payload={"text": "apple", "voice": "Bella", "speed": 1.0},
        headers=auth,
    )
    assert status == 200
    assert tts_res["mimeType"] == "audio/mpeg"
    assert tts_res["mock"] is True
    _decode_mp3_samples(base64.b64decode(tts_res["audioBase64"]), tmp_path, "http_single.mp3")

    # 6. POST /internal/ai/tts/batch
    status, batch_res = _http_json(
        f"{base}/internal/ai/tts/batch",
        method="POST",
        payload={
            "items": [
                {"key": "cover", "text": "apple"},
                {"key": "25001", "text": "This is a apple."},
                {"key": "25002", "text": "My apple is red."},
            ],
            "voice": "Jasper",
            "speed": 1.1,
        },
        headers=auth,
    )
    assert status == 200
    assert batch_res["mimeType"] == "audio/mpeg"
    assert batch_res["mock"] is True
    assert set(batch_res["audioMap"].keys()) == {"cover", "25001", "25002"}
    for key, b64_audio in batch_res["audioMap"].items():
        _decode_mp3_samples(base64.b64decode(b64_audio), tmp_path, f"http_batch_{key}.mp3")

    # 7. 错误路径与参数校验
    status, _ = _http_json(f"{base}/internal/ai/unknown", headers=auth)
    assert status == 404
    status, _ = _http_json(f"{base}/internal/ai/tts", method="POST", payload={"text": "  "}, headers=auth)
    assert status == 400


def test_ai_http_allows_localhost_when_token_unconfigured(running_http_server):
    base = running_http_server("")
    status, body = _http_json(f"{base}/internal/ai/health")
    assert status == 200
    assert body["ok"] is True
