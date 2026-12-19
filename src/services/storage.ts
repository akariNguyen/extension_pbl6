import type { HistoryEntry, Settings } from '../types/api'
export const DEFAULT_SETTINGS: Settings = { apiBase: 'http://192.168.2.156:8010', dashboardUrl: 'http://192.168.2.156:5173', apiKey: '', notifications: false, historyLimit: 100, autoScan: true }
let localKey: Promise<string> | undefined
function getLocalKey(): Promise<string> {
  return localKey ??= (async () => {
    try {
      const response = await fetch(chrome.runtime.getURL('local-config.json'))
      if (!response.ok) return ''
      const config = await response.json() as { apiKey?: unknown }
      return typeof config.apiKey === 'string' ? config.apiKey.trim() : ''
    } catch { return '' }
  })()
}
export async function getSettings(): Promise<Settings> {
  const { settings } = await chrome.storage.local.get('settings')
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { ...DEFAULT_SETTINGS, apiKey: await getLocalKey() }
  const saved = settings as Partial<Settings>
  const apiBase = ['http://127.0.0.1:8000', 'http://localhost:8000'].includes(saved.apiBase?.replace(/\/+$/, '') ?? '') ? DEFAULT_SETTINGS.apiBase : saved.apiBase ?? DEFAULT_SETTINGS.apiBase
  const apiKey = saved.apiKey?.trim() || (apiBase === DEFAULT_SETTINGS.apiBase ? await getLocalKey() : '')
  return { ...DEFAULT_SETTINGS, ...saved, apiBase, apiKey }
}
export async function getHistory(): Promise<HistoryEntry[]> {
  const { history } = await chrome.storage.local.get('history')
  return Array.isArray(history) ? history : []
}
export async function saveHistory(entry: HistoryEntry, limit: number): Promise<void> {
  await chrome.storage.local.set({ history: [entry, ...await getHistory()].slice(0, limit) })
}
export async function send<T = unknown>(message: import('../types/api').Message): Promise<T> {
  const reply = await chrome.runtime.sendMessage(message) as import('../types/api').Reply<T> | undefined
  if (!reply?.ok) throw new Error(reply?.error ?? 'Extension worker is unavailable. Reload the extension.')
  return reply.data as T
}
