"""为前端无音频铺码表单预生成 8 个 KittenTTS 音色的静态试听样本（MP3）。

运行示例：
  cd yueya-worker
  $env:KITTEN_MODEL_DIR="./models/kitten-tts-micro"
  .\\.venv\\Scripts\\python.exe tools/gen_tts_samples.py
"""
from __future__ import annotations

import argparse
import sys
import tempfile
import wave
from pathlib import Path

import av

WORKER = Path(__file__).resolve().parents[1]
REPO = WORKER.parent
sys.path.insert(0, str(WORKER))

from worker import tts  # noqa: E402

DEFAULT_SAMPLE_TEXT = "Good morning! Let's read a wonderful story together."
DEFAULT_OUT_DIR = REPO / "yueya-web" / "public" / "tts-samples"


def wav_to_mp3(wav_path: Path, mp3_path: Path, bit_rate: int = 64000) -> float:
    """使用 PyAV (libmp3lame) 把 24kHz 单声道 WAV 编码为 MP3，返回音频时长（秒）。"""
    with wave.open(str(wav_path), "rb") as w:
        duration = w.getnframes() / float(w.getframerate())

    mp3_path.parent.mkdir(parents=True, exist_ok=True)
    with av.open(str(wav_path)) as inp, av.open(str(mp3_path), mode="w", format="mp3") as out:
        in_stream = inp.streams.audio[0]
        out_stream = out.add_stream("libmp3lame", rate=in_stream.rate)
        out_stream.layout = "mono"
        out_stream.bit_rate = bit_rate

        resampler = av.AudioResampler(format="s16p", layout="mono", rate=in_stream.rate)
        for frame in inp.decode(in_stream):
            for rframe in resampler.resample(frame):
                for packet in out_stream.encode(rframe):
                    out.mux(packet)
        for rframe in resampler.resample(None):
            for packet in out_stream.encode(rframe):
                out.mux(packet)
        for packet in out_stream.encode(None):
            out.mux(packet)

    return duration


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="预生成 8 个 KittenTTS 声线的 MP3 试听样本")
    ap.add_argument("--text", default=DEFAULT_SAMPLE_TEXT, help="试听英文样句")
    ap.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR, help="输出目录")
    ap.add_argument("--bit-rate", type=int, default=64000, help="MP3 码率（默认 64000）")
    args = ap.parse_args(argv)

    print("模型目录:", tts.model_dir())
    print("输出目录:", args.out_dir)
    print("试听文本:", args.text)

    with tempfile.TemporaryDirectory(prefix="tts-samples-") as tmp_dir:
        tmp = Path(tmp_dir)
        for voice in tts.VOICES:
            wav_path = tmp / f"{voice}.wav"
            mp3_path = args.out_dir / f"{voice}.mp3"
            tts.synthesize(args.text, wav_path, voice=voice, speed=1.0)
            duration = wav_to_mp3(wav_path, mp3_path, bit_rate=args.bit_rate)
            size_kb = mp3_path.stat().st_size / 1024
            print(f"  {voice:<8} -> {mp3_path.name:<12} {duration:.2f}s  {size_kb:.1f} KB")

    print("全部音色试听样本生成完成。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
