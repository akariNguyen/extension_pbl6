import { MODE_NAMES, SCAN_TIMEOUT_MS, SCAN_STAGES, type ScanStage, type Backend, type Health, type Mode, type ModeResult, type Prediction, type ScanResult } from '../types/api'
import { adaptBrandAnalysis } from '../utils/brand'

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Backend returned an invalid JSON object.')
  return value as Record<string, unknown>
}
function text(value: unknown): string | undefined { return typeof value === 'string' && value ? value : undefined }
function probability(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('Backend returned an invalid phishing probability.')
  return value
}
function prediction(value: unknown): Prediction {
  if (value !== 'benign' && value !== 'phishing') throw new Error('Backend returned an invalid prediction.')
  return value
}
export function adaptScan(raw: unknown): ScanResult {
  const data = object(raw), crawl = object(data.crawl), modeResults = object(data.mode_results)
  if (typeof data.input_mode !== 'string' || !Object.hasOwn(MODE_NAMES, data.input_mode)) throw new Error('Backend returned an unknown inference mode.')
  const mode = data.input_mode as Mode
  if (typeof crawl.html_available !== 'boolean' || typeof crawl.screenshot_available !== 'boolean' || !['ok', 'failed', 'blocked'].includes(String(crawl.status))) throw new Error('Invalid crawl metadata.')
  if ((['full', 'url_html'].includes(mode) && !crawl.html_available) || (['full', 'url_image'].includes(mode) && !crawl.screenshot_available)) throw new Error('Backend inference mode does not match available evidence.')
  const modes: Partial<Record<Mode, ModeResult>> = {}
  for (const key of Object.keys(MODE_NAMES) as Mode[]) {
    if (!Object.hasOwn(modeResults, key)) continue
    const item = object(modeResults[key])
    if (!['ok', 'missing_html', 'missing_image', 'missing_html_and_image'].includes(String(item.status))) throw new Error('Backend returned an invalid mode status.')
    modes[key] = item.status === 'ok' ? { status: 'ok', prediction: prediction(item.prediction), probability: probability(item.phishing_probability) } : { status: item.status as ModeResult['status'] }
  }
  const label = prediction(data.prediction), prob = probability(data.phishing_probability)
  if (modes[mode]?.status !== 'ok' || modes[mode]?.prediction !== label || modes[mode]?.probability !== prob) throw new Error('Backend selected result is inconsistent with mode results.')
  const model = text(data.checkpoint)
  if (!model) throw new Error('Backend response is missing the model checkpoint.')
  const path = text(data.screenshot_url)
  return {
    prediction: label, probability: prob, mode, model, modes, warning: text(data.warning),
    crawl: { status: crawl.status as ScanResult['crawl']['status'], error: text(crawl.error), html: crawl.html_available, image: crawl.screenshot_available },
    screenshotPath: crawl.screenshot_available && path && /^\/scans\/[a-f0-9]{32}\/screenshot$/.test(path) ? path : undefined,
  }
}
export async function request(base: string, path: string, init: RequestInit = {}, timeout = 10000, apiKey = ''): Promise<unknown> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeout)
  try {
    const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal
    const headers = new Headers(init.headers)
    headers.set('Content-Type', 'application/json')
    if (path.startsWith('/api/v1/') && apiKey.trim()) headers.set('X-API-Key', apiKey.trim())
    const response = await fetch(`${base}${path}`, { ...init, signal, credentials: 'omit', redirect: 'error', cache: 'no-store', headers })
    if (!response.ok) {
      if ([401, 403].includes(response.status)) throw new Error('Backend requires authentication. Enter a valid U-PIG API key in Settings.')
      if (response.status === 503) throw new Error('AI model is not loaded. Check backend /health and model setup.')
      if (response.status === 404) throw new Error('Backend endpoint or scan not found. Check the backend address; the scan or screenshot may have expired.')
      const body = await response.json().catch(() => ({})) as { detail?: unknown }
      const detail = typeof body.detail === 'string' ? body.detail.slice(0, 400) : ''
      throw new Error(`Backend HTTP ${response.status}${detail ? `: ${detail}` : '. Please retry.'}`)
    }
    try { return await response.json() } catch { throw new Error('Backend returned invalid JSON.') }
  } catch (error) {
    if (controller.signal.aborted || init.signal?.aborted) throw new Error('Scan/request timed out. The backend may still be processing; retry later.')
    if (error instanceof TypeError) throw new Error('Backend unavailable. Check the server address, network and extension host permission.')
    throw error
  } finally { clearTimeout(timer) }
}
export async function checkHealth(base: string): Promise<Health> {
  const data = object(await request(base, '/health'))
  if (typeof data.model_loaded !== 'boolean' || typeof data.status !== 'string') throw new Error('Invalid backend health response.')
  return { status: data.status, modelLoaded: data.model_loaded, message: text(data.message) ?? text(data.model_error) }
}
export async function identifyBackend(base: string, signal?: AbortSignal): Promise<Backend> {
  const paths = object(object(await request(base, '/openapi.json', { signal })).paths)
  const declares = (path: string, method: string) => Object.hasOwn(paths, path) && Object.hasOwn(object(paths[path]), method)
  if (declares('/api/v1/scans', 'post') && declares('/api/v1/scans/{scan_id}', 'get') && declares('/api/v1/model', 'get')) return 'upig'
  if (declares('/scan', 'post') && declares('/model-info', 'get')) return 'crossphire'
  throw new Error('Unsupported backend API. Expected the existing U-PIG or CrossPhire OpenAPI contract.')
}
export async function modelInfo(base: string, backend?: Backend, signal?: AbortSignal, apiKey = ''): Promise<string> {
  if ((backend ?? await identifyBackend(base, signal)) === 'upig') {
    const data = object(await request(base, '/api/v1/model', { signal }, 10000, apiKey))
    if (data.ready !== true) throw new Error(text(data.error) ?? 'U-PIG model is not ready.')
    if (!text(data.architecture) || !Number.isInteger(data.epoch)) throw new Error('Invalid U-PIG model metadata.')
    return `${data.architecture} · epoch ${data.epoch}`
  }
  const data = object(await request(base, '/model-info'))
  if (!text(data.name) || !text(data.checkpoint)) throw new Error('Invalid model information response.')
  return `${data.name} · ${data.checkpoint}`
}
export function adaptUpig(raw: unknown, model: string): ScanResult {
  const data = object(raw), features = object(data.features_used)
  const mode = data.mode === 'url' ? 'url_only' : data.mode
  if (typeof mode !== 'string' || !Object.hasOwn(MODE_NAMES, mode)) throw new Error('Backend returned an unknown U-PIG inference mode.')
  const html = mode === 'full' || mode === 'url_html', image = mode === 'full' || mode === 'url_image'
  if (features.url !== true || features.html !== html || features.screenshot !== image) throw new Error('U-PIG inference mode does not match its evidence.')
  if (data.prediction !== 'BENIGN' && data.prediction !== 'PHISHING') throw new Error('Backend returned an invalid U-PIG prediction.')
  const label = prediction(data.prediction.toLowerCase()), prob = probability(data.phishing_probability)
  const path = text(data.screenshot_url)
  // U-PIG returns one selected mode only: never manufacture per-mode scores.
  return { prediction: label, probability: prob, mode: mode as Mode, model,
    brandAnalysis: adaptBrandAnalysis(data.brand_analysis),
    threshold: typeof data.threshold === 'number' ? probability(data.threshold) : undefined,
    htmlStatus: text(data.html_status), screenshotStatus: text(data.screenshot_status),
    modes: { [mode]: { status: 'ok', prediction: label, probability: prob } }, warning: text(data.warning),
    crawl: { status: html || image ? 'ok' : 'failed', html, image, error: !html && !image ? text(data.warning) ?? 'No usable HTML or image; URL-only inference.' : undefined },
    screenshotPath: path && /^\/api\/v1\/screenshots\/[a-f0-9]{32}$/.test(path) ? path : undefined,
  }
}
export async function scanUrl(base: string, url: string, timeout = SCAN_TIMEOUT_MS, onProgress?: (stage: ScanStage, result?: ScanResult) => void, apiKey = '', brand = true): Promise<ScanResult> {
  const signal = AbortSignal.timeout(timeout)
  const backend = await identifyBackend(base, signal)
  if (backend === 'crossphire') return adaptScan(await request(base, '/scan', { method: 'POST', body: JSON.stringify({ url }), signal }, timeout))
  if (url.length > 2048) throw new Error('U-PIG accepts website URLs up to 2048 characters.')
  const model = await modelInfo(base, backend, signal, apiKey)
  let job = object(await request(base, '/api/v1/scans', { method: 'POST', body: JSON.stringify(brand ? { url } : { url, brand: false }), signal }, 10000, apiKey))
  const id = text(job.scan_id)
  if (!id || !/^[a-f0-9]{32}$/.test(id)) throw new Error('Backend returned an invalid U-PIG scan ID.')
  while (true) {
    if (signal.aborted) throw new Error('Scan timed out. The backend may still be processing; retry later.')
    if (job.scan_id !== id) throw new Error('Backend returned a mismatched scan ID.')
    if (job.status === 'completed') return adaptUpig(job.result, model)
    if (job.status === 'failed') throw new Error(text(job.error) ?? 'U-PIG scan failed.')
    if (job.status !== 'queued' && job.status !== 'running') throw new Error('Backend returned an invalid U-PIG job status.')
    const stage = typeof job.stage === 'string' && Object.hasOwn(SCAN_STAGES, job.stage) ? job.stage as ScanStage : job.status === 'queued' ? 'queued' : 'capturing'
    onProgress?.(stage, job.result ? adaptUpig(job.result, model) : undefined)
    await new Promise<void>((resolve, reject) => {
      const aborted = () => { clearTimeout(timer); reject(new Error('Scan timed out. The backend may still be processing; retry later.')) }
      const timer = setTimeout(() => { signal.removeEventListener('abort', aborted); resolve() }, 1000)
      signal.addEventListener('abort', aborted, { once: true })
      if (signal.aborted) aborted()
    })
    job = object(await request(base, `/api/v1/scans/${id}`, { signal }, 10000, apiKey))
  }
}
