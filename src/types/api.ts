import type { BrandAnalysis } from '../utils/brand'
export const MODE_NAMES = { url_only: 'URL-only', url_html: 'URL + HTML', url_image: 'URL + Image', full: 'Full' } as const
export type Mode = keyof typeof MODE_NAMES
export type Prediction = 'benign' | 'phishing'
export const SCAN_TIMEOUT_MS = 360000
export type Backend = 'upig' | 'crossphire'
export const SCAN_STAGES = {
  queued: 'Waiting in the backend queue',
  capturing: 'Collecting website HTML and screenshot',
  inference: 'Running the U-PIG model',
  brand_lookup: 'Model result ready · Checking brand evidence',
} as const
export type ScanStage = keyof typeof SCAN_STAGES
export interface ModeResult {
  status: 'ok' | 'missing_html' | 'missing_image' | 'missing_html_and_image'
  prediction?: Prediction
  probability?: number
}
export interface ScanResult {
  prediction: Prediction
  probability: number
  mode: Mode
  model: string
  modes: Partial<Record<Mode, ModeResult>>
  warning?: string
  crawl: { status: 'ok' | 'failed' | 'blocked'; error?: string; html: boolean; image: boolean }
  screenshotPath?: string
  brandAnalysis?: BrandAnalysis
  threshold?: number
  htmlStatus?: string
  screenshotStatus?: string
}
export interface Health { status: string; modelLoaded: boolean; message?: string }
export interface Settings { apiBase: string; apiKey?: string; dashboardUrl: string; notifications: boolean; historyLimit: number; autoScan: boolean }
// brand: also identify the brand (slow, only when the user asks); auto: started by page load, not by the user.
export interface Job { apiKey?: string; id: string; tabId: number; url: string; apiBase: string; startedAt: number; brand?: boolean; auto?: boolean }
export interface TabState { url: string; apiBase: string; jobId: string; startedAt: number; status: 'scanning' | 'complete' | 'error'; brand?: boolean; result?: ScanResult; stage?: ScanStage; error?: string }
export interface HistoryEntry {
  id: string; url: string; domain: string; timestamp: string; status: 'complete' | 'error'
  prediction?: Prediction; probability?: number; model?: string; mode?: Mode; error?: string
}
export type Message =
  | { type: 'START_SCAN'; tabId: number; url: string; brand?: boolean }
  | { type: 'RUN_SCAN'; target: 'offscreen'; job: Job }
  | { type: 'SCAN_COMPLETE'; jobId: string; result?: ScanResult; error?: string }
  | { type: 'SCAN_PROGRESS'; jobId: string; stage: ScanStage; result?: ScanResult }
  | { type: 'HEALTH' }
  | { type: 'MODEL_INFO' }
  | { type: 'SAVE_SETTINGS'; settings: Settings }
  | { type: 'DELETE_HISTORY'; id?: string }
export interface Reply<T = unknown> { ok: boolean; data?: T; error?: string }
