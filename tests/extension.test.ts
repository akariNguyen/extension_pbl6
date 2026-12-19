import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { adaptScan, adaptUpig, checkHealth, identifyBackend, modelInfo, request, scanUrl } from '../src/services/api'
import { SCAN_TIMEOUT_MS } from '../src/types/api'
import { apiBaseUrl, backendPattern, privateHistoryUrl, sameWebsite, websiteUrl } from '../src/utils/url'
import { adaptBrandAnalysis } from '../src/utils/brand'
import { createElement } from 'react'
import { createRequire } from 'node:module'
import { renderToStaticMarkup } from 'react-dom/server'
import { BrandAnalysisView as ExtensionBrandView } from '../src/components/BrandAnalysisView'
import { BrandAnalysisView as FrontendBrandView } from '../../phishguard-fe/src/components/scanner/BrandAnalysisView'
import { adaptPrediction, scanWebsite } from '../../phishguard-fe/src/services/api'

// Contract fixture copied from PhishGuard_Backend/tests/test_backend.py.
// These numbers are test data, never application/demo predictions.
function response() {
  return { prediction: 'benign', phishing_probability: 0.2, input_mode: 'url_only', checkpoint: 'crossphire_data_hao_antiurl_best_resume.pt', crawl: { status: 'failed', error: 'test crawl failure', html_available: false, screenshot_available: false }, screenshot_url: null,
    mode_results: Object.fromEntries(['url_only', 'url_html', 'url_image', 'full'].map((mode) => [mode, { status: mode === 'url_only' ? 'ok' : 'missing_html_and_image', prediction: mode === 'url_only' ? 'benign' : null, phishing_probability: mode === 'url_only' ? 0.2 : null }])) }
}
test('adapter retains URL-only evidence and missing modes from backend contract', () => {
  const result = adaptScan(response())
  assert.equal(result.mode, 'url_only'); assert.equal(result.probability, 0.2)
  assert.equal(result.modes.full?.probability, undefined); assert.equal(result.screenshotPath, undefined)
})
test('adapter rejects invented full result, invalid probability, labels and inconsistent modes', () => {
  for (const patch of [{ input_mode: 'full' }, { phishing_probability: 2 }, { prediction: 'safe' }, { mode_results: {} }, { input_mode: 'unknown' }]) assert.throws(() => adaptScan({ ...response(), ...patch }))
  assert.throws(() => adaptScan(null))
})
test('adapter accepts full evidence and only trusted screenshot route', () => {
  const data = response()
  data.input_mode = 'full'; data.crawl.html_available = true; data.crawl.screenshot_available = true
  data.mode_results.full = { status: 'ok', prediction: 'benign', phishing_probability: 0.2 }
  const good = `/scans/${'a'.repeat(32)}/screenshot`
  assert.equal(adaptScan({ ...data, screenshot_url: good }).screenshotPath, good)
  assert.equal(adaptScan({ ...data, screenshot_url: 'https://other.example/screenshot' }).screenshotPath, undefined)
})
test('website validation and identity prevent stale URL results', () => {
  assert.equal(websiteUrl('https://example.com/path#fragment'), 'https://example.com/path')
  for (const raw of ['chrome://settings', 'edge://newtab', 'file:///test', 'https://user:pass@example.com', 'http://example.com:8080']) assert.throws(() => websiteUrl(raw))
  assert.equal(sameWebsite('https://example.com/new', 'https://example.com/old'), false)
  assert.equal(sameWebsite('https://example.com/?q=2', 'https://example.com/?q=1'), false)
  assert.equal(sameWebsite('https://example.com/#new', 'https://example.com/'), true)
  assert.equal(privateHistoryUrl('https://example.com/a?token=secret#secret'), 'https://example.com/a')
})
test('backend configuration restricts remote transport and generates exact host patterns', () => {
  assert.equal(apiBaseUrl('http://127.0.0.1:8000/'), 'http://127.0.0.1:8000')
  assert.equal(backendPattern('https://api.example.com/base'), 'https://api.example.com/*')
  assert.equal(apiBaseUrl('http://172.20.10.5:8010/'), 'http://172.20.10.5:8010')
  assert.equal(backendPattern('http://172.20.10.5:8010'), 'http://172.20.10.5/*')
  assert.throws(() => apiBaseUrl('http://8.8.8.8:8010'))
  assert.throws(() => apiBaseUrl('http://remote.example'))
  assert.throws(() => apiBaseUrl('https://key@example.com'))
})
test('network offline is reported without fabricated result', async () => {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await assert.rejects(checkHealth(`http://127.0.0.1:${address.port}`), /Backend unavailable/)
})
test('HTTP errors, invalid JSON and timeout are actionable', async () => {
  const originalFetch = globalThis.fetch
  try {
    for (const [status, pattern] of [[401, /authentication/], [403, /authentication/], [503, /model is not loaded/], [500, /HTTP 500/], [404, /not found/], [429, /HTTP 429/]] as const) {
      globalThis.fetch = async () => new Response('{}', { status })
      await assert.rejects(request('http://localhost', '/scan'), pattern)
    }
    globalThis.fetch = async () => new Response('invalid')
    await assert.rejects(request('http://localhost', '/scan'), /invalid JSON/)
    globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))) })
    await assert.rejects(request('http://localhost', '/scan', {}, 10), /timed out/)
  } finally { globalThis.fetch = originalFetch }
})

test('background isolates tab results, serializes scans and persists bounded sanitized history', async () => {
  // Automatic scan is off here: this test follows scans the user starts.
  const local: Record<string, unknown> = { settings: { autoScan: false } }, session: Record<string, unknown> = {}, badges: Record<number, string> = {}
  const tabs = new Map<number, { id: number; url: string }>([[1, { id: 1, url: 'https://example.com/a?token=secret' }], [2, { id: 2, url: 'https://other.example/' }]])
  type Listener = (...args: any[]) => any
  const event = () => { const listeners: Listener[] = []; return { addListener: (fn: Listener) => listeners.push(fn), emit: (...args: any[]) => listeners.map((fn) => fn(...args)), listeners } }
  const onMessage = event(), onUpdated = event(), onRemoved = event(), onActivated = event(), onAlarm = event()
  const area = (data: Record<string, unknown>) => ({ get: async (key: string) => ({ [key]: data[key] }), set: async (patch: object) => Object.assign(data, structuredClone(patch)), remove: async (key: string) => { delete data[key] }, setAccessLevel: async () => {} })
  const originalChrome = globalThis.chrome
  let offscreenClosed = 0, offscreenCreated = 0
  globalThis.chrome = {
    runtime: { id: 'test', getURL: (path: string) => `chrome-extension://test/${path}`, getContexts: async () => [{}], ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' }, onMessage, onInstalled: event(), onStartup: event(), sendMessage: async () => {} },
    storage: { local: area(local), session: area(session) },
    action: { setBadgeText: async ({ tabId, text }: { tabId: number; text: string }) => { badges[tabId] = text }, setBadgeBackgroundColor: async () => {} },
    tabs: { get: async (id: number) => { if (!tabs.has(id)) throw new Error('Tab missing'); return tabs.get(id) }, onUpdated, onRemoved, onActivated },
    permissions: { contains: async () => true }, alarms: { create: async () => {}, onAlarm },
    offscreen: { closeDocument: async () => { offscreenClosed++ }, createDocument: async () => { offscreenCreated++ }, Reason: { WORKERS: 'WORKERS' } },
  } as unknown as typeof chrome
  try {
    await import('../src/background/index')
    const dispatch = (message: object, offscreen = false): Promise<{ ok: boolean; error?: string }> => new Promise((resolve) => {
      onMessage.emit(message, { id: 'test', url: `chrome-extension://test/${offscreen ? 'offscreen.html' : 'popup.html'}` }, resolve)
    })
    assert.equal((await dispatch({ type: 'START_SCAN', tabId: 1, url: tabs.get(1)!.url })).ok, true)
    assert.equal(badges[1], '...'); assert.ok(session.activeJob)
    const firstJob = (session.activeJob as { id: string }).id
    assert.equal(offscreenClosed, 1)
    assert.equal(offscreenCreated, 1)
    await dispatch({ type: 'SCAN_PROGRESS', jobId: firstJob, stage: 'brand_lookup', result: adaptScan(response()) }, true)
    assert.equal((session['tab:1'] as { stage: string }).stage, 'brand_lookup')
    assert.equal((session['tab:1'] as { result: { probability: number } }).result.probability, 0.2)
    assert.equal(Object.hasOwn(local, 'history'), false)
    await dispatch({ type: 'SCAN_PROGRESS', jobId: 'stale-job', stage: 'capturing' }, true)
    assert.equal((session['tab:1'] as { stage: string }).stage, 'brand_lookup')
    assert.equal((await dispatch({ type: 'START_SCAN', tabId: 2, url: tabs.get(2)!.url })).ok, false)
    assert.equal((session.activeJob as { id: string }).id, firstJob)
    tabs.set(1, { id: 1, url: 'https://example.com/changed' })
    onUpdated.emit(1, { url: tabs.get(1)!.url })
    await dispatch({ type: 'SCAN_COMPLETE', jobId: firstJob, result: adaptScan(response()) }, true)
    assert.equal(badges[1], ''); assert.equal(session['tab:1'], undefined)
    const history = local.history as { url: string }[]
    assert.equal(history[0].url, 'https://example.com/a'); assert.equal(JSON.stringify(history).includes('secret'), false)
    assert.equal(JSON.stringify(history).includes('screenshot'), false)
    assert.equal((await dispatch({ type: 'START_SCAN', tabId: 2, url: tabs.get(2)!.url })).ok, true)
    const nextJob = (session.activeJob as { id: string }).id
    const phishing = adaptScan({ ...response(), prediction: 'phishing', phishing_probability: 0.9, mode_results: { url_only: { status: 'ok', prediction: 'phishing', phishing_probability: 0.9 } } })
    await dispatch({ type: 'SCAN_COMPLETE', jobId: nextJob, result: phishing }, true)
    assert.equal(badges[2], 'WARN'); assert.equal(session.activeJob, undefined)
    onActivated.emit({ tabId: 1 })
    await dispatch({ type: 'DELETE_HISTORY', id: firstJob })
    assert.equal(badges[1], ''); assert.equal((local.history as unknown[]).length, 1)
    await dispatch({ type: 'START_SCAN', tabId: 2, url: tabs.get(2)!.url })
    await dispatch({ type: 'SCAN_COMPLETE', jobId: (session.activeJob as { id: string }).id, result: adaptScan(response()) }, true)
    assert.equal(badges[2], 'OK')
    await dispatch({ type: 'START_SCAN', tabId: 2, url: tabs.get(2)!.url })
    await dispatch({ type: 'SCAN_COMPLETE', jobId: (session.activeJob as { id: string }).id, error: 'Backend unavailable' }, true)
    assert.equal(badges[2], '!')
    // Simulate worker suspension: durable active job survives, watchdog marks it interrupted.
    await dispatch({ type: 'START_SCAN', tabId: 2, url: tabs.get(2)!.url })
    ;(session.activeJob as { startedAt: number }).startedAt = Date.now() - SCAN_TIMEOUT_MS - 20000
    onAlarm.emit({ name: 'scan-watchdog' })
    await dispatch({ type: 'DELETE_HISTORY', id: 'not-present' }) // Flush serialized mutation queue.
    assert.equal(session.activeJob, undefined); assert.equal(badges[2], '!')
    await dispatch({ type: 'SAVE_SETTINGS', settings: { apiBase: 'http://127.0.0.1:8000', dashboardUrl: 'http://localhost:5173', historyLimit: 10, notifications: false } })
    const { saveHistory } = await import('../src/services/storage')
    for (let i = 0; i < 15; i++) await saveHistory({ id: String(i), url: 'https://example.com/', domain: 'example.com', timestamp: new Date().toISOString(), status: 'error' }, 10)
    assert.equal((local.history as unknown[]).length, 10)
    await dispatch({ type: 'DELETE_HISTORY' }); assert.deepEqual(local.history, [])
  } finally { globalThis.chrome = originalChrome }
})

test('offscreen waits for worker readiness and forwards progress without ending the scan', async () => {
  const originalChrome = globalThis.chrome, originalWorker = globalThis.Worker
  let listener: ((message: any, sender: any, respond: (reply: unknown) => void) => void) | undefined
  const messages: any[] = [], workers: FakeWorker[] = []
  class FakeWorker {
    onmessage?: (event: { data: unknown }) => void
    onerror?: () => void
    onmessageerror?: () => void
    sent: unknown[] = []
    terminated = false
    constructor() { workers.push(this) }
    postMessage(value: unknown) { this.sent.push(value) }
    terminate() { this.terminated = true }
  }
  globalThis.Worker = FakeWorker as unknown as typeof Worker
  globalThis.chrome = { runtime: { id: 'test', onMessage: { addListener: (callback: typeof listener) => { listener = callback } },
    sendMessage: async (message: unknown) => { messages.push(message) } } } as unknown as typeof chrome
  try {
    await import('../src/background/offscreen')
    const job = { id: 'scan-one', tabId: 1, url: 'https://example.org/', apiBase: 'http://localhost', startedAt: Date.now() }
    listener!({ type: 'RUN_SCAN', target: 'offscreen', job }, { id: 'test' }, () => {})
    const worker = workers[0]!
    assert.deepEqual(worker.sent, [{ type: 'PING' }])
    worker.onmessage!({ data: { type: 'ready' } })
    assert.deepEqual(worker.sent[1], job)
    worker.onmessage!({ data: { type: 'progress', jobId: job.id, stage: 'brand_lookup' } })
    assert.equal(messages[0].type, 'SCAN_PROGRESS')
    assert.equal(worker.terminated, false)
    worker.onmessage!({ data: { jobId: job.id, result: adaptScan(response()) } })
    assert.equal(messages[1].type, 'SCAN_COMPLETE')
    assert.equal(worker.terminated, true)
    listener!({ type: 'RUN_SCAN', target: 'offscreen', job }, { id: 'test' }, () => {})
    workers[1]!.onerror!()
    assert.match(messages[2].error, /could not load/)
    assert.equal(workers[1]!.terminated, true)
  } finally { globalThis.chrome = originalChrome; globalThis.Worker = originalWorker }
})

test('Custom CNN brand evidence remains separate from the model verdict in both clients', () => {
  const brand = { status: 'SUSPECTED_IMPERSONATION', brand_name: 'Example',
    official_domains: ['example.org'], domain_in_official_list: false, is_official_site: true,
    confidence: 'HIGH', reasoning: 'Reported brand evidence.',
    sources: ['javascript:alert(1)', 'https://example.org/info?token=secret#fragment'] }
  const raw = { ...upigResponse('full'), threshold: 0.32, html_status: 'CAPTURED',
    screenshot_status: 'CAPTURED', brand_analysis: brand }
  const extension = adaptUpig(raw, 'U-PIG v3 Custom Visual CNN')
  const frontend = adaptPrediction(raw, 'https://example.org/', 'U-PIG v3 Custom Visual CNN')
  assert.equal(extension.prediction, 'benign')
  assert.equal(frontend.prediction, 'BENIGN')
  assert.deepEqual(frontend.brandAnalysis, extension.brandAnalysis)
  assert.equal(extension.brandAnalysis?.status, 'SUSPECTED_IMPERSONATION')
  assert.equal(extension.brandAnalysis?.isOfficialSite, true)
  assert.equal(extension.brandAnalysis?.domainInOfficialList, false)
  assert.deepEqual(extension.brandAnalysis?.sources, ['https://example.org/info'])
  assert.equal(extension.screenshotPath, undefined)
  assert.equal(frontend.screenshotUrl, undefined)
  assert.equal(extension.crawl.image, true)
  assert.equal(extension.threshold, 0.32)
  assert.equal(frontend.modelName, 'U-PIG v3 Custom Visual CNN')
  assert.equal(adaptBrandAnalysis(null), undefined)
  assert.equal(adaptBrandAnalysis({ status: 'invented' }), undefined)
  assert.equal(adaptUpig({ ...raw, brand_analysis: { status: 'UNAVAILABLE' } }, 'U-PIG').brandAnalysis?.status, 'UNAVAILABLE')
  assert.equal(adaptUpig(upigResponse(), 'U-PIG').brandAnalysis, undefined)
})

test('frontend scan uses live Custom CNN metadata and preserves optional brand result', async () => {
  const original = globalThis.fetch, id = 'b'.repeat(32)
  try {
    globalThis.fetch = async (input) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/backend\/upig/, '')
      if (path === '/api/v1/model') return Response.json({ ready: true, architecture: 'U-PIG v3 Custom Visual CNN', epoch: 8 })
      if (path === '/api/v1/scans') return Response.json({ scan_id: id, status: 'queued' })
      return Response.json({ scan_id: id, status: 'completed', result: {
        ...upigResponse(), brand_analysis: { status: 'UNAVAILABLE' },
      } })
    }
    const result = await scanWebsite('https://example.org/')
    assert.match(result.modelName, /Custom Visual CNN · epoch 8/)
    assert.equal(result.brandAnalysis?.status, 'UNAVAILABLE')
    assert.equal(result.prediction, 'BENIGN')
  } finally { globalThis.fetch = original }
})

function upigResponse(mode = 'url', label = 'BENIGN', prob = 0.2) {
  return { prediction: label, phishing_probability: prob, mode, features_used: { url: true, html: ['url_html', 'full'].includes(mode), screenshot: ['url_image', 'full'].includes(mode) }, screenshot_url: null }
}
test('U-PIG adapter supports every real mode and never fabricates other mode scores', () => {
  for (const mode of ['url', 'url_html', 'url_image', 'full']) {
    const adapted = adaptUpig(upigResponse(mode), 'U-PIG · epoch 8')
    assert.equal(adapted.mode, mode === 'url' ? 'url_only' : mode)
    assert.equal(Object.keys(adapted.modes).length, 1)
  }
  const path = `/api/v1/screenshots/${'a'.repeat(32)}`
  assert.equal(adaptUpig({ ...upigResponse('full'), screenshot_url: path }, 'U-PIG').screenshotPath, path)
  for (const path of ['https://evil.example/image', '/api/v1/screenshots/../model', '//evil.example/image']) assert.equal(adaptUpig({ ...upigResponse(), screenshot_url: path }, 'U-PIG').screenshotPath, undefined)
  assert.throws(() => adaptUpig({ ...upigResponse(), mode: 'full' }, 'U-PIG'), /evidence/)
  assert.throws(() => adaptUpig(upigResponse('url', 'UNKNOWN'), 'U-PIG'))
  assert.throws(() => adaptUpig(upigResponse('url', 'BENIGN', NaN), 'U-PIG'))
})
test('adapter accepts captured live U-PIG result and respects backend decisions below 50%', () => {
  // Captured from the running backend for https://example.com/ on 2026-11-17.
  const actual = { url: 'https://example.com/', prediction: 'BENIGN', phishing_probability: 0.01245097, threshold: 0.25000000000000006, mode: 'full', features_used: { url: true, html: true, screenshot: true }, elapsed_ms: 61893, final_url: 'https://example.com/', http_status: null, html_status: 'CAPTURED', screenshot_status: 'CAPTURED', crawl_attempts: 1, warning: null, screenshot_url: '/api/v1/screenshots/9b18205c83924e2999d220518610f239' }
  const result = adaptUpig(actual, 'U-PIG · epoch 8')
  assert.equal(result.mode, 'full'); assert.equal(result.prediction, 'benign'); assert.equal(result.probability, 0.01245097)
  assert.equal(result.screenshotPath, actual.screenshot_url)
  const flagged = adaptUpig(upigResponse('full', 'PHISHING', 0.3), 'U-PIG')
  assert.equal(flagged.prediction, 'phishing'); assert.equal(flagged.probability, 0.3)
})
test('API detects declared contracts, polls U-PIG jobs, and preserves CrossPhire scans', async () => {
  const original = globalThis.fetch, id = 'a'.repeat(32)
  let posts = 0, polls = 0
  const upigPaths = { '/api/v1/scans': { post: {} }, '/api/v1/scans/{scan_id}': { get: {} }, '/api/v1/model': { get: {} } }
  try {
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/backend\/upig/, '')
      if (path === '/openapi.json') return Response.json({ paths: upigPaths })
      if (path === '/api/v1/model') return Response.json({ ready: true, architecture: 'U-PIG', epoch: 8 })
      if (path === '/api/v1/scans') { posts++; assert.equal(init?.method, 'POST'); return Response.json({ scan_id: id, status: 'queued' }) }
      polls++; return Response.json({ scan_id: id, status: 'completed', result: upigResponse('full') })
    }
    assert.equal(await identifyBackend('http://localhost'), 'upig')
    assert.match(await modelInfo('http://localhost'), /epoch 8/)
    const result = await scanUrl('http://localhost', 'https://example.com/')
    assert.equal(result.mode, 'full'); assert.equal(posts, 1); assert.equal(polls, 1)
    globalThis.fetch = async (input) => Response.json(new URL(String(input), 'http://localhost').pathname.replace(/^\/backend\/upig/, '') === '/openapi.json' ? { paths: { '/scan': { post: {} }, '/model-info': { get: {} } } } : response())
    assert.equal((await scanUrl('http://localhost', 'https://example.com/')).mode, 'url_only')
    globalThis.fetch = async () => Response.json({ paths: {} })
    await assert.rejects(identifyBackend('http://localhost'), /Unsupported backend/)
  } finally { globalThis.fetch = original }
})
test('both clients deliver the model result while Brand Lookup is still running', async () => {
  const original = globalThis.fetch, id = 'c'.repeat(32)
  let polls = 0
  try {
    globalThis.fetch = async (input) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/backend\/upig/, '')
      if (path === '/openapi.json') return Response.json({ paths: { '/api/v1/scans': { post: {} }, '/api/v1/scans/{scan_id}': { get: {} }, '/api/v1/model': { get: {} } } })
      if (path === '/api/v1/model') return Response.json({ ready: true, architecture: 'U-PIG Custom CNN', epoch: 5 })
      if (path === '/api/v1/scans') return Response.json({ scan_id: id, status: 'queued', stage: 'queued' })
      polls++
      return Response.json({ scan_id: id, status: polls === 1 ? 'running' : 'completed', stage: polls === 1 ? 'brand_lookup' : 'completed',
        result: { ...upigResponse(), brand_analysis: polls === 1 ? null : { status: 'BRAND_IDENTIFIED', brand_name: 'Example' } } })
    }
    let extensionPartial = false
    const extension = await scanUrl('http://localhost', 'https://example.org/', 10000, (stage, result) => {
      if (stage === 'brand_lookup') { assert.equal(result?.prediction, 'benign'); extensionPartial = true }
    })
    assert.equal(extensionPartial, true)
    assert.equal(extension.brandAnalysis?.brandName, 'Example')
    polls = 0
    let frontendPartial = false
    const frontend = await scanWebsite('https://example.org/', undefined, (stage, result) => {
      if (stage.includes('Checking brand')) { assert.equal(result?.prediction, 'BENIGN'); frontendPartial = true }
    })
    assert.equal(frontendPartial, true)
    assert.equal(frontend.brandAnalysis?.brandName, 'Example')
  } finally { globalThis.fetch = original }
})

test('U-PIG failed jobs, invalid IDs/statuses and polling deadline stop safely', async () => {
  const original = globalThis.fetch, id = 'a'.repeat(32)
  let job: Record<string, unknown> = {}
  try {
    globalThis.fetch = async (input) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/backend\/upig/, '')
      return Response.json(path === '/openapi.json' ? { paths: { '/api/v1/scans': { post: {} }, '/api/v1/scans/{scan_id}': { get: {} }, '/api/v1/model': { get: {} } } } : path === '/api/v1/model' ? { ready: true, architecture: 'U-PIG', epoch: 8 } : job)
    }
    for (const [value, error] of [[{ scan_id: '../bad', status: 'queued' }, /invalid.*scan ID/], [{ scan_id: id, status: 'failed', error: 'Inference failed' }, /Inference failed/], [{ scan_id: id, status: 'unknown' }, /invalid.*status/]] as const) {
      job = value; await assert.rejects(scanUrl('http://localhost', 'https://example.com/'), error)
    }
    job = { scan_id: id, status: 'running' }
    await assert.rejects(scanUrl('http://localhost', 'https://example.com/', 30), /timed out/)
  } finally { globalThis.fetch = original }
})
test('production manifest references built entries with minimal permissions', () => {
  const manifest = JSON.parse(readFileSync('dist/manifest.json', 'utf8'))
  assert.equal(manifest.manifest_version, 3)
  for (const file of [manifest.action.default_popup, manifest.background.service_worker, manifest.icons['128'], 'offscreen.html']) assert.equal(existsSync(`dist/${file}`), true, file)
  // 'tabs' lets the automatic scan read the address of a tab that finished loading; no access to page content.
  assert.deepEqual([...manifest.permissions].sort(), ['activeTab', 'alarms', 'offscreen', 'storage', 'tabs'])
  assert.equal(manifest.host_permissions.some((host: string) => host.includes('*://*') || host.includes('<all_urls>')), false)
  const background = readFileSync('dist/background.js', 'utf8')
  assert.equal(background.includes('onMessage'), true)
  assert.equal(existsSync('dist/assets/scan.worker.js'), true)
})


test('extension authenticates protected endpoints while frontend delegates credentials to its proxy', async () => {
  const originalFetch = globalThis.fetch
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const id = 'd'.repeat(32), calls: string[] = []
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => 'test-key' } })
  try {
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/backend\/upig/, '')
      const headers = new Headers(init?.headers)
      calls.push(path)
      assert.equal(headers.get('X-API-Key'), path.startsWith('/api/v1/') && !String(input).startsWith('/backend/upig') ? 'test-key' : null)
      if (path === '/openapi.json') return Response.json({ paths: { '/api/v1/model': { get: {} }, '/api/v1/scans': { post: {} }, '/api/v1/scans/{scan_id}': { get: {} } } })
      if (path === '/api/v1/model') return Response.json({ ready: true, architecture: 'U-PIG', epoch: 8 })
      if (path === '/api/v1/scans') return Response.json({ scan_id: id, status: 'queued' })
      return Response.json({ scan_id: id, status: 'completed', result: upigResponse() })
    }
    await scanUrl('http://172.20.10.5:8010', 'https://example.org/', 10000, undefined, 'test-key')
    await scanWebsite('https://example.org/')
    assert.equal(calls.filter(path => path === '/api/v1/model').length, 2)
    assert.equal(calls.filter(path => path === '/api/v1/scans').length, 2)
    assert.equal(calls.filter(path => path === '/api/v1/scans/' + id).length, 2)
    await request('http://172.20.10.5:8010', '/health', {}, 10000, 'test-key')
  } finally {
    globalThis.fetch = originalFetch
    if (storageDescriptor) Object.defineProperty(globalThis, 'sessionStorage', storageDescriptor)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
})


test('brand adapters preserve the cloned backend contract and reject unsafe or oversized logos', () => {
  const raster = 'data:image/png;base64,iVBORw0KGgo='
  const raw = { status: 'BRAND_IDENTIFIED', brand_name: 'Example', registered_domain: 'example.com',
    aliases: ['Example Inc', 'Example Inc', null], official_domains: ['example.org', '.gov.br'],
    domain_in_official_list: false, is_official_site: true,
    logos: [{ url: 'https://example.org/logo.png?token=private#x', data_uri: raster, verified: true },
      { data_uri: 'data:image/svg+xml;base64,AAAA', url: 'javascript:alert(1)' },
      { data_uri: 'data:image/png;base64,' + 'A'.repeat(180000) }] }
  const brand = adaptBrandAnalysis(raw)!
  assert.equal(brand.registeredDomain, 'example.com')
  assert.deepEqual(brand.aliases, ['Example Inc'])
  assert.deepEqual(brand.logos, [{ url: 'https://example.org/logo.png', dataUri: raster, verified: true }])
  assert.deepEqual(adaptPrediction({ ...upigResponse(), brand_analysis: raw }, 'https://example.com/').brandAnalysis, brand)
  assert.equal(brand.status, 'BRAND_IDENTIFIED')
  for (const status of ['OFFICIAL_DOMAIN', 'SUSPECTED_IMPERSONATION', 'BRAND_IDENTIFIED', 'UNKNOWN', 'UNAVAILABLE']) {
    assert.equal(adaptBrandAnalysis({ status })?.status, status)
  }
})

test('both clients read the Brand_Discovery brand_analysis that U-PIG returns', () => {
  // Shape copied from BEPBL6 app/brand_analysis.py (provider "brand_discovery").
  const paypal = { brand_id: 'lookup:Q483959', name: 'PayPal', match_sources: ['page_claim'], domains: ['paypal.com'], domain_in_bkb: false }
  const base = { provider: 'brand_discovery', status: 'POSSIBLE_EXISTING', scope: 'PAGE', site_host: 'login.example.org', registered_domain: 'example.org',
    site_name: 'PayPal', brand_name: 'PayPal', logos: [{ data_uri: 'data:image/png;base64,iVBORw0KGgo=', content_type: 'image/png' }],
    identity_verified: false, candidates: [paypal], bkb: { status: 'NOT_CHECKED', classification_reason: 'BIR_NOT_CONFIGURED', brand_id: null, brand_name: null } }
  const raw = { ...upigResponse(), brand_analysis: base }
  const extension = adaptUpig(raw, 'U-PIG').brandAnalysis, frontend = adaptPrediction(raw, 'https://login.example.org/').brandAnalysis
  assert.equal(extension?.status, 'SUSPECTED_IMPERSONATION'); assert.equal(frontend?.status, 'SUSPECTED_IMPERSONATION')
  assert.equal(extension?.brandName, 'PayPal'); assert.equal(extension?.registeredDomain, 'example.org')
  assert.deepEqual(extension?.officialDomains, ['paypal.com']); assert.equal(extension?.domainInOfficialList, false)
  assert.equal(extension?.logos.length, 1); assert.equal(extension?.isOfficialSite, undefined)
  assert.deepEqual(frontend?.bkb, { status: 'IN_BKB', brandId: 'lookup:Q483959', brandName: 'PayPal', matchedBy: 'name', domainInBkb: false })
  const official = adaptBrandAnalysis({ ...base, candidates: [{ ...paypal, name: 'Other' }, { ...paypal, match_sources: ['bkb_domain'], domain_in_bkb: true }], brand_name: null, logos: [] })
  assert.equal(official?.status, 'OFFICIAL_DOMAIN'); assert.equal(official?.brandName, 'PayPal'); assert.match(official?.reasoning ?? '', /Other/)
  const ambiguous = adaptBrandAnalysis({ ...base, brand_name: null, candidates: [paypal, { ...paypal, name: 'Other' }] })
  assert.equal(ambiguous?.status, 'BRAND_IDENTIFIED'); assert.equal(ambiguous?.brandName, 'PayPal')
  const claim = adaptBrandAnalysis({ ...base, status: 'NEEDS_VERIFICATION', site_name: 'Example Shop', brand_name: null, candidates: [], logos: [], candidate_profile: { description_hint: 'A shop.' } })
  assert.equal(claim?.status, 'BRAND_IDENTIFIED'); assert.equal(claim?.brandName, 'Example Shop'); assert.equal(claim?.description, 'A shop.')
  assert.equal(adaptBrandAnalysis({ ...base, status: 'NOT_FOUND', site_name: null, brand_name: null, candidates: [], logos: [] })?.status, 'UNKNOWN')
  assert.equal(adaptBrandAnalysis({ provider: 'brand_discovery', status: 'UNAVAILABLE' })?.status, 'UNAVAILABLE')
})

test('both brand cards render backend identity, aliases, logos, sources and independent domain evidence', () => {
  const analysis = adaptBrandAnalysis({ status: 'BRAND_IDENTIFIED', brand_name: 'Example', organization: 'Example Org',
    registered_domain: 'example.com', aliases: ['Example Inc'], official_domains: ['example.org'],
    domain_in_official_list: false, is_official_site: true, confidence: 'HIGH',
    reasoning: '<script>external evidence</script>', sources: ['https://example.org/info'],
    logos: [{ data_uri: 'data:image/png;base64,iVBORw0KGgo=', verified: true }] })!
  const frontendRenderer = createRequire(new URL('../../phishguard-fe/package.json', import.meta.url))('react-dom/server') as typeof import('react-dom/server')
  for (const [view, render] of [[ExtensionBrandView, renderToStaticMarkup], [FrontendBrandView, frontendRenderer.renderToStaticMarkup]] as const) {
    const html = render(createElement(view, { analysis }))
    for (const value of ['Example Org', 'example.com', 'Example Inc', 'example.org', 'Verification sources', 'data:image/png;base64,']) assert.ok(html.includes(value), value)
    assert.ok(html.includes('&lt;script&gt;external evidence&lt;/script&gt;'))
    assert.ok(html.includes('Matches official domain list</dt><dd>No'))
    assert.ok(html.includes('Lookup service considers site official</dt><dd>Yes'))
    assert.ok(render(createElement(view, { pending: true })).includes('Waiting for brand lookup'))
    assert.ok(render(createElement(view, {})).includes('No brand information was returned'))
    assert.ok(render(createElement(view, { analysis: adaptBrandAnalysis({ status: 'UNAVAILABLE' }) })).includes('model prediction remains available'))
  }
})
