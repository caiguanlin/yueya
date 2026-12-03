export type AiVoiceName =
  | 'Bella'
  | 'Luna'
  | 'Rosie'
  | 'Kiki'
  | 'Jasper'
  | 'Bruno'
  | 'Hugo'
  | 'Leo'

export interface AiVoiceOption {
  name: AiVoiceName
  gender: 'female' | 'male'
  label: string
  sampleUrl: string
}

export const AI_VOICES: AiVoiceOption[] = [
  { name: 'Bella', gender: 'female', label: '舒缓清晰', sampleUrl: '/tts-samples/Bella.mp3' },
  { name: 'Luna', gender: 'female', label: '温和自然', sampleUrl: '/tts-samples/Luna.mp3' },
  { name: 'Rosie', gender: 'female', label: '轻柔甜美', sampleUrl: '/tts-samples/Rosie.mp3' },
  { name: 'Kiki', gender: 'female', label: '清脆活泼', sampleUrl: '/tts-samples/Kiki.mp3' },
  { name: 'Jasper', gender: 'male', label: '沉稳标准', sampleUrl: '/tts-samples/Jasper.mp3' },
  { name: 'Bruno', gender: 'male', label: '低沉醇厚', sampleUrl: '/tts-samples/Bruno.mp3' },
  { name: 'Hugo', gender: 'male', label: '清爽明快', sampleUrl: '/tts-samples/Hugo.mp3' },
  { name: 'Leo', gender: 'male', label: '慢速圆润', sampleUrl: '/tts-samples/Leo.mp3' },
]

export const AI_SPEEDS = [0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.4, 1.5] as const

export const AI_CREATION_TYPE_LABEL = '一词百练'

export interface AiAuxConfig {
  enabled: boolean
  dpi: '600' | '1200'
  dotSize: '1' | '2' | '3'
  entryCode: number
  contentStartCode: number
  paper: 'A4' | 'A5' | 'B5'
  orientation: 'portrait' | 'landscape'
}

export const DEFAULT_AI_AUX: AiAuxConfig = {
  enabled: true,
  dpi: '600',
  dotSize: '2',
  entryCode: 56001,
  contentStartCode: 25001,
  paper: 'A4',
  orientation: 'portrait',
}

export type AiProjectStatus = 'processing' | 'completed' | 'failed'

export interface AiCreationProject {
  llmModelId?: string
  imageModelId?: string
  id: string
  type: 'mindmap'
  title: string
  voiceMode: 'tts'
  ttsVoice: AiVoiceName
  ttsSpeed: number
  aux: AiAuxConfig
  status: AiProjectStatus
  createdAt: number
  updatedAt: number
  stage?: string
  error?: string
  lastBundlePath?: string
}

export interface MindmapBranch {
  title: string
  items: string[]
  pattern?: string
  role?: string
}

export interface TopicExpansion {
  topic?: string
  topicType?: 'thing' | 'verb' | 'abstract'
  patternTopic?: string
  branches: MindmapBranch[]
}

export interface MindmapBox {
  id: number
  x: number
  y: number
  w: number
  h: number
  label: string
  branch: string
  sentence: string
  contentCode?: number
  audio?: string
  bbox?: { x: number; y: number; w: number; h: number }
}

export interface OidRegion {
  x: number
  y: number
  w: number
  h: number
  oidNumber: number
  priority: number
  entry?: boolean
}

export interface MappingFile {
  topic: string
  image: { width: number; height: number }
  oid: {
    enabled: boolean
    dpi: number
    dotSize: number
    entryCode: number
    contentStartCode: number
    paper: string
    orientation: string
    assetDir?: string
    paperMm?: { w: number; h: number }
  }
  tts: { voice: string; speed: number }
  boxes: MindmapBox[]
  branches?: MindmapBranch[]
  patternTopic?: string
}

export interface RuntimeBundle {
  projectId: string
  runId: number
  topic: string
  expansion: TopicExpansion | null
  coverBlob: Blob | null
  coverUrl: string | null
  boxes: MindmapBox[]
  mapping: MappingFile | null
  overlayUrl: string | null
  printOverlayDataUrl: string | null
  pdfBytes: Uint8Array | null
  audioUrls: Record<string, string>
  audioBase64Map: Record<string, string>
  zipBlob: Blob | null
  zipFilename: string
  bundleReady: boolean
  restoredFromDisk: boolean
  busyAction: null | 'regenerating' | 'exporting' | 'restoring'
}
