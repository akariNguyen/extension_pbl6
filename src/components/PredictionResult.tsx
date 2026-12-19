import { formatProbability } from '../utils/probability'
import { useEffect, useState } from 'react'
import { ShieldAlert, ShieldCheck, ImageOff, Layers3 } from 'lucide-react'
import { MODE_NAMES, type ScanResult } from '../types/api'
import { getSettings } from '../services/storage'
import { BrandAnalysisView } from './BrandAnalysisView'

export function PredictionResult({ result, apiBase, timestamp, brandPending = false, onIdentify }: { result: ScanResult; apiBase: string; timestamp: number; brandPending?: boolean; onIdentify?: () => void }) {
  const phishing = result.prediction === 'phishing'
  const [preview, setPreview] = useState<string>()
  useEffect(() => {
    let blobUrl: string | undefined, disposed = false
    const controller = new AbortController()
    setPreview(undefined)
    if (result.screenshotPath) {
      void getSettings().then((settings) => fetch(`${apiBase}${result.screenshotPath}`, { headers: result.screenshotPath?.startsWith('/api/v1/') && settings.apiBase === apiBase && settings.apiKey ? { 'X-API-Key': settings.apiKey } : {}, signal: controller.signal, credentials: 'omit', redirect: 'error', cache: 'no-store' })).then(async (response) => {
        if (!response.ok || !response.headers.get('content-type')?.startsWith('image/png')) return
        const blob = await response.blob()
        if (disposed || blob.size > 6000000) return
        blobUrl = URL.createObjectURL(blob); setPreview(blobUrl)
      }).catch(() => undefined)
    }
    return () => { disposed = true; controller.abort(); if (blobUrl) URL.revokeObjectURL(blobUrl) }
  }, [apiBase, result.screenshotPath])
  return <>
    <section className={`card verdict ${phishing ? 'danger' : 'safe'}`} aria-live="polite">
      <div className="row"><div className="verdict-icon">{phishing ? <ShieldAlert size={27} /> : <ShieldCheck size={27} />}</div><div><span className="eyebrow">AI ANALYSIS RESULT</span><h2>{result.prediction.toUpperCase()}</h2></div><span className="pill">{phishing ? 'High risk' : 'Low risk'}</span></div>
      <p>{phishing ? 'Potential Phishing Website Detected' : 'The model classified this website as benign.'}</p>
      <div className="row probability-label"><span>Model phishing score</span><strong>{formatProbability(result.probability)}<small>%</small></strong></div>
      <div className="probability-track" role="meter" aria-label="Model phishing score" aria-valuenow={result.probability * 100} aria-valuemin={0} aria-valuemax={100}><div style={{ width: `${result.probability * 100}%` }} /></div>
      <div className="row metadata"><span>{MODE_NAMES[result.mode]}</span><time>{new Date(timestamp).toLocaleString()}</time></div>
    </section>
    <BrandAnalysisView analysis={result.brandAnalysis} pending={brandPending} onIdentify={onIdentify} />
    <details className="card analysis" open><summary><Layers3 size={16} /> Analysis details</summary><div className="mode-list">{Object.entries(MODE_NAMES).map(([key, label]) => {
      const mode = result.modes[key as keyof typeof MODE_NAMES]
      return <div className="mode-row" key={key}><span>{label}</span>{mode?.status === 'ok' ? <span className={mode.prediction === 'phishing' ? 'text-danger' : 'text-safe'}>{mode.prediction?.toUpperCase()} <b>{mode.probability !== undefined ? `${formatProbability(mode.probability)}%` : 'Unavailable'}</b></span> : <small>{mode ? mode.status.replaceAll('_', ' ') : 'Not returned'}</small>}</div>
    })}</div><p className="model-name">{result.model}</p>{result.crawl.status !== 'ok' && <p className="notice">Crawl {result.crawl.status}. {result.crawl.error} Only available evidence was used.</p>}{!result.crawl.html && <p className="muted">HTML unavailable.</p>}{preview ? <img className="preview" src={preview} alt="Website screenshot captured by the backend" onError={() => setPreview(undefined)} /> : <div className="preview-empty"><ImageOff size={16} /> Screenshot preview not provided or expired</div>}</details>
    {result.threshold !== undefined && <p className="muted">Decision threshold: {formatProbability(result.threshold)}%</p>}
    {result.htmlStatus && <p className="muted">HTML capture: {result.htmlStatus}</p>}
    {result.screenshotStatus && <p className="muted">Screenshot capture: {result.screenshotStatus}</p>}
    <p className="disclaimer">{result.warning ?? 'AI predictions may be wrong. BENIGN does not guarantee a website is safe.'}</p>
  </>
}
