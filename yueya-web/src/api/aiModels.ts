import { api } from './client'

export type Capability = 'LLM' | 'IMAGE' | 'TTS' | 'ASR'
export type Protocol = 'OPENAI' | 'SILICONFLOW' | 'REGISTERED'
export const capabilityNames: Record<Capability, string> = {
  LLM: '文本',
  IMAGE: '生图',
  TTS: '语音合成',
  ASR: '语音识别',
}
export const protocolNames: Record<Protocol, string> = {
  OPENAI: 'OpenAI 兼容',
  SILICONFLOW: '硅基流动',
  REGISTERED: '仅登记',
}
export interface Provider {
  id: string
  name: string
  baseUrl: string
  enabled: boolean
}
export interface Model {
  id: string
  name: string
  providerId: string
  modelCode: string
  capability: Capability
  protocol: Protocol
  enabled: boolean
  defaultModel: boolean
}
export interface ModelOption {
  id: string
  name: string
  providerName: string
  capability: 'LLM' | 'IMAGE'
  defaultModel: boolean
}
export interface Catalog {
  providers: Provider[]
  models: Model[]
}
export const modelApi = {
  canManage: () => api<boolean>('/ai-models/manage-access'),
  catalog: () => api<Catalog>('/admin/ai-models'),
  options: () => api<ModelOption[]>('/ai-models'),
  saveProvider: (id: string, body: Omit<Provider, 'id'> & { apiKey: string }) =>
    api<void>('/admin/ai-providers' + (id ? '/' + id : ''), { method: id ? 'PUT' : 'POST', body }),
  saveModel: (id: string, body: Omit<Model, 'id' | 'defaultModel'> & { makeDefault: boolean }) =>
    api<void>('/admin/ai-models' + (id ? '/' + id : ''), { method: id ? 'PUT' : 'POST', body }),
  removeProvider: (id: string) => api<void>('/admin/ai-providers/' + id, { method: 'DELETE' }),
  removeModel: (id: string) => api<void>('/admin/ai-models/' + id, { method: 'DELETE' }),
}
