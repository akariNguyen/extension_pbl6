import { useEffect, useState } from 'react'
import { ArrowUpRight, Clock3, Globe2, Radar, RotateCw, Settings2, Shield, ChevronLeft, AlertTriangle } from 'lucide-react'
import { PredictionResult } from '../components/PredictionResult'
import { History } from '../pages/History'
import { Settings } from '../pages/Settings'
import { DEFAULT_SETTINGS, getSettings, send } from '../services/storage'
import { SCAN_STAGES, type Health, type Settings as SettingsType, type TabState } from '../types/api'
import { sameWebsite, websiteUrl } from '../utils/url'

export function App() {
  const [page, setPage] = useState(location.hash.slice(1) || 'scan')
  const [tab, setTab] = useState<chrome.tabs.Tab>(), [state, setState] = useState<TabState>()
  const [settings, setSettings] = useState<SettingsType>(DEFAULT_SETTINGS)
  const [health, setHealth] = useState<Health>(), [error, setError] = useState(''), [loaded, setLoaded] = useState(false), [starting, setStarting] = useState(false)
  const [faviconFailed, setFaviconFailed] = useState(false)
  useEffect(() => {
    const hashChange = () => setPage(location.hash.slice(1) || 'scan')
    window.addEventListener('hashchange', hashChange)
    return () => window.removeEventListener('hashchange', hashChange)
  }, [])
  useEffect(() => {
    let disposed = false
    const refresh = async () => {
      try {
        const [current] = await chrome.tabs.query({ active: true, currentWindow: true })
        const config = await getSettings()
        const saved = current?.id !== undefined ? (await chrome.storage.session.get(`tab:${current.id}`))[`tab:${current.id}`] as TabState | undefined : undefined
        if (disposed) return
        setTab(current); setSettings(config); setState(saved && sameWebsite(current?.url, saved.url) ? saved : undefined); setLoaded(true)
      } catch (e) { if (!disposed) { setError((e as Error).message); setLoaded(true) } }
    }
    void refresh()
    const storageChange = () => { void refresh() }
    const tabChange = () => { setError(''); setFaviconFailed(false); void refresh() }
    chrome.storage.onChanged.addListener(storageChange)
    chrome.tabs.onActivated.addListener(tabChange)
    chrome.tabs.onUpdated.addListener(tabChange)
    return () => { disposed = true; chrome.storage.onChanged.removeListener(storageChange); chrome.tabs.onActivated.removeListener(tabChange); chrome.tabs.onUpdated.removeListener(tabChange) }
  }, [])
  useEffect(() => {
    let disposed = false
    setHealth(undefined)
    void send<Health>({ type: 'HEALTH' }).then((data) => { if (!disposed) setHealth(data) }).catch(() => { if (!disposed) setHealth({ status: 'offline', modelLoaded: false }) })
    return () => { disposed = true }
  }, [settings.apiBase, page])
  let url: string | undefined, unsupported = ''
  try { url = websiteUrl(tab?.url ?? '') } catch (e) { unsupported = tab?.url ? (e as Error).message : 'Open an HTTP(S) website, then click the PhishGuard toolbar icon.' }
  const scanning = state?.status === 'scanning' || starting
  // brand = true only from the "Identify brand" button: the plain and the automatic scan skip the slow brand lookup.
  const scan = async (brand = false) => {
    setError(''); setStarting(true)
    try { if (url && tab?.id !== undefined) await send({ type: 'START_SCAN', tabId: tab.id, url, brand }) }
    catch (e) { setError((e as Error).message) } finally { setStarting(false) }
  }
  const go = (next: string) => { location.hash = next }
  return <div className="app-shell"><header><div className="brand-mark"><Shield size={24} /></div><div className="brand"><strong>PhishGuard <span>AI</span></strong><small>REAL-TIME WEBSITE PROTECTION</small></div><button className="icon-button" aria-label="Open settings" onClick={() => go('settings')}><Settings2 size={19} /></button></header><div className="connection"><span className={`status-dot ${health?.modelLoaded ? 'online' : ''}`} />{!health ? 'Checking backend…' : health.status === 'offline' ? 'Backend offline' : health.modelLoaded ? 'Backend connected · Model ready' : 'Backend online · Model not ready'}<span className="version">v1.0</span></div><main>{page !== 'scan' && page !== 'warning' && <button className="back" onClick={() => go('scan')}><ChevronLeft size={16} /> Back to scanner</button>}{page === 'settings' ? <Settings /> : page === 'history' ? <History /> : page === 'warning' ? <section className="card verdict danger" role="alert"><div className="row"><div className="verdict-icon"><AlertTriangle size={27} /></div><div><span className="eyebrow">AUTOMATIC SCAN</span><h2>PHISHING WARNING</h2></div></div><p>Potential Phishing Website Detected</p><p><strong>{new URLSearchParams(location.search).get('host')}</strong></p><p>Model phishing score: {new URLSearchParams(location.search).get('score')}%</p><p>Do not enter passwords, card numbers or OTP codes on this website.</p><button className="button primary" onClick={() => window.close()}>Close</button></section> : <>
    <div className="section-heading"><div><span className="eyebrow">BROWSE WITH CONFIDENCE</span><h1>Website scanner</h1></div><Radar size={22} className="accent" /></div>
    <section className="card website"><span className="eyebrow">CURRENT WEBSITE</span><div className="row website-domain"><div className="favicon">{tab?.favIconUrl && !faviconFailed && /^https?:/.test(tab.favIconUrl) ? <img src={tab.favIconUrl} alt="" referrerPolicy="no-referrer" onError={() => setFaviconFailed(true)} /> : <Globe2 size={21} />}</div><div className="website-text"><h2>{url ? new URL(url).hostname : 'Unsupported page'}</h2><p className="truncate" title={url}>{url ?? 'HTTP / HTTPS websites only'}</p></div></div>{unsupported && loaded && <p className="notice">{unsupported}</p>}<button className="button primary" disabled={!loaded || !url || scanning} onClick={() => void scan(state?.brand === true)}>{scanning ? <RotateCw size={17} className="spin" /> : <Radar size={17} />}{scanning ? 'Analyzing website…' : state?.result ? 'Scan Again' : 'Scan Current Website'}</button><p className="scan-caption">{settings.autoScan ? 'Automatic scan is on: each website you open is sent to your backend.' : 'URL sent only when you scan.'} Analyzed by your connected AI model.</p></section>
    {(error || state?.error) && <div className="error" role="alert"><AlertTriangle size={18} /><div>{error || state?.error}<button className="text-button" disabled={!url || scanning} onClick={() => void scan()}>Retry scan</button></div></div>}
    {state?.result ? <PredictionResult key={state.jobId} result={state.result} apiBase={state.apiBase} timestamp={state.startedAt} brandPending={scanning && state.brand === true} onIdentify={url && !scanning ? () => void scan(true) : undefined} /> : scanning ? null : <section className="empty"><div className="empty-shield"><Shield size={31} /></div><h3>Know before you trust</h3><p>Scan this website for phishing signals<br />using multimodal AI analysis.</p><div className="evidence-tags"><span>URL</span><span>HTML</span><span>SCREENSHOT</span></div></section>}
    {scanning ? <section className="card loading" aria-live="polite" aria-busy="true"><div className="row"><Radar className="spin accent" size={24} /><div><h3>{state?.stage ? SCAN_STAGES[state.stage] : 'Connecting to backend'}</h3><p>URL, page content and screenshot</p></div></div><div className="skeleton" /><div className="skeleton short" /><p>You can close this popup. Capture and optional brand lookup continue for up to six minutes.</p></section> : null}
    <div className="bottom-actions"><button className="button secondary" onClick={() => go('history')}><Clock3 size={16} /> Scan History</button><button className="button secondary" onClick={() => { void chrome.tabs.create({ url: settings.dashboardUrl }).catch((e: Error) => setError(e.message)) }}>Dashboard <ArrowUpRight size={16} /></button></div>
    </>}</main><footer><Shield size={12} /><span>PHISHGUARD AI</span><span>Multimodal AI analysis</span></footer></div>
}
