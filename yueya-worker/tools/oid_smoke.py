"""生成独立的小蝌蚪测码包：入口四声，三个内容区域分别一声、两声、三声。

使用全合成页面和音频，不需要模型、原书或 OSS。输出目录必须不存在。
运行：python -m tools.oid_smoke --output tmp/oid-check --entry-code 56041
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import pymupdf

from worker import audio, export
from worker.storage import LocalStorage


def tone(count: int) -> bytes:
    rate = audio.TARGET_RATE
    t = np.arange(int(rate * 0.25)) / rate
    envelope = np.minimum(1, np.minimum(t / 0.02, (0.25 - t) / 0.02))
    beep = (np.sin(2 * np.pi * 660 * t) * envelope * 10000).astype(np.int16)
    gap = np.zeros(int(rate * 0.2), dtype=np.int16)
    samples = np.concatenate([gap] + [part for _ in range(count) for part in (beep, gap)])
    return audio.wav_bytes(samples, rate)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--entry-code", type=int, default=56041)
    parser.add_argument("--dpi", choices=("600", "1200"), default="600")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    storage = LocalStorage(args.output / "source")
    doc = pymupdf.open()
    page = doc.new_page(width=595.2756, height=841.8898)
    page.insert_text((45, 48), "YUEYA / OID PRINT TEST", fontsize=18)
    page.insert_text((45, 75), "Print at actual size (100%). Tap ENTRY first (four beeps).", fontsize=10)
    page.insert_text((45, 94), f"Entry: {args.entry_code} | {args.dpi} dpi | 2-pixel dots", fontsize=10)
    page.insert_text((45, 113), "Then tap 1 / 2 / 3: expect one / two / three beeps.", fontsize=10)
    entries = []
    for index, count in enumerate((4, 1, 2, 3)):
        y = 155 + index * 145
        rect = pymupdf.Rect(55, y, 175, y + 95)
        page.draw_rect(rect, color=(0.75, 0.75, 0.75), width=0.5)
        label = "ENTRY / 4 BEEPS" if index == 0 else f"{count} / {count} BEEP(S)"
        page.insert_text((200, y + 30), label, fontsize=16)
        name = f"tone-{count}.wav"
        storage.write_bytes(name, tone(count))
        entries.append({"fileName": name, "pageIndex": 1,
                        "box": {"x": rect.x0 * 2, "y": rect.y0 * 2,
                                "width": rect.width * 2, "height": rect.height * 2}})
    page.draw_line((350, 785), (350 + 50 * export.MM, 785), color=(0, 0, 0), width=0.5)
    page.insert_text((350, 800), "Scale check: 50 mm", fontsize=10)
    storage.write_bytes("book.pdf", doc.tobytes())
    doc.close()
    storage.write_json("book-ocr.json", {"pages": [{"index": 1, "width": 1190.5512, "height": 1683.7796}]})
    storage.write_json("book-audio-mapping.json", {"entries": entries})
    storage.write_json("aux-code.json", {"enabled": True, "entryCode": args.entry_code,
                                        "entryBoxKey": "multi:tone-4.wav", "boxPadding": "0",
                                        "dpi": args.dpi, "dotSize": "2", "bindingPageNumbers": False})
    work = args.output / "work"
    work.mkdir()
    result = export.run_export(storage, {"audioMode": "multi", "title": "Yueya-OID-Test"}, "test", "oid_zip", work)
    destination = args.output / "Yueya-OID-Test.zip"
    destination.write_bytes(storage.read_bytes(result["fileKey"]))
    print(json.dumps({"path": str(destination.resolve()), **result}, ensure_ascii=False))


if __name__ == "__main__":
    main()
