import { api, ApiError, tokenStore } from './client'
import type { AudioMode, BookFolder, BookProject, CoursewareExportResult, UploadPolicy } from './types'

export const folderApi = {
  list: () => api<BookFolder[]>('/book-folders'),
  create: (name: string, parentId: string | null) =>
    api<BookFolder>('/book-folders', { method: 'POST', body: { name, parentId } }),
  rename: (id: string, name: string) => api<BookFolder>(`/book-folders/${id}/name`, { method: 'PUT', body: { name } }),
  move: (id: string, parentId: string | null) =>
    api<void>(`/book-folders/${id}/parent`, { method: 'PUT', body: { parentId } }),
  remove: (id: string) => api<void>(`/book-folders/${id}`, { method: 'DELETE' }),
}

export interface ListProjectParams {
  folderId?: string | null
  keyword?: string
  sort: 'createdAt' | 'title'
  order: 'asc' | 'desc'
}

export const projectApi = {
  list: (p: ListProjectParams) => {
    const q = new URLSearchParams({ sort: p.sort, order: p.order })
    if (p.keyword) q.set('keyword', p.keyword)
    else if (p.folderId) q.set('folderId', p.folderId)
    return api<BookProject[]>(`/book-projects?${q}`)
  },
  get: (id: string) => api<BookProject>(`/book-projects/${id}`),
  create: (body: {
    title?: string
    sourceFileName: string
    folderId: string | null
    audioMode: AudioMode
    ttsVoice?: string
    ttsSpeed?: number
  }) => api<BookProject>('/book-projects', { method: 'POST', body }),
  uploadPolicy: (id: string, kind: 'source' | 'audio' | 'multi_audio', fileName: string) =>
    api<UploadPolicy>(`/book-projects/${id}/upload-policy`, { method: 'POST', body: { kind, fileName } }),
  submit: (
    id: string,
    body: { sourceFileKey: string; audioFileKey?: string; audioFiles?: { fileKey: string; originalName: string }[] },
  ) => api<BookProject>(`/book-projects/${id}/submit`, { method: 'POST', body }),
  retry: (id: string) => api<BookProject>(`/book-projects/${id}/retry`, { method: 'POST' }),
  realign: (id: string) => api<BookProject>(`/book-projects/${id}/realign`, { method: 'POST' }),
  remove: (id: string) => api<void>(`/book-projects/${id}`, { method: 'DELETE' }),
  rename: (id: string, title: string) => api<BookProject>(`/book-projects/${id}/title`, { method: 'PUT', body: { title } }),
  move: (ids: string[], folderId: string | null) =>
    api<void>('/book-projects/move', { method: 'POST', body: { ids, folderId } }),
  batchDelete: (ids: string[]) => api<void>('/book-projects/batch-delete', { method: 'POST', body: { ids } }),
}

/** 读取文件 URL；文件不存在（404）时返回 null。 */
export async function projectFileUrl(id: string, name: string): Promise<string | null> {
  try {
    const r = await api<{ url: string }>(`/book-projects/${id}/files/url?name=${encodeURIComponent(name)}`)
    return r.url
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

export const coursewareApi = {
  export: (projectIds: string[], folderIds: string[]) =>
    api<CoursewareExportResult>('/book-courseware/export', { method: 'POST', body: { projectIds, folderIds } }),
  /** multipart 上传课件包，folderId 走 query（空为根目录）。 */
  import: async (file: File, folderId: string | null): Promise<BookProject[]> => {
    const form = new FormData()
    form.append('file', file)
    const headers: Record<string, string> = {}
    const token = tokenStore.get()
    if (token) headers.Authorization = `Bearer ${token}`
    const q = folderId ? `?folderId=${encodeURIComponent(folderId)}` : ''
    let res: Response
    try {
      res = await fetch(`/api/book-courseware/import${q}`, { method: 'POST', headers, body: form })
    } catch {
      throw new ApiError(0, '无法连接服务器')
    }
    const json = await res.json().catch(() => null)
    if (res.status === 401) tokenStore.clear()
    if (!res.ok || !json || json.code !== 0) {
      throw new ApiError(res.status, json?.message ?? `导入失败（${res.status}）`)
    }
    return (json.data ?? []) as BookProject[]
  },
}

export const storageApi = {
  signedUrl: (key: string) => api<{ url: string }>(`/storage/signed-url?key=${encodeURIComponent(key)}`),
}

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`
}

function parseOssError(status: number, body: string): string {
  const tag = (name: string) => body.match(new RegExp(`<${name}>([^<]+)</${name}>`))?.[1]?.trim()
  const code = tag('Code')
  if (code === 'EntityTooLarge') {
    const maxAllowed = Number(tag('MaxSizeAllowed'))
    return Number.isFinite(maxAllowed) && maxAllowed > 0
      ? `文件过大，超过单文件上限（${formatMb(maxAllowed)}）`
      : '文件过大，超过 OSS 单文件上限'
  }
  if (code === 'EntityTooSmall') return '文件内容为空，无法上传'
  if (code === 'AccessDenied') return '上传凭证已过期或无权限，请重试'
  const msg = tag('Message')
  if (code && msg) return `上传失败（${status} ${code}：${msg}）`
  return `上传失败（${status}）`
}

/** 使用后端签发的 PostPolicy 直传 OSS，带前置大小校验、上传进度回调与 OSS 错误解析。 */
export function uploadToOss(policy: UploadPolicy, file: Blob, onProgress?: (ratio: number) => void): Promise<void> {
  if (file.size <= 0) {
    return Promise.reject(new Error('文件内容为空，无法上传'))
  }
  if (policy.maxBytes && file.size > policy.maxBytes) {
    return Promise.reject(new Error(`文件过大（${formatMb(file.size)}），单文件上限 ${formatMb(policy.maxBytes)}`))
  }
  return new Promise((resolve, reject) => {
    const form = new FormData()
    form.append('key', policy.key)
    form.append('policy', policy.policy)
    form.append('OSSAccessKeyId', policy.accessKeyId)
    form.append('Signature', policy.signature)
    form.append('success_action_status', '200')
    form.append('file', file)

    const xhr = new XMLHttpRequest()
    xhr.open('POST', policy.host)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded / e.total)
    }
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(parseOssError(xhr.status, xhr.responseText || '')))
    xhr.onerror = () => reject(new Error('上传失败，请检查网络或 OSS 跨域设置'))
    xhr.send(form)
  })
}
