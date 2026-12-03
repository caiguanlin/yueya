import { api, ApiError, tokenStore } from './client'
import type { AiVoiceName, OidRegion, TopicExpansion } from '../pages/ai-creation/types'

export interface GenerateAtlasReq {
  modelConfigId?: string
  topic: string
  labels: string[]
  width: number
  height: number
  cols: number
  rows: number
}

export interface GenerateAtlasRes {
  imageDataUrl: string
  width: number
  height: number
  mock?: boolean
}

export interface RenderOidOverlayReq {
  width: number
  height: number
  dpi: '600' | '1200'
  dotSize: '1' | '2' | '3'
  regions: OidRegion[]
}

export interface RenderOidOverlayRes {
  imageDataUrl: string
  width: number
  height: number
}

export interface ComposePdfReq {
  pageWidthMm: number
  pageHeightMm: number
  imageDataUrl: string
  overlayDataUrl?: string
}

export interface ComposePdfRes {
  pdfBase64: string
}

export interface TtsSingleRes {
  audioDataUrl: string
  mock?: boolean
}

export interface TtsBatchItem {
  key: string
  text: string
}

export interface TtsBatchRes {
  audioMap: Record<string, string>
  mock?: boolean
}

export interface SaveProjectFileRes {
  filename: string
  path: string
  size: number
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) }
  const token = tokenStore.get()
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

export const aiCreationApi = {
  expand: (topic: string, branchCount = 7, modelConfigId?: string) =>
    api<TopicExpansion>('/ai-creation/expand', {
      method: 'POST',
      body: { topic, language: 'en', branchCount, modelConfigId },
    }),

  generateAtlas: (req: GenerateAtlasReq) =>
    api<GenerateAtlasRes>('/ai-creation/atlas', {
      method: 'POST',
      body: req,
    }),

  renderOidOverlay: (req: RenderOidOverlayReq) =>
    api<RenderOidOverlayRes>('/ai-creation/oid-overlay', {
      method: 'POST',
      body: req,
    }),

  composePdf: (req: ComposePdfReq) =>
    api<ComposePdfRes>('/ai-creation/compose-pdf', {
      method: 'POST',
      body: req,
    }),

  ttsSingle: (text: string, voice: AiVoiceName | string, speed: number) =>
    api<TtsSingleRes>('/ai-creation/tts', {
      method: 'POST',
      body: { text, voice, speed },
    }),

  ttsBatch: (items: TtsBatchItem[], voice: AiVoiceName | string, speed: number) =>
    api<TtsBatchRes>('/ai-creation/tts/batch', {
      method: 'POST',
      body: { items, voice, speed },
    }),

  async saveProjectFile(
    projectId: string,
    filename: string,
    body: Blob | Uint8Array | ArrayBuffer | string,
    contentType: string,
  ): Promise<SaveProjectFileRes> {
    const url = `/api/ai-creation/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(filename)}`
    let payload: BodyInit
    if (body instanceof Uint8Array) {
      const copy = new Uint8Array(body.byteLength)
      copy.set(body)
      payload = copy.buffer
    } else {
      payload = body
    }

    let res: Response
    try {
      res = await fetch(url, {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': contentType }),
        body: payload,
      })
    } catch {
      throw new ApiError(0, '无法连接服务器')
    }

    const json = await res.json().catch(() => null)
    if (res.status === 401) {
      tokenStore.clear()
    }
    if (!res.ok || !json || json.code !== 0) {
      throw new ApiError(res.status, json?.message ?? `保存文件失败（${res.status}）`)
    }
    return json.data as SaveProjectFileRes
  },

  async fetchProjectFile(projectId: string, filename: string): Promise<Blob | null> {
    const url = `/api/ai-creation/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(filename)}`
    let res: Response
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: authHeaders(),
      })
    } catch {
      throw new ApiError(0, '无法连接服务器')
    }

    if (res.status === 404) return null
    if (res.status === 401) {
      tokenStore.clear()
    }
    if (!res.ok) {
      const json = await res.json().catch(() => null)
      throw new ApiError(res.status, json?.message ?? `读取文件失败（${res.status}）`)
    }
    return res.blob()
  },
}
