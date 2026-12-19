import { formatProbability } from '../utils/probability'
import { checkHealth, modelInfo } from '../services/api'
import { getHistory, getSettings, saveHistory } from '../services/storage'
import { SCAN_TIMEOUT_MS, type Job, type Message, type Reply, type TabState } from '../types/api'
import { apiBaseUrl, backendPattern, privateHistoryUrl, sameWebsite, websiteUrl } from '../utils/url'

// Serialize mutations; all durable state lives in Chrome storage, not this queue.
let mutations: Promise<unknown> = Promise.resolve()
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = mutations.then(work, work)
  mutations = next.catch(() => undefined)
  return next
}
const stateKey = (tabId: number) => `tab:${tabId}`
async function badge(tabId: number, state?: TabState) {
  const text = !state ? '' : state.status === 'scanning' ? '...' : state.status === 'error' ? '!' : state.result?.prediction === 'phishing' ? 'WARN' : 'OK'
  const color = !state || state.status === 'scanning' ? '#475569' : state.status === 'error' ? '#d97706' : state.result?.prediction === 'phishing' ? '#ef4444' : '#10b981'
  await Promise.all([chrome.action.setBadgeText({ tabId, text }), chrome.action.setBadgeBackgroundColor({ tabId, color })]).catch(() => undefined)
}
async function offscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] })
  // A previous document may still refer to worker assets removed by a rebuild.
  // Scans are serialized, so no active scan is interrupted here.
  if (contexts.length) await chrome.offscreen.closeDocument()
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: [chrome.offscreen.Reason.WORKERS], justification: 'Run AI backend requests and polling in a Web Worker after the popup closes.' })
}
async function finish(message: Extract<Message, { type: 'SCAN_COMPLETE' }>) {
  const { activeJob } = await chrome.storage.session.get('activeJob') as { activeJob?: Job }
  if (!activeJob || activeJob.id !== message.jobId) return
  const settings = await getSettings()
  const previous = (await chrome.storage.session.get(stateKey(activeJob.tabId)))[stateKey(activeJob.tabId)] as TabState | undefined
  const result = message.result ?? (previous?.jobId === activeJob.id ? previous.result : undefined)
  const error = message.error || (!result ? 'Scan did not return a result.' : undefined)
  const state: TabState = { url: activeJob.url, apiBase: activeJob.apiBase, jobId: activeJob.id, startedAt: activeJob.startedAt, status: error ? 'error' : 'complete', brand: activeJob.brand, result, error }
  // Never persist raw response, HTML, screenshot bytes, query parameters or fragments in history.
  if (!(activeJob.auto && error)) await saveHistory({
    id: activeJob.id, url: privateHistoryUrl(activeJob.url), domain: new URL(activeJob.url).hostname,
    timestamp: new Date().toISOString(), status: state.status === 'complete' ? 'complete' : 'error',
    prediction: result?.prediction, probability: result?.probability, model: result?.model, mode: result?.mode,
    error: error ? 'Scan failed. Run a new scan to see current error details.' : undefined,
  }, settings.historyLimit)
  const tab = await chrome.tabs.get(activeJob.tabId).catch(() => undefined)
  const stored = (await chrome.storage.session.get(stateKey(activeJob.tabId)))[stateKey(activeJob.tabId)] as TabState | undefined
  if (tab && stored?.jobId === activeJob.id && sameWebsite(tab.url, activeJob.url)) {
    await chrome.storage.session.set({ [stateKey(activeJob.tabId)]: state })
    await badge(activeJob.tabId, state)
  } else {
    await chrome.storage.session.remove(stateKey(activeJob.tabId))
    await badge(activeJob.tabId)
  }
  await chrome.storage.session.remove('activeJob')
  if (!error && result?.prediction === 'phishing' && activeJob.auto) await warn(activeJob.url, result.probability)
  if (!error && result?.prediction === 'phishing' && settings.notifications && await chrome.permissions.contains({ permissions: ['notifications'] })) {
    await chrome.notifications.create(activeJob.id, { type: 'basic', iconUrl: 'icons/shield.png', title: 'Potential Phishing Website Detected', message: `${new URL(activeJob.url).hostname} · ${formatProbability(result.probability)}% model phishing score` }).catch(() => undefined)
  }
}
// One warning window per website and browser session; a manual scan already shows its result in the popup.
async function warn(url: string, probability: number) {
  const host = new URL(url).hostname, key = `warned:${host}`
  if ((await chrome.storage.session.get(key))[key]) return
  await chrome.storage.session.set({ [key]: true })
  await chrome.windows.create({ url: `popup.html?host=${encodeURIComponent(host)}&score=${formatProbability(probability)}#warning`, type: 'popup', width: 420, height: 470, focused: true }).catch(() => undefined)
}
const LOCAL_HOST = /^(localhost|\[.*\]|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/
// Search result pages are lists of other websites, not a website to judge: never scanned automatically (manual scan stays).
const SEARCH_ENGINE = /^(www\.)?(google\.[a-z]{2,3}(\.[a-z]{2})?|bing\.com|duckduckgo\.com|baidu\.com|coccoc\.com|yandex\.[a-z]{2,3})$|(^|\.)search\.yahoo\.com$|^search\.brave\.com$/
// Page loaded: scan it without brand identification. Local and LAN pages (the backend, the dashboard) are skipped.
async function autoScan(tabId: number, raw?: string) {
  if (!raw || !(await getSettings()).autoScan) return
  let url: string
  try { url = websiteUrl(raw) } catch { return }
  const host = new URL(url).hostname
  if (LOCAL_HOST.test(host) || !host.includes('.') || SEARCH_ENGINE.test(host)) return
  const state = (await chrome.storage.session.get(stateKey(tabId)))[stateKey(tabId)] as TabState | undefined
  if (state?.url === url) return
  await startScan(tabId, url, false, true).catch(() => undefined)
}
// Scans run one at a time: the newest page that loaded meanwhile is scanned next.
async function nextAuto() {
  const { pendingAuto } = await chrome.storage.session.get('pendingAuto') as { pendingAuto?: { tabId: number; url: string } }
  if (!pendingAuto) return
  await chrome.storage.session.remove('pendingAuto')
  const tab = await chrome.tabs.get(pendingAuto.tabId).catch(() => undefined)
  if (sameWebsite(tab?.url, pendingAuto.url)) await autoScan(pendingAuto.tabId, pendingAuto.url)
}
async function startScan(tabId: number, raw: string, brand = false, auto = false) {
  const url = websiteUrl(raw), tab = await chrome.tabs.get(tabId)
  if (!sameWebsite(tab.url, url)) throw new Error('The tab changed URL. Reopen the popup and try again.')
  const { activeJob } = await chrome.storage.session.get('activeJob') as { activeJob?: Job }
  if (activeJob && Date.now() - activeJob.startedAt < SCAN_TIMEOUT_MS + 15000) {
    if (activeJob.tabId === tabId && activeJob.url === url && (activeJob.brand || !brand)) {
      // The page was reloaded during its scan: show that scan again instead of starting a second one.
      const key = stateKey(tabId)
      if (!(await chrome.storage.session.get(key))[key]) {
        const running: TabState = { url, apiBase: activeJob.apiBase, jobId: activeJob.id, startedAt: activeJob.startedAt, status: 'scanning', brand: activeJob.brand }
        await chrome.storage.session.set({ [key]: running })
        await badge(tabId, running)
      }
      return
    }
    if (auto) { await chrome.storage.session.set({ pendingAuto: { tabId, url } }); return }
    throw new Error('Another scan is in progress. Wait for it to finish before starting a new scan.')
  }
  if (activeJob) await finish({ type: 'SCAN_COMPLETE', jobId: activeJob.id, error: 'Previous scan was interrupted. Please retry.' })
  const settings = await getSettings()
  if (!await chrome.permissions.contains({ origins: [backendPattern(settings.apiBase)] })) throw new Error('Backend host access is missing. Check Settings and manifest host_permissions.')
  const job: Job = { id: crypto.randomUUID(), tabId, url, apiBase: settings.apiBase, startedAt: Date.now(), brand, auto }
  const state: TabState = { url, apiBase: job.apiBase, jobId: job.id, startedAt: job.startedAt, status: 'scanning', brand }
  await chrome.storage.session.set({ activeJob: job, [stateKey(tabId)]: state })
  await badge(tabId, state)
  try {
    await offscreen()
    await chrome.runtime.sendMessage({ type: 'RUN_SCAN', target: 'offscreen', job: { ...job, apiKey: settings.apiKey } } satisfies Message)
  } catch (error) {
    await finish({ type: 'SCAN_COMPLETE', jobId: job.id, error: error instanceof Error ? error.message : 'Could not start scan worker.' })
  }
}
async function handle(message: Message): Promise<unknown> {
  switch (message.type) {
    case 'SCAN_PROGRESS': return serialize(async () => {
      const { activeJob } = await chrome.storage.session.get('activeJob') as { activeJob?: Job }
      if (!activeJob || activeJob.id !== message.jobId) return
      const key = stateKey(activeJob.tabId)
      const state = (await chrome.storage.session.get(key))[key] as TabState | undefined
      const tab = await chrome.tabs.get(activeJob.tabId).catch(() => undefined)
      if (!state || state.jobId !== message.jobId || !sameWebsite(tab?.url, activeJob.url)) return
      const updated = { ...state, stage: message.stage, result: message.result ?? state.result }
      await chrome.storage.session.set({ [key]: updated })
      if (updated.result) await badge(activeJob.tabId, { ...updated, status: 'complete' })
    })
    case 'START_SCAN': return serialize(() => startScan(message.tabId, message.url, message.brand === true))
    case 'SCAN_COMPLETE': return serialize(async () => { await finish(message); await nextAuto() })
    case 'HEALTH': return checkHealth((await getSettings()).apiBase)
    case 'MODEL_INFO': { const settings = await getSettings(); return modelInfo(settings.apiBase, undefined, undefined, settings.apiKey) }
    case 'DELETE_HISTORY': return serialize(async () => { await chrome.storage.local.set({ history: message.id ? (await getHistory()).filter((entry) => entry.id !== message.id) : [] }) })
    case 'SAVE_SETTINGS': return serialize(async () => {
      const settings = { ...message.settings, apiBase: apiBaseUrl(message.settings.apiBase), apiKey: message.settings.apiKey?.trim() ?? '' }
      const dashboard = new URL(settings.dashboardUrl)
      if (!['http:', 'https:'].includes(dashboard.protocol) || dashboard.username || dashboard.password) throw new Error('Dashboard must be an HTTP(S) URL without credentials.')
      if (!Number.isInteger(settings.historyLimit) || settings.historyLimit < 10 || settings.historyLimit > 500) throw new Error('History limit must be an integer from 10 to 500.')
      if (!await chrome.permissions.contains({ origins: [backendPattern(settings.apiBase)] })) throw new Error('Add the exact backend host to manifest.json host_permissions, rebuild and reload the extension first.')
      if (settings.notifications && !await chrome.permissions.contains({ permissions: ['notifications'] })) throw new Error('Notification permission was not granted.')
      await chrome.storage.local.set({ settings, history: (await getHistory()).slice(0, settings.historyLimit) })
    })
  }
}
chrome.runtime.onMessage.addListener((message: Message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.type === 'RUN_SCAN') return
  if (['SCAN_COMPLETE', 'SCAN_PROGRESS'].includes(message?.type) && sender.url !== chrome.runtime.getURL('offscreen.html')) return
  if (!['START_SCAN', 'SCAN_COMPLETE', 'SCAN_PROGRESS', 'HEALTH', 'MODEL_INFO', 'DELETE_HISTORY', 'SAVE_SETTINGS'].includes(message?.type)) return
  void handle(message).then((data) => respond({ ok: true, data } satisfies Reply)).catch((error) => respond({ ok: false, error: error instanceof Error ? error.message : 'Extension request failed.' } satisfies Reply))
  return true
})
async function invalidate(tabId: number) {
  await chrome.storage.session.remove(stateKey(tabId))
  await badge(tabId)
}
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url !== undefined || change.status === 'loading') void serialize(() => invalidate(tabId))
  if (change.status === 'complete') void serialize(() => autoScan(tabId, tab.url))
})
chrome.tabs.onRemoved.addListener((tabId) => { void serialize(() => invalidate(tabId)) })
chrome.tabs.onActivated.addListener(({ tabId }) => {
  void serialize(async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined)
    const state = (await chrome.storage.session.get(stateKey(tabId)))[stateKey(tabId)] as TabState | undefined
    if (state && !sameWebsite(tab?.url, state.url)) await invalidate(tabId)
    else await badge(tabId, state)
    // A tab that loaded before the extension did (or while another scan held the queue) is scanned when it is shown.
    if (!state) await autoScan(tabId, tab?.url)
  })
})
// Extension installed, reloaded or browser started: the page already on screen never fires a load event.
async function scanActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (tab?.id !== undefined && tab.status === 'complete') await autoScan(tab.id, tab.url)
}
chrome.runtime.onInstalled.addListener(() => { void serialize(scanActiveTab) })
chrome.runtime.onStartup.addListener(() => { void serialize(scanActiveTab) })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'scan-watchdog') return
  void serialize(async () => {
    const { activeJob } = await chrome.storage.session.get('activeJob') as { activeJob?: Job }
    if (activeJob && Date.now() - activeJob.startedAt > SCAN_TIMEOUT_MS + 15000) await finish({ type: 'SCAN_COMPLETE', jobId: activeJob.id, error: 'Scan was interrupted or timed out. Please retry.' })
    await nextAuto()
  })
})
void chrome.alarms.create('scan-watchdog', { periodInMinutes: 1 })
void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
