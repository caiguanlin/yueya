"""NOB 点读包格式解析/构造器（PepaPage「小蝌蚪」NOB V3）。

全部规则来自对原版 PepaPage 2.3.6 nobPack.jsc 生成产物的实证差分分析
（受控样本脚本与证据见 NOB 格式研究记录），无猜测字段。

文件布局（N = 音频段总数，含入口段）：

    0x000  "NOB\\0"                         magic (4B)
    0x004  00000000
    0x008  "V3" + 0x0000                    版本 (8B)
    0x010  u32 = 176                        头部长度 HEAD_SIZE
    0x014  ASCII "20241231"                 固定 stamp (8B)
    0x01c  8B 零
    0x024  ASCII "YYYYMMDDHHMMSS"           生成时间 (14B)
    0x032  2B 零
    0x034  u32 series                       系列（小蝌蚪 54）
    0x038  u32 0
    0x03c  u32 entry_code                   书号入口码（默认 56001）
    0x040  01 00 00 01
    0x044  u32 audio_base                   音频密文区起始（动态）
    0x048  u32 0
    0x04c  u32 oid_table_offset             OID 表偏移（= align512(0xC44+28N)）
    0x050  u32 = 12*N                       OID 表字节数
    0x054  零 ... 0x06b
    0x06c  u32 文件总大小
    0x070  32B key32                        随机密钥（生成时 getRandomValues）
    0x090  零 ... 0x0af（头 176B 结束）
    0x0b0  零 ...
    0x300  64B = CHAR64 XOR audio_key       CHAR64 = "abc..z1234567890ABC..XYZ=-"
    0x340  零 ...
    0x440  JSON 描述符 2048B 定长区（NUL 补零）
           {"name":"<series>_<entry>_<title>.nob","author":"lddpK5vYoNC","press":"xiaokedou"}
    0xc40  u32 headerCrc = nobCrc32(文件前 0xC40 字节)
    0xc44  索引记录 28B * N（行序按 oid 升序）：
           [0:4]   u32 = 12
           [4:6]   u16 类型：0x0102 内容段 / 0x0101 入口段
           [6:8]   u16 = 0
           [8:12]  u32 = 0
           [12:16] u32 = 记录自身地址 + 0x14
           [16:20] u32 = 1
           [20:24] u32 段起始偏移（合并音频流内；入口段=0，内容段自入口段大小起累计）
           [24:28] u32 段大小（原始 MP3 字节数）
    记录区结束 align512 → OID 表 12B * N：
           [u32 oid][u16 flag(入口=0x0007, 内容=0x0001)][u16 =12][u32 记录指针]
    OID 表结束处紧接 12B "COMMON_AUDIO" 标记，随后零填充到 audio_base。
    audio_base = oid_table_offset + 12*N + 4112
    音频密文：物理流=入口段在最前（start=0）、内容段按码升序随后；各段紧密
    拼接；每段独立以 audio_key = key32 XOR CONST32 做 32B 周期 XOR。
    CONST32 = a61b2a170d176d062f8810506e19280a121b9e170d176d062f3c10e46e19280a
    末尾 128B tail：对 [0xC44, len-128) 区间按 i%128 折叠 XOR（out[i%128]^=v）。

无入口段的包（cover 缺失）同样可解析：N 仅为内容段数，无入口条目，
原版会把最后一个内容段标为入口类型/入口 flag（解析保持原样透出）。
NOB 要求内容码值连续；build_nob 只接受已补齐的连续 audios，调用方
（export 层）负责以静音段补齐空洞与入口音频。
"""

from __future__ import annotations

import json
import os
import struct
from dataclasses import dataclass, field
from datetime import datetime

NOB_MAGIC = b"NOB\x00"
NOB_VERSION = b"V3\x00\x00\x00\x00\x00\x00"
STAMP = b"20241231"
HEAD_SIZE = 176
HEADER_CONST_0x40 = b"\x01\x00\x00\x01"
KEY32_OFFSET = 0x70
HASH64_OFFSET = 0x300
JSON_DESC_OFFSET = 0x440
JSON_DESC_SIZE = 2048
HEADER_CRC_OFFSET = 0xC40          # headerCrc 字段（原版 HEAD_CRC_OFF=3136）
HEADER_CRC_COVER = 0xC40           # headerCrc 输入 = 文件前 0xC40 字节
INDEX_RECORD_OFFSET = 0xC44
RECORD_SIZE = 28
OID_TABLE_EXTRA = 4112             # audio_base = oid_off + 12N + 4112
TAIL_SIZE = 128
CHAR64 = b"abcdefghijklmnopqrstuvwxyz1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ=-"
CONST32 = bytes.fromhex(
    "a61b2a170d176d062f8810506e19280a121b9e170d176d062f3c10e46e19280a"
)
RECORD_TYPE_CONTENT = 0x0102
RECORD_TYPE_ENTRY = 0x0101
OID_FLAG_ENTRY = 0x0007
OID_FLAG_CONTENT = 0x0001
DEFAULT_AUTHOR = "lddpK5vYoNC"
DEFAULT_PRESS = "xiaokedou"
DEFAULT_SERIES = 54

# 文件最小可解析长度：记录区首记录 + OID 表起始页 + 尾块
_MIN_LEN = INDEX_RECORD_OFFSET + RECORD_SIZE + 512 + TAIL_SIZE


class NobFormatError(ValueError):
    """NOB 结构不符合已实证格式时抛出。"""


def _build_nob_crc_table() -> list[int]:
    """原版 CRC_T：标准 reflected CRC32 表（poly 0xEDB88320），
    但表项 [150] 被原版改为 0x256C3671（标准值 0x196C3671）——
    差异经 Inspector 提取原版表确认，编码/解码必须复刻。"""
    table = []
    for i in range(256):
        c = i
        for _ in range(8):
            c = ((c >> 1) ^ 0xEDB88320) & 0xFFFFFFFF if c & 1 else (c >> 1)
        table.append(c)
    table[150] = 0x256C3671
    return table


CRC_T = _build_nob_crc_table()


def nob_crc32(data: bytes, length: int | None = None) -> int:
    """原版 nobCrc32(bytes, length)：初值 0，无 final xor，逐字节
    c = CRC_T[(c ^ byte) & 0xFF] ^ ((signed32(c) >> 8) & 0xFFFFFFFF)。
    JS 端 c 为 int32，>>8 是算术移位，此处以补码语义复刻。"""
    if length is None:
        length = len(data)
    c = 0
    for i in range(length):
        v = data[i]
        c_signed = c - 0x100000000 if c >= 0x80000000 else c
        c = (CRC_T[(c ^ v) & 0xFF] ^ ((c_signed >> 8) & 0xFFFFFFFF)) & 0xFFFFFFFF
    return c


def tail_fold(data: bytes) -> bytes:
    """NOB 尾部校验块：对 [0xC44, len-128) 区间按 i%128 折叠 XOR。"""
    out = bytearray(TAIL_SIZE)
    for i, v in enumerate(data[INDEX_RECORD_OFFSET: len(data) - TAIL_SIZE]):
        out[i % TAIL_SIZE] ^= v
    return bytes(out)


def xor_bytes(data: bytes, key: bytes) -> bytes:
    """以 key 32B 周期 XOR（NOB 段加密/解密共用）。"""
    n = len(key)
    full = (len(data) // n) * n
    out = bytearray(data)
    for i in range(0, full, n):
        for j in range(n):
            out[i + j] = data[i + j] ^ key[j]
    for i in range(full, len(data)):
        out[i] = data[i] ^ key[i % n]
    return bytes(out)


def audio_key_from(key32: bytes) -> bytes:
    """audio_key = key32 XOR CONST32（实证规则）。"""
    if len(key32) != 32:
        raise NobFormatError("key32 must be 32 bytes")
    return bytes(a ^ b for a, b in zip(key32, CONST32))


def nob_filename(title: str, entry_code: int, series: int = DEFAULT_SERIES) -> str:
    """NOB 落盘文件名：<series>_<entry_code>_<title>.nob（title 非法字符替换）。"""
    return f"{series}_{entry_code}_{_sanitize_file_part(title)}.nob"


def _sanitize_file_part(title: str) -> str:
    """文件名非法字符替换（对应原版 sanitizeFilePart 的保守实现）。"""
    bad = '\\/:*?"<>|\r\n\t'
    out = "".join("_" if ch in bad else ch for ch in title).strip()
    return out or "untitled"


@dataclass
class NobSegment:
    oid: int
    is_entry: bool
    start: int              # 合并音频流内偏移
    size: int               # 原始 MP3 字节数
    record_offset: int      # 28B 记录在文件中的偏移
    data: bytes             # 解密后的原始 MP3 字节


@dataclass
class NobFile:
    data: bytes
    series: int
    entry_code: int
    generated_at: str
    file_size_field: int
    key32: bytes
    audio_key: bytes
    audio_base: int
    oid_table_offset: int
    segments: list[NobSegment] = field(default_factory=list)
    json_desc: dict | None = None
    json_desc_raw: bytes = b""
    header_crc: bytes = b""   # 0xC40 4B = nobCrc32(文件前 0xC40 字节)
    hash64: bytes = b""       # 0x300 64B = CHAR64 XOR audio_key
    tail: bytes = b""         # 末尾 128B = xor-fold([0xC44, len-128))

    @property
    def entry_segment(self) -> NobSegment | None:
        for seg in self.segments:
            if seg.is_entry:
                return seg
        return None

    def content_segments(self) -> list[NobSegment]:
        return [s for s in self.segments if not s.is_entry]


def _u16(buf: bytes, off: int) -> int:
    return struct.unpack_from("<H", buf, off)[0]


def _u32(buf: bytes, off: int) -> int:
    return struct.unpack_from("<I", buf, off)[0]


def parse_nob(data: bytes) -> NobFile:
    if len(data) < _MIN_LEN:
        raise NobFormatError(f"file too small: {len(data)} bytes")
    if data[0:4] != NOB_MAGIC:
        raise NobFormatError(f"bad magic {data[0:4]!r}")
    if data[8:16] != NOB_VERSION:
        raise NobFormatError(f"bad version {data[8:16]!r}")
    if _u32(data, 0x10) != HEAD_SIZE:
        raise NobFormatError("unexpected head size")

    stamp = data[0x14:0x1C]
    generated_at = data[0x24:0x32].decode("ascii", "replace")
    series = _u32(data, 0x34)
    entry_code = _u32(data, 0x3C)
    if data[0x40:0x44] != HEADER_CONST_0x40:
        raise NobFormatError("unexpected const @0x40")
    audio_base = _u32(data, 0x44)
    oid_off = _u32(data, 0x4C)
    oid_bytes = _u32(data, 0x50)
    file_size_field = _u32(data, 0x6C)
    key32 = data[KEY32_OFFSET:KEY32_OFFSET + 32]
    if oid_bytes % 12 != 0:
        raise NobFormatError("oid table size not multiple of 12")
    n = oid_bytes // 12
    if oid_off + oid_bytes > len(data):
        raise NobFormatError("oid table beyond file end")

    hash64 = data[HASH64_OFFSET:HASH64_OFFSET + 64]
    json_raw = data[JSON_DESC_OFFSET:JSON_DESC_OFFSET + JSON_DESC_SIZE]
    header_crc = data[HEADER_CRC_OFFSET:HEADER_CRC_OFFSET + 4]

    # JSON 描述符（NUL 截断）
    desc = None
    try:
        desc = json.loads(json_raw.split(b"\x00", 1)[0].decode("utf-8"))
    except Exception:
        desc = None

    # 布局自洽性（实证公式）
    expect_oid_off = -(-(INDEX_RECORD_OFFSET + RECORD_SIZE * n) // 512) * 512
    if oid_off != expect_oid_off:
        raise NobFormatError(
            f"oid table offset {oid_off:#x} != expected {expect_oid_off:#x}"
        )
    expect_audio_base = oid_off + oid_bytes + OID_TABLE_EXTRA
    if audio_base != expect_audio_base:
        raise NobFormatError(
            f"audio base {audio_base:#x} != expected {expect_audio_base:#x}"
        )

    # OID 表
    oids = []
    for i in range(n):
        off = oid_off + i * 12
        oid = _u32(data, off)
        flag = _u16(data, off + 4)
        rec_len = _u16(data, off + 6)
        ptr = _u32(data, off + 8)
        oids.append((oid, flag, rec_len, ptr))

    # 索引记录 + 解密音频
    audio_key = audio_key_from(key32)
    audio_end = len(data) - TAIL_SIZE
    segments: list[NobSegment] = []
    for row, (oid, flag, rec_len, ptr) in enumerate(oids):
        expect_ptr = INDEX_RECORD_OFFSET + RECORD_SIZE * row
        if ptr != expect_ptr:
            raise NobFormatError(
                f"oid {oid}: record ptr {ptr:#x} != expected {expect_ptr:#x}"
            )
        if ptr + RECORD_SIZE > audio_end:
            raise NobFormatError(f"oid {oid}: record beyond audio area")
        rec_len_field = _u32(data, ptr)
        if rec_len_field != 12 or rec_len != 12:
            raise NobFormatError(f"oid {oid}: record lengths {rec_len_field}/{rec_len} != 12")
        r_type = _u16(data, ptr + 4)
        r_pad = _u16(data, ptr + 6)
        r_zero = _u32(data, ptr + 8)
        r_self = _u32(data, ptr + 12)      # 记录自身地址 + 0x14
        r_one = _u32(data, ptr + 16)
        r_start = _u32(data, ptr + 20)
        r_size = _u32(data, ptr + 24)
        if r_pad != 0 or r_zero != 0 or r_one != 1:
            raise NobFormatError(f"oid {oid}: unexpected record fields {r_pad},{r_zero},{r_one}")
        if r_self != ptr + 0x14:
            raise NobFormatError(f"oid {oid}: record self field {r_self:#x} != {ptr + 0x14:#x}")
        is_entry = r_type == RECORD_TYPE_ENTRY
        if flag == OID_FLAG_ENTRY and not is_entry:
            raise NobFormatError(f"oid {oid}: oid flag entry but record type content")
        if flag == OID_FLAG_CONTENT and is_entry:
            raise NobFormatError(f"oid {oid}: oid flag content but record type entry")
        seg_off = audio_base + r_start
        if seg_off + r_size > audio_end:
            raise NobFormatError(f"oid {oid}: audio segment beyond audio area")
        cipher = data[seg_off:seg_off + r_size]
        plain = xor_bytes(cipher, audio_key)
        segments.append(NobSegment(oid, is_entry, r_start, r_size, ptr, plain))

    # 段起始链：物理流无缝覆盖（0 起，按 start 排序后首尾相接）。
    # 有入口段时入口密文物理在流首（start=0），内容段按码升序随后；
    # 无入口段时内容段按码升序铺满全流，且原版会把最后一个内容段
    # 标为入口类型(0x0101)/入口flag(0x0007)（实测 edge-nocover 样本）。
    ordered = sorted(segments, key=lambda s: s.start)
    pos = 0
    chain_ok = True
    for seg in ordered:
        if seg.start != pos:
            chain_ok = False
        pos += seg.size
    if not chain_ok:
        raise NobFormatError("segment start chain mismatch")

    tail = data[len(data) - TAIL_SIZE:] if len(data) >= TAIL_SIZE else b""

    return NobFile(
        data=data,
        series=series,
        entry_code=entry_code,
        generated_at=generated_at,
        file_size_field=file_size_field,
        key32=key32,
        audio_key=audio_key,
        audio_base=audio_base,
        oid_table_offset=oid_off,
        segments=segments,
        json_desc=desc,
        json_desc_raw=json_raw,
        header_crc=header_crc,
        hash64=hash64,
        tail=tail,
    )


def validate_nob(data: bytes) -> NobFile:
    """校验 NOB：通过返回 NobFile；失败抛 NobFormatError（附全部问题）。"""
    problems: list[str] = []
    nob: NobFile | None = None
    try:
        nob = parse_nob(data)
    except NobFormatError as exc:
        problems.append(str(exc))
    if nob is not None:
        if nob.file_size_field != len(data):
            problems.append(f"file size field {nob.file_size_field} != actual {len(data)}")
        expect_hash64 = xor_bytes(CHAR64, nob.audio_key)
        if nob.hash64 != expect_hash64:
            problems.append("hash64 @0x300 != CHAR64 xor audio_key")
        if nob.data[0x14:0x1C] != STAMP:
            problems.append(f"stamp {nob.data[0x14:0x1C]!r} != {STAMP!r}")
        expect_hcrc = nob_crc32(nob.data, HEADER_CRC_COVER)
        if int.from_bytes(nob.header_crc, "little") != expect_hcrc:
            problems.append(
                f"headerCrc {nob.header_crc.hex()} != nobCrc32(head 0xC40) {expect_hcrc:08x}"
            )
        expect_tail = tail_fold(nob.data)
        if nob.tail != expect_tail:
            problems.append("tail != xor-fold(data[0xC44:len-128])")
    if problems:
        raise NobFormatError("; ".join(problems))
    return nob


def build_nob(
    title: str,
    entry_code: int,
    audios: dict[int, bytes],
    cover: bytes | None = None,
    series: int = DEFAULT_SERIES,
    key32: bytes | None = None,
    generated_at: str | None = None,
) -> bytes:
    """构造 NOB 点读包字节流（格式规则全部为原版产物实证）。

    audios: {内容码: MP3 字节}，内容码必须连续（调用方先以静音补齐空洞）；
    cover: 入口音频（入口码对应音频；调用方保证提供，None 则无入口段）。
    key32: 32B 随机密钥，缺省 os.urandom；测试可注入固定值。
    返回完整 NOB 字节流（含 headerCrc 与尾 128B xor-fold 校验）。
    """
    if key32 is None:
        key32 = os.urandom(32)
    if len(key32) != 32:
        raise NobFormatError("key32 must be 32 bytes")
    oids = sorted(audios)
    if not oids:
        raise NobFormatError("no content audios")
    if oids != list(range(oids[0], oids[0] + len(oids))):
        gaps = [c for c in range(oids[0], oids[-1] + 1) if c not in audios]
        raise NobFormatError(
            f"content codes must be contiguous; missing {gaps[:8]}"
            + ("..." if len(gaps) > 8 else "")
        )
    if len(oids) + (1 if cover is not None else 0) > 1000:
        raise NobFormatError("too many audio segments")

    audio_key = audio_key_from(key32)
    # 物理流：入口段密文在流首（start=0），内容段按码升序随后
    stream: list[tuple[int, bool, bytes]] = []
    if cover is not None:
        stream.append((entry_code, True, bytes(cover)))
    for oid in oids:
        stream.append((oid, False, bytes(audios[oid])))

    n = len(stream)
    oid_off = -(-(INDEX_RECORD_OFFSET + RECORD_SIZE * n) // 512) * 512
    audio_base = oid_off + 12 * n + OID_TABLE_EXTRA
    total_audio = sum(len(p) for _, _, p in stream)
    file_size = audio_base + total_audio + TAIL_SIZE

    buf = bytearray(file_size)
    buf[0:4] = NOB_MAGIC
    buf[8:16] = NOB_VERSION
    buf[0x10:0x14] = HEAD_SIZE.to_bytes(4, "little")
    buf[0x14:0x1C] = STAMP
    if generated_at is None:
        generated_at = datetime.now().strftime("%Y%m%d%H%M%S")
    buf[0x24:0x32] = generated_at.encode("ascii")
    buf[0x34:0x38] = series.to_bytes(4, "little")
    buf[0x3C:0x40] = entry_code.to_bytes(4, "little")
    buf[0x40:0x44] = HEADER_CONST_0x40
    buf[0x44:0x48] = audio_base.to_bytes(4, "little")
    buf[0x4C:0x50] = oid_off.to_bytes(4, "little")
    buf[0x50:0x54] = (12 * n).to_bytes(4, "little")
    buf[0x6C:0x70] = file_size.to_bytes(4, "little")
    buf[KEY32_OFFSET:KEY32_OFFSET + 32] = key32
    buf[HASH64_OFFSET:HASH64_OFFSET + 64] = xor_bytes(CHAR64, audio_key)

    desc = json.dumps(
        {"name": nob_filename(title, entry_code, series),
         "author": DEFAULT_AUTHOR, "press": DEFAULT_PRESS},
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    if len(desc) >= JSON_DESC_SIZE:
        raise NobFormatError("descriptor json too long")
    buf[JSON_DESC_OFFSET:JSON_DESC_OFFSET + len(desc)] = desc

    # 音频密文与 start 链：入口段 start=0，内容段 start = 入口段大小 + 之前内容段累计
    cipher_parts = []
    starts: dict[int, int] = {}
    entry_size = len(cover) if cover is not None else 0
    running = 0
    for oid, is_entry, payload in stream:
        starts[oid] = 0 if is_entry else entry_size + running
        cipher_parts.append(xor_bytes(payload, audio_key))
        if not is_entry:
            running += len(payload)

    buf[audio_base:audio_base + total_audio] = b"".join(cipher_parts)

    # 索引记录与 OID 表：行序均按 oid 升序（原版实证）
    order = sorted(range(len(stream)), key=lambda i: stream[i][0])
    for row, i in enumerate(order):
        oid, is_entry, payload = stream[i]
        ptr = INDEX_RECORD_OFFSET + RECORD_SIZE * row
        rec = bytearray(RECORD_SIZE)
        rec[0:4] = (12).to_bytes(4, "little")
        rec[4:6] = (RECORD_TYPE_ENTRY if is_entry else RECORD_TYPE_CONTENT).to_bytes(2, "little")
        rec[12:16] = (ptr + 0x14).to_bytes(4, "little")
        rec[16:20] = (1).to_bytes(4, "little")
        rec[20:24] = starts[oid].to_bytes(4, "little")
        rec[24:28] = len(payload).to_bytes(4, "little")
        buf[ptr:ptr + RECORD_SIZE] = rec
        off = oid_off + 12 * row
        buf[off:off + 4] = oid.to_bytes(4, "little")
        buf[off + 4:off + 6] = (OID_FLAG_ENTRY if is_entry else OID_FLAG_CONTENT).to_bytes(2, "little")
        buf[off + 6:off + 8] = (12).to_bytes(2, "little")
        buf[off + 8:off + 12] = ptr.to_bytes(4, "little")

    common_pos = oid_off + 12 * n
    buf[common_pos:common_pos + 12] = b"COMMON_AUDIO"

    buf[HEADER_CRC_OFFSET:HEADER_CRC_OFFSET + 4] = nob_crc32(bytes(buf), HEADER_CRC_COVER).to_bytes(4, "little")
    buf[file_size - TAIL_SIZE:] = tail_fold(bytes(buf))
    return bytes(buf)
