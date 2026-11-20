"""worker.nob（NOB 点读包解析/构造）测试。

全部规则均来自对原版 PepaPage 2.3.6 nobPack.jsc 生成产物的实证差分：
- key32 随机存放头部 0x70；音频密钥 = key32 XOR CONST32（32B 周期 XOR，逐段重置）
- 头部 0x300 = CHAR64 XOR audio_key
- headerCrc @0xC40 = nobCrc32(文件前 0xC40 字节)，CRC_T[150] 被原版篡改为 0x256C3671
- 布局：oidOff = align512(0xC44+28N)；audioBase = oidOff + 12N + 4112
- 尾 128B = xor-fold(data[0xC44:len-128])

测试自足：固定 key32/generated_at 下 build_nob 输出确定，可做向量断言。
"""

import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from worker.nob import (  # noqa: E402
    CHAR64,
    CONST32,
    CRC_T,
    HEADER_CRC_COVER,
    NobFormatError,
    audio_key_from,
    build_nob,
    nob_crc32,
    nob_filename,
    parse_nob,
    validate_nob,
    xor_bytes,
)

FIXED_KEY = bytes(range(32))
FIXED_TS = "20260101000000"


def _std_crc32(data: bytes) -> int:
    """标准 reflected CRC32（poly 0xEDB88320，无表篡改）用于反证。"""
    table = []
    for i in range(256):
        c = i
        for _ in range(8):
            c = ((c >> 1) ^ 0xEDB88320) & 0xFFFFFFFF if c & 1 else c >> 1
        table.append(c)
    c = 0xFFFFFFFF
    for v in data:
        c = table[(c ^ v) & 0xFF] ^ (c >> 8)
    return c ^ 0xFFFFFFFF


def _sample_inputs():
    cover = b"ID3cover-audio" + bytes(64)
    a1 = b"ID3content-25002" + bytes(64)
    a2 = b"ID3content-25003" + bytes(64)
    return cover, {25002: a1, 25003: a2}


class TestNobCrc32:
    def test_tampered_table_entry(self):
        assert CRC_T[150] == 0x256C3671

    def test_check_value_123456789(self):
        # 原版 nobCrc32('123456789', 9) 实测值
        assert nob_crc32(b"123456789", 9) == 49914

    def test_differs_from_standard_crc32(self):
        assert nob_crc32(b"123456789", 9) != _std_crc32(b"123456789")


class TestAudioKey:
    def test_audio_key_is_key32_xor_const32(self):
        ak = audio_key_from(FIXED_KEY)
        assert ak == bytes(a ^ b for a, b in zip(FIXED_KEY, CONST32))

    def test_xor_roundtrip(self):
        ak = audio_key_from(FIXED_KEY)
        data = bytes(range(256))
        assert xor_bytes(xor_bytes(data, ak), ak) == data


class TestNobFilename:
    def test_filename_format(self):
        assert nob_filename("样本A", 56041) == "54_56041_样本A.nob"

    def test_sanitize(self):
        assert "/" not in nob_filename('a/b:c', 56041)


class TestBuildParseRoundtrip:
    def test_with_entry(self):
        cover, audios = _sample_inputs()
        raw = build_nob("样本A", 56041, audios, cover, key32=FIXED_KEY, generated_at=FIXED_TS)
        nob = parse_nob(raw)
        assert [s.oid for s in nob.segments] == [25002, 25003, 56041]
        got = {s.oid: s.data for s in nob.segments}
        assert got[25002] == audios[25002]
        assert got[25003] == audios[25003]
        assert nob.entry_segment.data == cover
        assert nob.series == 54
        assert nob.entry_code == 56041
        assert nob.json_desc["name"] == "54_56041_样本A.nob"
        assert nob.json_desc["press"] == "xiaokedou"
        assert validate_nob(raw).entry_code == 56041

    def test_without_entry(self):
        _, audios = _sample_inputs()
        raw = build_nob("无入口", 56041, audios, None, key32=FIXED_KEY, generated_at=FIXED_TS)
        nob = parse_nob(raw)
        got = {s.oid: s.data for s in nob.segments}
        assert got[25002] == audios[25002]
        assert got[25003] == audios[25003]
        assert nob.entry_segment is None
        assert validate_nob(raw) is not None

    def test_header_fields(self):
        cover, audios = _sample_inputs()
        raw = build_nob("样本A", 56041, audios, cover, key32=FIXED_KEY, generated_at=FIXED_TS)
        import struct
        assert raw[0:4] == b"NOB\x00"
        assert raw[8:10] == b"V3"
        assert raw[0x14:0x1C] == b"20241231"
        assert raw[0x24:0x32] == FIXED_TS.encode()
        assert struct.unpack_from("<I", raw, 0x34)[0] == 54
        assert struct.unpack_from("<I", raw, 0x3C)[0] == 56041
        oid_off = struct.unpack_from("<I", raw, 0x4C)[0]
        audio_base = struct.unpack_from("<I", raw, 0x44)[0]
        assert oid_off == -(-(0xC44 + 28 * 3) // 512) * 512
        assert audio_base == oid_off + 36 + 4112
        assert struct.unpack_from("<I", raw, 0x6C)[0] == len(raw)
        assert raw[0x70:0x90] == FIXED_KEY
        assert raw[0x300:0x340] == xor_bytes(CHAR64, audio_key_from(FIXED_KEY))
        assert b"COMMON_AUDIO" in raw

    def test_random_key_unique_outputs(self):
        cover, audios = _sample_inputs()
        a = build_nob("样本A", 56041, audios, cover)
        b = build_nob("样本A", 56041, audios, cover)
        assert a != b
        assert parse_nob(a).key32 != parse_nob(b).key32


class TestValidation:
    def test_validate_accepts_valid(self):
        cover, audios = _sample_inputs()
        raw = build_nob("样本A", 56041, audios, cover, key32=FIXED_KEY, generated_at=FIXED_TS)
        validate_nob(raw)

    def test_validate_raises_on_bad_magic(self):
        cover, audios = _sample_inputs()
        raw = bytearray(build_nob("样本A", 56041, audios, cover, key32=FIXED_KEY, generated_at=FIXED_TS))
        raw[0:4] = b"NOX\x00"
        with pytest.raises(NobFormatError):
            validate_nob(bytes(raw))

    def test_validate_raises_on_tail_corruption(self):
        cover, audios = _sample_inputs()
        raw = bytearray(build_nob("样本A", 56041, audios, cover, key32=FIXED_KEY, generated_at=FIXED_TS))
        raw[-1] ^= 0xFF
        with pytest.raises(NobFormatError):
            validate_nob(bytes(raw))

    def test_validate_raises_on_header_crc_corruption(self):
        cover, audios = _sample_inputs()
        raw = bytearray(build_nob("样本A", 56041, audios, cover, key32=FIXED_KEY, generated_at=FIXED_TS))
        raw[0xC42] ^= 0xFF
        with pytest.raises(NobFormatError):
            validate_nob(bytes(raw))

    def test_build_rejects_gaps(self):
        _, audios = _sample_inputs()
        with pytest.raises(NobFormatError):
            build_nob("样本A", 56041, {25002: b"x", 25005: b"y"})


class TestDeterministicVector:
    """固定 key/时间下头部确定性字段向量（防止未来改动破坏格式）。"""

    def test_head_vector(self):
        cover, audios = _sample_inputs()
        raw = build_nob("样本A", 56041, audios, cover, key32=FIXED_KEY, generated_at=FIXED_TS)
        # 头部 0..0x34 与 0x3C..0x70 与 key/时间相关区之外应完全确定
        assert raw[0x00:0x24] == (
            b"NOB\x00\x00\x00\x00\x00V3\x00\x00\x00\x00\x00\x00\xb0\x00\x00\x00"
            b"20241231\x00\x00\x00\x00\x00\x00\x00\x00"
        )
        assert raw[0x34:0x3C] == (54).to_bytes(4, "little") + b"\x00\x00\x00\x00"
        assert raw[0x40:0x44] == b"\x01\x00\x00\x01"
        # oid 表首条（oid 升序）
        import struct
        oid_off = struct.unpack_from("<I", raw, 0x4C)[0]
        assert raw[oid_off:oid_off + 12] == (
            (25002).to_bytes(4, "little") + (1).to_bytes(2, "little")
            + (12).to_bytes(2, "little") + (0xC44).to_bytes(4, "little")
        )


if __name__ == "__main__":
    sys.exit(pytest.main([__file__]))
