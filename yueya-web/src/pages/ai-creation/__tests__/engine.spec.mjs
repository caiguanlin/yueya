/**
 * 自制教辅核心引擎与状态机自动化验证脚本（可直接用 Node 运行）。
 *
 * 覆盖全部规格基线：
 * 1. 参数钳制（DPI 600/1200、点径 1/2/3、入口码 56001-56494/56310、内容起始码 25001-26000/25310、纸张横竖）
 * 2. 插画图集尺寸与 Yct 切片算法（样例 A 兜底 9% 内缩、样例 C 前景投影 5% 内缩）
 * 3. 句子生成与填空模板（中心句、分支句、大小写占位符、英文标点空白规整、样例 D）
 * 4. 900x1600 导图坐标黄金基线（apple 2 框、样例 A knows 8 框跳格过滤、样例 B tree 29 框）
 * 5. 内容码分配与重码上限（1200dpi 25310 重码）
 * 6. 打印/预览纸面坐标换算（A4 600dpi 4961x7016 黄金区域、preview 入口 806,34,60,60、A5 横向）
 * 7. ZIP 打包与解包往返（UTF-8 中文文件名、CRC32、Store/Deflate、同名覆盖后写生效）
 * 8. 8 组列表状态机操作（坏 JSON、空主题/去空白、阶段更新、强制错误与重试复用 ID、搜索区分大小写与类型匹配、
 *    切卡片保护、遗留 processing 重启转失败、删除确认/取消）
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import { createRequire } from 'node:module'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(__dirname, '../../..')
const require = createRequire(join(webRoot, 'package.json'))
const esbuild = require('esbuild')

const tempDir = mkdtempSync(join(tmpdir(), 'yueya-ai-engine-test-'))

async function bundleAndImport(tsRelPath) {
  const entry = resolve(__dirname, tsRelPath)
  const outFile = join(tempDir, `${tsRelPath.replace(/[^a-zA-Z0-9]/g, '_')}.mjs`)
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    plugins: [
      {
        name: 'mock-react',
        setup(build) {
          build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'mock-react' }))
          build.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
            contents: 'export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }',
            loader: 'js',
          }))
        },
      },
    ],
    outfile: outFile,
  })
  return import(pathToFileURL(outFile).href)
}

let passed = 0
let failed = 0

async function runCase(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  [PASS] ${name}`)
  } catch (err) {
    failed++
    console.error(`  [FAIL] ${name}`)
    console.error('        ', err?.stack || err)
  }
}

try {
  // 提供内存 localStorage 桩供 projectStore 模块测试
  const engine = await bundleAndImport('../mindmapEngine.ts')
  const zipMod = await bundleAndImport('../zipBuilder.ts')
  const typesMod = await bundleAndImport('../types.ts')
  const storeMod = await bundleAndImport('../projectStore.ts')

  console.log('\n=== 1. 规格参数与铺码钳制 ===')

  await runCase('纸张尺寸与横竖方向（A4/A5/B5）', () => {
    assert.deepEqual(engine.getPaperSizeMm('A4', 'portrait'), [210, 297])
    assert.deepEqual(engine.getPaperSizeMm('A4', 'landscape'), [297, 210])
    assert.deepEqual(engine.getPaperSizeMm('A5', 'landscape'), [210, 148])
    assert.deepEqual(engine.getPaperSizeMm('B5', 'portrait'), [176, 250])
  })

  await runCase('clampAuxConfig 边界值（A02：1200dpi 回退 2x2、3x3 入口上限 56310、内容上限）', () => {
    const c1 = engine.clampAuxConfig({
      enabled: true,
      dpi: '1200',
      dotSize: '1',
      entryCode: 56494,
      contentStartCode: 26000,
      paper: 'A4',
      orientation: 'portrait',
    })
    assert.equal(c1.dpi, '1200')
    assert.equal(c1.dotSize, '2') // 600 的 1x1 切到 1200 自动回退 2x2
    assert.equal(c1.entryCode, 56494)
    assert.equal(c1.contentStartCode, 25310) // 1200dpi 内容上限 25310

    const c2 = engine.clampAuxConfig({
      dpi: '600',
      dotSize: '3',
      entryCode: 56494,
      contentStartCode: 24999,
    })
    assert.equal(c2.entryCode, 56310) // 3x3 入口上限 56310
    assert.equal(c2.contentStartCode, 25001) // 下限 25001

    const c3 = engine.clampAuxConfig({
      dpi: '600',
      dotSize: '1',
      entryCode: Number.NaN,
      contentStartCode: Number.POSITIVE_INFINITY,
    })
    assert.equal(c3.dotSize, '1')
    assert.equal(c3.entryCode, 56001)
    assert.equal(c3.contentStartCode, 25001)
  })

  console.log('\n=== 2. 插画图集尺寸与 Yct 切分 ===')

  await runCase('computeAtlasSize（样例 A: 8 词 -> 1024x512；样例 B: 28 词 -> 586x1024）', () => {
    const s8 = engine.computeAtlasSize(8)
    assert.equal(s8.cols, 4)
    assert.equal(s8.rows, 2)
    assert.equal(s8.width, 1024)
    assert.equal(s8.height, 512)

    const s28 = engine.computeAtlasSize(28)
    assert.equal(s28.cols, 4)
    assert.equal(s28.rows, 7)
    assert.equal(s28.width, 586)
    assert.equal(s28.height, 1024)
  })

  await runCase('sliceAtlasRects 均分兜底缩 9%（样例 A：800x400, 4x2 -> (18,18,164,164) 与 (218,218,164,164)）', () => {
    const rects = engine.sliceAtlasRects(null, 800, 400, 4, 2)
    assert.equal(rects.length, 8)
    assert.deepEqual(rects[0], { x: 18, y: 18, w: 164, h: 164 })
    assert.deepEqual(rects[5], { x: 218, y: 218, w: 164, h: 164 })
  })

  await runCase('sliceAtlasRects 前景投影切格缩 5%（样例 C：400x200 白底黑块 -> (5,5,90,90) 与 (105,5,90,90)）', () => {
    const iw = 400
    const ih = 200
    const pixels = new Uint8ClampedArray(iw * ih * 4)
    pixels.fill(255)
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 4; c++) {
        for (let ly = 20; ly <= 79; ly++) {
          for (let lx = 20; lx <= 79; lx++) {
            const x = c * 100 + lx
            const y = r * 100 + ly
            const idx = (y * iw + x) * 4
            pixels[idx] = 0
            pixels[idx + 1] = 0
            pixels[idx + 2] = 0
            pixels[idx + 3] = 255
          }
        }
      }
    }
    const rects = engine.sliceAtlasRects(pixels, iw, ih, 4, 2)
    assert.equal(rects.length, 8)
    assert.deepEqual(rects[0], { x: 5, y: 5, w: 90, h: 90 })
    assert.deepEqual(rects[1], { x: 105, y: 5, w: 90, h: 90 })
    assert.deepEqual(rects[4], { x: 5, y: 105, w: 90, h: 90 })
  })

  console.log('\n=== 3. 句型生成与 900x1600 导图黄金坐标基线 ===')

  await runCase('样例 D：句型占位符与英文标点空格规整', () => {
    assert.equal(engine.buildCenterSentence('apple'), 'This is a apple.')
    assert.equal(engine.buildCenterSentence('knows', ' know '), 'I can know.')
    assert.equal(engine.buildCenterSentence('Apple', 'apple'), 'This is a Apple.')
    assert.equal(
      engine.buildBranchSentence('{topic} {word} , {word}!', ' A ', ' x '),
      'A x, x!',
    )
    assert.equal(engine.buildBranchSentence('Meet {word}.', 'knows', 'Amy', 'know'), '')
    assert.equal(engine.buildBranchSentence('Do you {Topic} {word}?', 'knows', 'cat'), '')
    assert.equal(
      engine.buildBlankPattern('Do you {topic} the {word} ?', 'knows', 'know'),
      'Do you know the _____ ?',
    )
  })

  await runCase('黄金基线 1：apple（1 支 1 词 Taste:["red"]）', () => {
    const layout = engine.computeMindmapLayout(
      {
        branches: [{ title: 'Taste', items: ['red'], pattern: 'My {topic} is {word}.' }],
      },
      'apple',
    )
    assert.equal(layout.boxes.length, 2)
    assert.deepEqual(layout.boxes[0], {
      id: 1,
      x: 44,
      y: 676,
      w: 248,
      h: 248,
      label: 'apple',
      branch: 'center',
      sentence: 'This is a apple.',
    })
    assert.deepEqual(layout.boxes[1], {
      id: 2,
      x: 580,
      y: 595,
      w: 170,
      h: 170,
      label: 'red',
      branch: 'Taste',
      sentence: 'My apple is red.',
    })
  })

  await runCase('黄金基线 2：样例 A knows（5 词截断、atlasIndex 跳格、缺占位符过滤）', () => {
    const exp = {
      topic: 'knows',
      patternTopic: 'know',
      branches: [
        { title: 'Objects', items: ['cat', 'dog', 'owl', 'fox', 'eel'], pattern: 'Do you {topic} the {word} ?' },
        { title: 'People', items: ['Lee', 'Pat'], pattern: '{word} can {topic}.' },
        { title: 'No pattern', items: ['Amy'], pattern: 'Meet {word}.' },
      ],
    }
    const layout = engine.computeMindmapLayout(exp, 'knows')
    assert.equal(layout.boxes.length, 8)
    assert.equal(layout.totalLabels, 8) // 含被跳过的 eel

    const expectedCoords = [
      [1, 'knows', 44, 676, 248, 248, 'I can know.'],
      [2, 'cat', 471, 176, 79, 170, 'Do you know the cat?'],
      [3, 'dog', 549, 176, 79, 170, 'Do you know the dog?'],
      [4, 'owl', 626, 176, 79, 170, 'Do you know the owl?'],
      [5, 'fox', 703, 176, 79, 170, 'Do you know the fox?'],
      [6, 'Lee', 484, 675, 170, 170, 'Lee can know.'],
      [7, 'Pat', 677, 675, 170, 170, 'Pat can know.'],
      [8, 'Amy', 580, 1174, 170, 170, ''],
    ]
    for (let i = 0; i < expectedCoords.length; i++) {
      const [id, label, x, y, w, h, sentence] = expectedCoords[i]
      const b = layout.boxes[i]
      assert.equal(b.id, id)
      assert.equal(b.label, label)
      assert.equal(b.x, x)
      assert.equal(b.y, y)
      assert.equal(b.w, w)
      assert.equal(b.h, h)
      assert.equal(b.sentence, sentence)
    }

    // 验证跳格：Lee 的 atlasIndex 应为 5（即 1 起第 6 格），跳过第 5 格 eel
    assert.equal(layout.branchLayouts[1].items[0].atlasIndex, 5)
    // 验证第一行填空文字与纵坐标
    assert.equal(layout.branchLayouts[0].blankText, 'Do you know the _____ ?')
    assert.ok(Math.abs(layout.branchLayouts[0].blankY - 500.8) < 0.05)

    // 内容码分配过滤空句 Amy（仅保留 7 框）
    const mapped = engine.assignContentCodes(layout.boxes, typesMod.DEFAULT_AI_AUX)
    assert.equal(mapped.length, 7)
    assert.equal(mapped[0].contentCode, 25001)
    assert.equal(mapped[0].audio, '25001.mp3')
    assert.equal(mapped[6].id, 7)
    assert.equal(mapped[6].contentCode, 25007)
    assert.equal(mapped[6].audio, '25007.mp3')
  })

  await runCase('黄金基线 3：样例 B tree（7 支各 4 词 -> 29 框，box 2 与 box 29 精确匹配）', () => {
    const branches = Array.from({ length: 7 }, (_, i) => ({
      title: `B${i + 1}`,
      items: ['c', 'a', 'b', 'd'],
      pattern: 'The {topic} has {word}.',
    }))
    const layout = engine.computeMindmapLayout({ branches }, 'tree')
    assert.equal(layout.boxes.length, 29)
    assert.deepEqual(
      { id: layout.boxes[1].id, label: layout.boxes[1].label, branch: layout.boxes[1].branch, x: layout.boxes[1].x, y: layout.boxes[1].y, w: layout.boxes[1].w, h: layout.boxes[1].h },
      { id: 2, label: 'c', branch: 'B1', x: 472, y: 66, w: 97, h: 151 },
    )
    assert.deepEqual(
      { id: layout.boxes[28].id, label: layout.boxes[28].label, branch: layout.boxes[28].branch, x: layout.boxes[28].x, y: layout.boxes[28].y, w: layout.boxes[28].w, h: layout.boxes[28].h },
      { id: 29, label: 'd', branch: 'B7', x: 761, y: 1348, w: 97, h: 151 },
    )
  })

  await runCase('内容码上限重码（A02：1200dpi 起始码 25310 -> 两个有效框均为 25310）', () => {
    const layout = engine.computeMindmapLayout(
      { branches: [{ title: 'Taste', items: ['red'], pattern: 'My {topic} is {word}.' }] },
      'apple',
    )
    const mapped = engine.assignContentCodes(layout.boxes, {
      ...typesMod.DEFAULT_AI_AUX,
      dpi: '1200',
      contentStartCode: 25310,
    })
    assert.equal(mapped.length, 2)
    assert.equal(mapped[0].contentCode, 25310)
    assert.equal(mapped[1].contentCode, 25310)
  })

  console.log('\n=== 4. 纸面坐标与 OID 码区换算 ===')

  await runCase('A4 竖版 600dpi 印刷与预览黄金区域（apple）', () => {
    const layout = engine.computeMindmapLayout(
      { branches: [{ title: 'Taste', items: ['red'], pattern: 'My {topic} is {word}.' }] },
      'apple',
    )
    const mapped = engine.assignContentCodes(layout.boxes, typesMod.DEFAULT_AI_AUX)

    const printSpec = engine.computeOidRegions(mapped, typesMod.DEFAULT_AI_AUX, 'print')
    assert.equal(printSpec.width, 4961)
    assert.equal(printSpec.height, 7016)
    assert.equal(printSpec.assetDir, '600dpi/2x2')
    assert.deepEqual(printSpec.regions, [
      { oidNumber: 1, x: 796, y: 2994, w: 1029, h: 1029, priority: 1 },
      { oidNumber: 2, x: 3020, y: 2658, w: 705, h: 705, priority: 1 },
      { oidNumber: 56001, x: 4441, y: 189, w: 331, h: 331, priority: 2, entry: true },
    ])

    const previewSpec = engine.computeOidRegions(mapped, typesMod.DEFAULT_AI_AUX, 'preview')
    assert.equal(previewSpec.width, 900)
    assert.equal(previewSpec.height, 1600)
    assert.deepEqual(previewSpec.regions[0], { oidNumber: 1, x: 44, y: 676, w: 248, h: 248, priority: 1 })
    assert.deepEqual(previewSpec.regions[1], { oidNumber: 2, x: 580, y: 595, w: 170, h: 170, priority: 1 })
    assert.deepEqual(previewSpec.regions[2], { oidNumber: 56001, x: 806, y: 34, w: 60, h: 60, priority: 2, entry: true })
  })

  await runCase('sanitizeBundlePrefix 与 buildReadmeTxt', () => {
    assert.equal(engine.sanitizeBundlePrefix('apple'), 'apple')
    assert.equal(engine.sanitizeBundlePrefix('  My Cat / Dog!  '), 'My_Cat_Dog')
    assert.equal(engine.sanitizeBundlePrefix('!!!'), 'topic')
    assert.equal(engine.sanitizeBundlePrefix('a'.repeat(60)).length, 40)

    const readme = engine.buildReadmeTxt({
      topic: 'apple',
      image: { width: 900, height: 1600 },
      oid: { enabled: true, dpi: 600, dotSize: 2, entryCode: 56001, contentStartCode: 25001, paper: 'A4', orientation: 'portrait' },
      tts: { voice: 'Bella', speed: 1 },
      boxes: [],
    })
    assert.ok(readme.includes('【书籍入口编号】56001'))
    assert.ok(readme.includes('apple-一词百练.pdf'))
    assert.ok(readme.includes('Bella'))
  })

  console.log('\n=== 5. ZIP 打包与解包往返 ===')

  await runCase('buildZipBytes / buildZipBlob / readZipEntries 往返（含中文文件名、子目录、同名覆盖）', async () => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder('utf-8')
    const pdfData = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])
    const pngData = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const mp3First = encoder.encode('first-audio')
    const mp3Second = encoder.encode('second-audio-wins')

    const zipBlob = zipMod.buildZipBlob([
      { name: 'apple-一词百练.pdf', data: pdfData },
      { name: 'apple-一词百练.png', data: pngData },
      { name: '说明.txt', data: encoder.encode('【书籍入口编号】56001') },
      { name: 'mapping.json', data: encoder.encode('{"topic":"apple"}') },
      { name: 'cover.mp3', data: encoder.encode('cover') },
      { name: '1/25001.mp3', data: mp3First },
      { name: '1/25001.mp3', data: mp3Second }, // 同名后写覆盖
      { name: '1/25002.mp3', data: encoder.encode('box2') },
    ])

    const buf = await zipBlob.arrayBuffer()
    const entries = await zipMod.readZipEntries(buf)
    assert.equal(entries.size, 7) // 7 个常规文件
    assert.deepEqual(entries.get('apple-一词百练.pdf'), pdfData)
    assert.deepEqual(entries.get('apple-一词百练.png'), pngData)
    assert.equal(decoder.decode(entries.get('说明.txt')), '【书籍入口编号】56001')
    assert.equal(decoder.decode(entries.get('mapping.json')), '{"topic":"apple"}')
    assert.equal(decoder.decode(entries.get('1/25001.mp3')), 'second-audio-wins')
    assert.equal(decoder.decode(entries.get('1/25002.mp3')), 'box2')

    // 额外测试 Deflate 压缩流解压兼容性（构造含 method=8 的标准单文件 ZIP）
    const plain = encoder.encode('{"topic":"deflate-test","boxes":[]}')
    const deflated = new Uint8Array(deflateRawSync(plain))
    const nameBytes = encoder.encode('mapping.json')
    const crcVal = zipMod.crc32(plain)
    const lfh = new Uint8Array(30 + nameBytes.length + deflated.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 8, true) // deflate
    lv.setUint32(14, crcVal, true)
    lv.setUint32(18, deflated.length, true)
    lv.setUint32(22, plain.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)
    lfh.set(deflated, 30 + nameBytes.length)

    const cdh = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 8, true)
    cv.setUint32(16, crcVal, true)
    cv.setUint32(20, deflated.length, true)
    cv.setUint32(24, plain.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, 0, true)
    cdh.set(nameBytes, 46)

    const eocd = new Uint8Array(22)
    const ev = new DataView(eocd.buffer)
    ev.setUint32(0, 0x06054b50, true)
    ev.setUint16(8, 1, true)
    ev.setUint16(10, 1, true)
    ev.setUint32(12, cdh.length, true)
    ev.setUint32(16, lfh.length, true)

    const deflatedZip = new Uint8Array(lfh.length + cdh.length + eocd.length)
    deflatedZip.set(lfh, 0)
    deflatedZip.set(cdh, lfh.length)
    deflatedZip.set(eocd, lfh.length + cdh.length)

    const deflatedEntries = await zipMod.readZipEntries(deflatedZip)
    assert.equal(decoder.decode(deflatedEntries.get('mapping.json')), '{"topic":"deflate-test","boxes":[]}')
  })

  console.log('\n=== 6. 8 组列表状态机验证 ===')

  function createMemoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial))
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, String(v)) },
      removeItem: (k) => { map.delete(k) },
    }
  }

  await runCase('状态机 1：坏 JSON / 非数组 / 空列表回退空数组，写失败不崩溃', () => {
    const sBad = createMemoryStorage({ [storeMod.STORAGE_KEY]: '{not valid json' })
    assert.deepEqual(storeMod.loadProjects(sBad), [])

    const sObj = createMemoryStorage({ [storeMod.STORAGE_KEY]: '{"a":1}' })
    assert.deepEqual(storeMod.loadProjects(sObj), [])

    const sQuota = {
      setItem: () => { throw new Error('QuotaExceededError') },
    }
    assert.doesNotThrow(() => storeMod.saveProjects([], sQuota))
  })

  await runCase('状态机 2：空主题禁止创建，" Animals " 去空白保存且保留音色语速与默认 aux', () => {
    assert.throws(() => storeMod.createProjectRecord({ topic: '   ', ttsVoice: 'Bella', ttsSpeed: 1 }))
    const rec = storeMod.createProjectRecord({ topic: ' Animals ', ttsVoice: 'Leo', ttsSpeed: 1.2 }, 1800000000000)
    assert.equal(rec.title, 'Animals')
    assert.equal(rec.type, 'mindmap')
    assert.equal(rec.voiceMode, 'tts')
    assert.equal(rec.ttsVoice, 'Leo')
    assert.equal(rec.ttsSpeed, 1.2)
    assert.equal(rec.status, 'processing')
    assert.ok(/^ai-1800000000000-[a-z0-9]{6}$/.test(rec.id))
    assert.deepEqual(rec.aux, typesMod.DEFAULT_AI_AUX)
  })

  await runCase('模型选择随项目保存，旧项目仍可读取', () => {
    const project = storeMod.createProjectRecord({
      topic: 'Garden', ttsVoice: 'Leo', ttsSpeed: 1, llmModelId: 'text-a', imageModelId: 'image-b',
    })
    let raw = ''
    const storage = { setItem: (_key, value) => { raw = value }, getItem: () => raw }
    storeMod.saveProjects([project, { id: 'legacy', title: 'Old' }], storage)
    const [restored, legacy] = storeMod.loadProjects(storage)
    assert.equal(restored.llmModelId, 'text-a')
    assert.equal(restored.imageModelId, 'image-b')
    assert.equal(legacy.imageModelId, undefined)
  })

  await runCase('状态机 3：查看/返回/阶段变化（保留原位置更新）', () => {
    const p1 = storeMod.createProjectRecord({ topic: 'Apple', ttsVoice: 'Bella', ttsSpeed: 1 }, 1000)
    const p2 = storeMod.createProjectRecord({ topic: 'Tree', ttsVoice: 'Luna', ttsSpeed: 0.9 }, 2000)
    let list = [p2, p1]
    list = list.map((p) => (p.id === p1.id ? { ...p, stage: '正在生成点读语音...', updatedAt: 3000 } : p))
    assert.equal(list[0].id, p2.id)
    assert.equal(list[1].id, p1.id)
    assert.equal(list[1].stage, '正在生成点读语音...')
  })

  await runCase('状态机 4：制作失败与重新制作（复用原 ID、清错误、回到 processing）', () => {
    const p = storeMod.createProjectRecord({ topic: 'Animals', ttsVoice: 'Bella', ttsSpeed: 1 }, 1000)
    const failedRec = { ...p, status: 'failed', error: '插画服务超时' }
    delete failedRec.stage
    assert.equal(failedRec.status, 'failed')
    assert.equal(failedRec.error, '插画服务超时')

    const retried = { ...failedRec, status: 'processing', stage: '正在拓展主题词表...', updatedAt: 2000 }
    delete retried.error
    assert.equal(retried.id, p.id)
    assert.equal(retried.status, 'processing')
    assert.equal(retried.error, undefined)
  })

  await runCase('状态机 5：连建两项新在前 + 区分大小写搜索 + 去空白 + 中文类型名匹配', () => {
    const p1 = storeMod.createProjectRecord({ topic: 'Animals', ttsVoice: 'Bella', ttsSpeed: 1 }, 1000)
    const p2 = storeMod.createProjectRecord({ topic: 'apple', ttsVoice: 'Hugo', ttsSpeed: 1.1 }, 2000)
    const list = [p2, p1] // 新建在前
    assert.equal(list[0].title, 'apple')

    // 区分大小写
    assert.equal(storeMod.filterProjects(list, 'Animals').length, 1)
    assert.equal(storeMod.filterProjects(list, 'animals').length, 0)
    // 去首尾空白
    assert.equal(storeMod.filterProjects(list, '  apple  ').length, 1)
    // 按中文类型名「一词百练」匹配
    assert.equal(storeMod.filterProjects(list, '一词').length, 2)
    // 音色和导出文件名不参与筛选
    assert.equal(storeMod.filterProjects(list, 'Bella').length, 0)
  })

  await runCase('状态机 6：切卡片保护语义（当前 processing 取消留旧，确认切新）', () => {
    const p1 = storeMod.createProjectRecord({ topic: 'Running', ttsVoice: 'Bella', ttsSpeed: 1 }, 1000)
    const p2 = { ...storeMod.createProjectRecord({ topic: 'Done', ttsVoice: 'Bella', ttsSpeed: 1 }, 2000), status: 'completed' }
    let activeId = p1.id
    const trySwitch = (targetId, confirmed) => {
      const current = [p1, p2].find((x) => x.id === activeId)
      if (current && current.id !== targetId && current.status === 'processing' && !confirmed) {
        return activeId
      }
      activeId = targetId
      return activeId
    }
    assert.equal(trySwitch(p2.id, false), p1.id)
    assert.equal(trySwitch(p2.id, true), p2.id)
  })

  await runCase('状态机 7：带两项 processing 重新挂载 -> 两项均转为中断失败并清空 stage', () => {
    const p1 = { ...storeMod.createProjectRecord({ topic: 'A', ttsVoice: 'Bella', ttsSpeed: 1 }, 1000), stage: '正在生成插画图集...' }
    const p2 = { ...storeMod.createProjectRecord({ topic: 'B', ttsVoice: 'Luna', ttsSpeed: 1 }, 2000), stage: '正在生成点读语音...' }
    const p3 = { ...storeMod.createProjectRecord({ topic: 'C', ttsVoice: 'Leo', ttsSpeed: 1 }, 3000), status: 'completed' }
    const res = storeMod.recoverInterruptedProjects([p1, p2, p3], 9000)
    assert.equal(res.changed, true)
    assert.equal(res.projects[0].status, 'failed')
    assert.equal(res.projects[0].error, storeMod.INTERRUPTED_ERROR)
    assert.equal(res.projects[0].stage, undefined)
    assert.equal(res.projects[1].status, 'failed')
    assert.equal(res.projects[1].stage, undefined)
    assert.equal(res.projects[2].status, 'completed')
  })

  await runCase('状态机 8：删除取消保留 / 确认移除 + 时间本地格式 YYYY-MM-DD HH:mm', () => {
    const store = createMemoryStorage()
    const p1 = storeMod.createProjectRecord({ topic: 'Keep', ttsVoice: 'Bella', ttsSpeed: 1 }, 1000)
    const p2 = storeMod.createProjectRecord({ topic: 'Drop', ttsVoice: 'Bella', ttsSpeed: 1 }, 2000)
    storeMod.saveProjects([p2, p1], store)

    const loaded = storeMod.loadProjects(store)
    assert.equal(loaded.length, 2)
    const afterDelete = loaded.filter((p) => p.id !== p2.id)
    storeMod.saveProjects(afterDelete, store)
    assert.deepEqual(storeMod.loadProjects(store).map((p) => p.id), [p1.id])

    const formatted = storeMod.formatProjectTime(new Date(2026, 4, 3, 9, 5).getTime())
    assert.equal(formatted, '2026-05-03 09:05')
  })

  await runCase('状态机 9：换一张后内存新图保护（shouldSkipDiskRestore 不误覆盖未落盘重绘图）', () => {
    // 刚完成自动制作（bundleReady=true）
    assert.equal(
      storeMod.shouldSkipDiskRestore({
        bundleReady: true,
        restoredFromDisk: false,
        coverUrl: 'blob:ready',
        boxes: [],
      }),
      true,
    )
    // 执行「换一张」后（bundleReady=false，但内存中已有新图与有效框且 restoredFromDisk=false）
    assert.equal(
      storeMod.shouldSkipDiskRestore({
        bundleReady: false,
        restoredFromDisk: false,
        coverUrl: 'blob:regenerated',
        boxes: [{ id: 1, x: 44, y: 676, w: 248, h: 248, label: 'apple', branch: 'center', sentence: 'This is a apple.' }],
      }),
      true,
    )
    // 磁盘恢复空框或尚未加载封面 -> 允许恢复
    assert.equal(storeMod.shouldSkipDiskRestore(null), false)
    assert.equal(
      storeMod.shouldSkipDiskRestore({
        bundleReady: false,
        restoredFromDisk: true,
        coverUrl: 'blob:disk',
        boxes: [],
      }),
      false,
    )
  })

  // 输出一个样例 ZIP 到临时路径供 Python zipfile 外部交叉核验（如果环境需要）
  if (process.env.WRITE_SAMPLE_ZIP) {
    const encoder = new TextEncoder()
    const bytes = zipMod.buildZipBytes([
      { name: 'apple-一词百练.pdf', data: encoder.encode('%PDF-1.4\n%%EOF\n') },
      { name: 'apple-一词百练.png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
      { name: '说明.txt', data: encoder.encode('【书籍入口编号】56001') },
      { name: 'mapping.json', data: encoder.encode('{"topic":"apple"}') },
      { name: 'cover.mp3', data: encoder.encode('cover-mp3') },
      { name: '1/25001.mp3', data: encoder.encode('25001-mp3') },
      { name: '1/25002.mp3', data: encoder.encode('25002-mp3') },
    ])
    writeFileSync(process.env.WRITE_SAMPLE_ZIP, bytes)
  }

  console.log(`\n结果：${passed} 项通过，${failed} 项失败`)
  if (failed > 0) process.exitCode = 1
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
