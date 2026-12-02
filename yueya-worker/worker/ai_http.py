"""自制教辅（一词百练）轻量内部 HTTP 服务。

使用 Python 标准库 http.server.ThreadingHTTPServer，校验 X-Worker-Token（与 WORKER_TOKEN 比对；
未配置时仅放行本机请求），默认监听 127.0.0.1:8091。

运行：python -m worker.ai_http
"""
from __future__ import annotations

import base64
import binascii
import hmac
import json
import logging
import os
import signal
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

from dotenv import load_dotenv

from . import ai_oid, tts

log = logging.getLogger("worker.ai_http")

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8091
MAX_BODY_BYTES = 64 * 1024 * 1024  # 允许高分辨率 600/1200 DPI PNG Base64 传输
LOCAL_CLIENT_HOSTS = {"127.0.0.1", "::1", "localhost"}


def _decode_base64_payload(raw: Any, field_name: str) -> bytes:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError(f"缺少有效的 {field_name}")
    s = raw.strip()
    if s.startswith("data:") and "," in s:
        s = s.split(",", 1)[1]
    try:
        return base64.b64decode(s, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError(f"{field_name} 不是有效的 Base64 数据") from exc


def get_http_port() -> int:
    raw = (os.getenv("WORKER_AI_HTTP_PORT") or "").strip()
    if not raw:
        return DEFAULT_PORT
    try:
        port = int(raw)
        if 1 <= port <= 65535:
            return port
    except ValueError:
        pass
    log.warning("无效的 WORKER_AI_HTTP_PORT=%r，使用默认端口 %d", raw, DEFAULT_PORT)
    return DEFAULT_PORT


def get_http_host() -> str:
    return (os.getenv("WORKER_AI_HTTP_HOST") or "").strip() or DEFAULT_HOST


def get_worker_token() -> str:
    return (os.getenv("WORKER_TOKEN") or "").strip()


class AiHttpServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        worker_token: str | None = None,
    ) -> None:
        self.worker_token = (get_worker_token() if worker_token is None else worker_token).strip()
        super().__init__(server_address, AiHttpRequestHandler)


class AiHttpRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: AiHttpServer

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        log.info("%s - %s", self.address_string(), format % args)

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _check_auth(self) -> bool:
        expected = self.server.worker_token
        provided = (self.headers.get("X-Worker-Token") or "").strip()
        if expected:
            if not provided or not hmac.compare_digest(provided, expected):
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid or missing X-Worker-Token"})
                return False
            return True
        client_ip = self.client_address[0] if self.client_address else ""
        if client_ip in LOCAL_CLIENT_HOSTS:
            return True
        self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "WORKER_TOKEN not configured for non-local request"})
        return False

    def _read_json_body(self) -> dict[str, Any]:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            raise ValueError("缺少 Content-Length 请求头")
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("Content-Length 无效") from exc
        if length < 0 or length > MAX_BODY_BYTES:
            raise ValueError(f"请求体过大或无效（最大 {MAX_BODY_BYTES} 字节）")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError("请求体不是合法的 JSON") from exc
        if not isinstance(data, dict):
            raise ValueError("请求体 JSON 必须为对象")
        return data

    def do_GET(self) -> None:  # noqa: N802
        if not self._check_auth():
            return
        path = urlsplit(self.path).path
        if path == "/internal/ai/health":
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "kittenAvailable": ai_oid.is_kitten_available(),
                    "oidAvailable": ai_oid.is_oid_available(),
                },
            )
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Not found: {path}"})

    def do_POST(self) -> None:  # noqa: N802
        if not self._check_auth():
            return
        path = urlsplit(self.path).path
        try:
            if path == "/internal/ai/oid-overlay":
                self._handle_oid_overlay()
            elif path == "/internal/ai/compose-pdf":
                self._handle_compose_pdf()
            elif path == "/internal/ai/tts":
                self._handle_tts()
            elif path == "/internal/ai/tts/batch":
                self._handle_tts_batch()
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Not found: {path}"})
        except (ValueError, KeyError, TypeError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except Exception as exc:  # noqa: BLE001
            log.exception("处理请求 %s 失败", path)
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})

    def _handle_oid_overlay(self) -> None:
        data = self._read_json_body()
        if "width" not in data or "height" not in data:
            raise ValueError("缺少 width 或 height 字段")
        width = int(data["width"])
        height = int(data["height"])
        dpi = data.get("dpi", "600")
        dot_size = data.get("dotSize", "2")
        regions = data.get("regions", [])

        png_bytes = ai_oid.render_oid_overlay(width, height, dpi, dot_size, regions)
        self._send_json(
            HTTPStatus.OK,
            {
                "imageBase64": base64.b64encode(png_bytes).decode("ascii"),
                "width": width,
                "height": height,
            },
        )

    def _handle_compose_pdf(self) -> None:
        data = self._read_json_body()
        if "pageWidthMm" not in data or "pageHeightMm" not in data:
            raise ValueError("缺少 pageWidthMm 或 pageHeightMm 字段")
        page_w_mm = float(data["pageWidthMm"])
        page_h_mm = float(data["pageHeightMm"])
        image_png = _decode_base64_payload(data.get("imageBase64"), "imageBase64")
        raw_overlay = data.get("overlayBase64")
        overlay_png = _decode_base64_payload(raw_overlay, "overlayBase64") if raw_overlay else None

        pdf_bytes = ai_oid.compose_single_page_pdf(page_w_mm, page_h_mm, image_png, overlay_png)
        self._send_json(
            HTTPStatus.OK,
            {
                "pdfBase64": base64.b64encode(pdf_bytes).decode("ascii"),
            },
        )

    def _handle_tts(self) -> None:
        data = self._read_json_body()
        text = data.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("缺少有效的 text 字段")
        voice = str(data.get("voice") or tts.DEFAULT_VOICE)
        speed = tts.clamp_speed(data.get("speed", 1.0))

        mp3_bytes, is_mock = ai_oid.synthesize_mp3(text, voice=voice, speed=speed)
        self._send_json(
            HTTPStatus.OK,
            {
                "audioBase64": base64.b64encode(mp3_bytes).decode("ascii"),
                "mimeType": "audio/mpeg",
                "mock": is_mock,
            },
        )

    def _handle_tts_batch(self) -> None:
        data = self._read_json_body()
        items = data.get("items")
        if not isinstance(items, list):
            raise ValueError("items 必须为数组")
        voice = str(data.get("voice") or tts.DEFAULT_VOICE)
        speed = tts.clamp_speed(data.get("speed", 1.0))

        audio_map: dict[str, str] = {}
        any_mock = False
        for idx, item in enumerate(items):
            if not isinstance(item, dict):
                raise ValueError(f"items[{idx}] 必须为对象")
            key = str(item.get("key") or "").strip()
            text = item.get("text")
            if not key:
                raise ValueError(f"items[{idx}] 缺少 key")
            if not isinstance(text, str) or not text.strip():
                raise ValueError(f"items[{idx}] 缺少有效的 text")
            mp3_bytes, is_mock = ai_oid.synthesize_mp3(text, voice=voice, speed=speed)
            audio_map[key] = base64.b64encode(mp3_bytes).decode("ascii")
            any_mock = any_mock or is_mock

        if not items:
            any_mock = not ai_oid.is_kitten_available()

        self._send_json(
            HTTPStatus.OK,
            {
                "audioMap": audio_map,
                "mimeType": "audio/mpeg",
                "mock": any_mock,
            },
        )


def create_server(
    host: str | None = None,
    port: int | None = None,
    worker_token: str | None = None,
) -> AiHttpServer:
    """创建内部 AI HTTP 服务实例（未启动循环，便于单元测试传 port=0）。"""
    bind_host = get_http_host() if host is None else host
    bind_port = get_http_port() if port is None else int(port)
    return AiHttpServer((bind_host, bind_port), worker_token=worker_token)


def main() -> None:
    load_dotenv()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    server = create_server()
    host, port = server.server_address[:2]

    def _stop(*_: object) -> None:
        log.info("收到退出信号，关闭 AI HTTP 服务")
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _stop)
    signal.signal(signal.SIGTERM, _stop)

    log.info(
        "AI HTTP 服务已监听 http://%s:%s（token=%s, oid=%s, kitten=%s）",
        host,
        port,
        "enabled" if server.worker_token else "localhost-open",
        ai_oid.is_oid_available(),
        ai_oid.is_kitten_available(),
    )
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
