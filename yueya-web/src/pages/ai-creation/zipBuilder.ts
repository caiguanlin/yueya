/**
 * 零第三方依赖的标准 ZIP 打包与解包器（支持 UTF-8 文件名、CRC32、Store 打包，以及 Store/Deflate 解包）。
 */

export interface ZipEntryInput {
  name: string
  data: Uint8Array
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function getDosDateTime(date: Date = new Date()): { time: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear())
  const month = date.getMonth() + 1
  const day = date.getDate()
  const hours = date.getHours()
  const minutes = date.getMinutes()
  const seconds = Math.floor(date.getSeconds() / 2)
  const time = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f)
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f)
  return { time, dosDate }
}

/** 构造标准 ZIP 字节数组（Store 模式，UTF-8 flag 0x0800），兼容 Windows 资源管理器与 Python zipfile。 */
export function buildZipBytes(entries: ZipEntryInput[], modDate: Date = new Date()): Uint8Array {
  const encoder = new TextEncoder()
  const { time, dosDate } = getDosDateTime(modDate)
  const UTF8_FLAG = 0x0800

  // 同名条目按后写覆盖前写，与规格“最后写入者生效”一致
  const deduped = new Map<string, Uint8Array>()
  for (const entry of entries) {
    const normalized = entry.name.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!normalized) continue
    deduped.set(normalized, entry.data)
  }

  interface PreparedEntry {
    nameBytes: Uint8Array
    data: Uint8Array
    crc: number
    localHeaderOffset: number
  }

  const prepared: PreparedEntry[] = []
  let localSectionSize = 0
  let centralDirSize = 0

  for (const [name, data] of deduped.entries()) {
    const nameBytes = encoder.encode(name)
    prepared.push({
      nameBytes,
      data,
      crc: crc32(data),
      localHeaderOffset: localSectionSize,
    })
    localSectionSize += 30 + nameBytes.length + data.length
    centralDirSize += 46 + nameBytes.length
  }

  const totalSize = localSectionSize + centralDirSize + 22
  const out = new Uint8Array(totalSize)
  const view = new DataView(out.buffer)

  let offset = 0
  for (const item of prepared) {
    // Local File Header (0x04034b50)
    view.setUint32(offset, 0x04034b50, true)
    view.setUint16(offset + 4, 20, true) // version needed: 2.0
    view.setUint16(offset + 6, UTF8_FLAG, true)
    view.setUint16(offset + 8, 0, true) // compression: Store
    view.setUint16(offset + 10, time, true)
    view.setUint16(offset + 12, dosDate, true)
    view.setUint32(offset + 14, item.crc, true)
    view.setUint32(offset + 18, item.data.length, true)
    view.setUint32(offset + 22, item.data.length, true)
    view.setUint16(offset + 26, item.nameBytes.length, true)
    view.setUint16(offset + 28, 0, true) // extra length
    offset += 30

    out.set(item.nameBytes, offset)
    offset += item.nameBytes.length
    out.set(item.data, offset)
    offset += item.data.length
  }

  const centralDirOffset = offset
  for (const item of prepared) {
    // Central Directory File Header (0x02014b50)
    view.setUint32(offset, 0x02014b50, true)
    view.setUint16(offset + 4, 20, true) // version made by
    view.setUint16(offset + 6, 20, true) // version needed
    view.setUint16(offset + 8, UTF8_FLAG, true)
    view.setUint16(offset + 10, 0, true) // compression: Store
    view.setUint16(offset + 12, time, true)
    view.setUint16(offset + 14, dosDate, true)
    view.setUint32(offset + 16, item.crc, true)
    view.setUint32(offset + 20, item.data.length, true)
    view.setUint32(offset + 24, item.data.length, true)
    view.setUint16(offset + 28, item.nameBytes.length, true)
    view.setUint16(offset + 30, 0, true) // extra length
    view.setUint16(offset + 32, 0, true) // comment length
    view.setUint16(offset + 34, 0, true) // disk number start
    view.setUint16(offset + 36, 0, true) // internal attrs
    view.setUint32(offset + 38, 0, true) // external attrs
    view.setUint32(offset + 42, item.localHeaderOffset, true)
    offset += 46

    out.set(item.nameBytes, offset)
    offset += item.nameBytes.length
  }

  // End of Central Directory Record (0x06054b50)
  view.setUint32(offset, 0x06054b50, true)
  view.setUint16(offset + 4, 0, true) // disk number
  view.setUint16(offset + 6, 0, true) // disk with CD
  view.setUint16(offset + 8, prepared.length, true)
  view.setUint16(offset + 10, prepared.length, true)
  view.setUint32(offset + 12, centralDirSize, true)
  view.setUint32(offset + 16, centralDirOffset, true)
  view.setUint16(offset + 20, 0, true) // comment length

  return out
}

export function buildZipBlob(entries: ZipEntryInput[]): Blob {
  const bytes = buildZipBytes(entries)
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Blob([copy.buffer], { type: 'application/zip' })
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前运行环境不支持 Deflate 解压')
  }
  const ds = new DecompressionStream('deflate-raw')
  const writer = ds.writable.getWriter()
  const copy = new Uint8Array(compressed.byteLength)
  copy.set(compressed)
  const writePromise = writer.write(copy).then(() => writer.close())
  const chunks: Uint8Array[] = []
  const reader = ds.readable.getReader()
  let total = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      total += value.byteLength
    }
  }
  await writePromise
  const result = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) {
    result.set(chunk, pos)
    pos += chunk.byteLength
  }
  return result
}

/** 解析标准 ZIP（支持 Store 与 Deflate），返回路径到字节的映射。 */
export async function readZipEntries(buffer: ArrayBuffer | Uint8Array): Promise<Map<string, Uint8Array>> {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  if (bytes.byteLength < 22) {
    throw new Error('无效的 ZIP 文件：文件过小')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  // 从末尾向前查找 End of Central Directory (0x06054b50)
  const minOffset = Math.max(0, bytes.byteLength - 22 - 65535)
  let eocdOffset = -1
  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      const commentLen = view.getUint16(pos + 20, true)
      if (pos + 22 + commentLen === bytes.byteLength) {
        eocdOffset = pos
        break
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('无效的 ZIP 文件：未找到中央目录结束标记')
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true)
  const cdSize = view.getUint32(eocdOffset + 12, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)

  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error('无效的 ZIP 文件：中央目录越界')
  }

  const decoder = new TextDecoder('utf-8')
  const map = new Map<string, Uint8Array>()

  let ptr = cdOffset
  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > bytes.byteLength || view.getUint32(ptr, true) !== 0x02014b50) {
      throw new Error('无效的 ZIP 文件：中央目录头损坏')
    }
    const method = view.getUint16(ptr + 10, true)
    const compressedSize = view.getUint32(ptr + 20, true)
    const nameLen = view.getUint16(ptr + 28, true)
    const extraLen = view.getUint16(ptr + 30, true)
    const commentLen = view.getUint16(ptr + 32, true)
    const localHeaderOffset = view.getUint32(ptr + 42, true)

    const nameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen)
    const name = decoder.decode(nameBytes).replace(/\\/g, '/').replace(/^\/+/, '')
    ptr += 46 + nameLen + extraLen + commentLen

    if (!name || name.endsWith('/')) continue

    if (localHeaderOffset + 30 > bytes.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(`无效的 ZIP 条目头：${name}`)
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true)
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > bytes.byteLength) {
      throw new Error(`ZIP 条目数据越界：${name}`)
    }

    const rawSlice = bytes.subarray(dataStart, dataEnd)
    let fileBytes: Uint8Array
    if (method === 0) {
      fileBytes = new Uint8Array(rawSlice)
    } else if (method === 8) {
      fileBytes = await inflateRaw(rawSlice)
    } else {
      throw new Error(`不支持的 ZIP 压缩方式（${method}）：${name}`)
    }
    map.set(name, fileBytes)
  }

  return map
}
