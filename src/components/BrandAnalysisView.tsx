import * as React from 'react'
import { Building2, ExternalLink, LoaderCircle } from 'lucide-react'
import { BRAND_STATUS_LABELS, type BrandAnalysis, type BrandLogo } from '../utils/brand'

const descriptions = {
  OFFICIAL_DOMAIN: 'The scanned domain matches the official domains reported for this brand.',
  SUSPECTED_IMPERSONATION: 'Brand evidence suggests possible impersonation. Review the official domains and sources below.',
  BRAND_IDENTIFIED: 'A brand was identified. This alone does not confirm that the scanned website is official.',
  UNKNOWN: 'No brand could be identified from the available evidence.',
  UNAVAILABLE: 'Brand lookup could not complete. The model prediction remains available.',
}
function BrandLogoView({ logo, name }: { logo?: BrandLogo; name?: string }) {
  const [failed, setFailed] = React.useState<string>()
  const source = logo?.dataUri ?? logo?.url
  return <div className="brand-logo">{source && source !== failed
    ? <img src={source} alt={name ? name + ' logo reported by the lookup service' : 'Reported brand logo'} referrerPolicy="no-referrer" onError={() => setFailed(source)} />
    : <Building2 size={26} aria-label="Brand logo unavailable" />}</div>
}
export function BrandAnalysisView({ analysis, pending = false, onIdentify }: { analysis?: BrandAnalysis; pending?: boolean; onIdentify?: () => void }) {
  const status = analysis?.status
  return <section className={`card brand-analysis brand-tone-${status === 'OFFICIAL_DOMAIN' ? 'official' : status === 'SUSPECTED_IMPERSONATION' ? 'suspected' : 'neutral'}`} aria-label="Brand identification" aria-busy={!analysis && pending}>
    <div className="brand-heading"><BrandLogoView key={analysis?.registeredDomain ?? analysis?.brandName ?? 'empty'} logo={analysis?.logos[0]} name={analysis?.brandName} /><div><span className="eyebrow">BRAND IDENTIFICATION</span><h3>{analysis?.brandName ?? (pending ? 'Checking brand evidence' : 'Brand lookup')}</h3>{analysis?.organization && <p className="brand-organization">{analysis.organization}</p>}</div></div>
    {!analysis ? <p className="brand-empty">{pending ? <><LoaderCircle size={15} className="spin" /> Waiting for brand lookup. The model result is already shown above.</> : onIdentify ? 'The brand is identified only when you ask for it; it can take up to a few minutes.' : 'No brand information was returned for this scan.'}</p> : <>
      <div className="brand-badges"><span className="brand-status">{BRAND_STATUS_LABELS[analysis.status]}</span>{analysis.confidence && <span className="brand-confidence">Lookup confidence: {analysis.confidence}</span>}</div>
      <p>{descriptions[analysis.status]}</p>
      {analysis.description && <p>{analysis.description}</p>}
      <dl className="brand-facts">{analysis.registeredDomain && <div><dt>Scanned registered domain</dt><dd>{analysis.registeredDomain}</dd></div>}{analysis.domainInOfficialList !== undefined && <div><dt>Matches official domain list</dt><dd>{analysis.domainInOfficialList ? 'Yes' : 'No'}</dd></div>}{analysis.isOfficialSite !== undefined && <div><dt>Lookup service considers site official</dt><dd>{analysis.isOfficialSite ? 'Yes' : 'No'}</dd></div>}</dl>
      {analysis.aliases.length > 0 && <div className="brand-group"><h4>Also known as</h4><div className="brand-chips">{analysis.aliases.map(alias => <span key={alias}>{alias}</span>)}</div></div>}
      {analysis.officialDomains.length > 0 && <div className="brand-group"><h4>Reported official domains</h4><div className="brand-chips">{analysis.officialDomains.map((domain, index) => <span key={domain + index}>{domain}</span>)}</div></div>}
      {analysis.reasoning && <div className="brand-group"><h4>Lookup reasoning</h4><p className="brand-reasoning">{analysis.reasoning}</p></div>}
      {analysis.sources.length > 0 && <details className="brand-evidence"><summary>Verification sources ({analysis.sources.length})</summary><div className="brand-sources">{analysis.sources.map((url, index) => <a key={url + index} href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"><span>{url}</span><ExternalLink size={13} /></a>)}</div></details>}
    </>}
    {onIdentify && !pending && <button className="button secondary" onClick={onIdentify}><Building2 size={16} /> {analysis ? 'Identify brand again' : 'Identify brand'}</button>}
    <p className="muted">External brand evidence is separate from the U-PIG prediction.</p>
  </section>
}
