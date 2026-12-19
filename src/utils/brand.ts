export const BRAND_STATUS_LABELS = {
  OFFICIAL_DOMAIN: 'Official domain match',
  SUSPECTED_IMPERSONATION: 'Suspected brand impersonation',
  BRAND_IDENTIFIED: 'Brand identified',
  UNKNOWN: 'Brand unknown',
  UNAVAILABLE: 'Brand lookup unavailable',
} as const
export interface BrandLogo { url?: string; dataUri?: string; verified: boolean }
export interface BrandAnalysis {
  status: keyof typeof BRAND_STATUS_LABELS
  brandName?: string
  registeredDomain?: string
  aliases: string[]
  logos: BrandLogo[]
  organization?: string
  description?: string
  confidence?: string
  reasoning?: string
  officialDomains: string[]
  domainInOfficialList?: boolean
  isOfficialSite?: boolean
  sources: string[]
}
function text(value: unknown, limit = 2000): string | undefined {
  return typeof value === 'string' ? value.trim().slice(0, limit) || undefined : undefined
}
function sourceLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return undefined
    url.search = ''; url.hash = ''
    return url.href
  } catch { return undefined }
}
function logo(value: unknown): BrandLogo[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const data = value as Record<string, unknown>
  const uri = typeof data.data_uri === 'string' ? data.data_uri : ''
  let dataUri: string | undefined
  if (uri.length <= 128 * 1024 * 4 / 3 + 100 && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(uri)) {
    try { if (atob(uri.slice(uri.indexOf(',') + 1)).length <= 128 * 1024) dataUri = uri } catch { /* Invalid raster data. */ }
  }
  const url = sourceLink(data.url)
  return url || dataUri ? [{ url, dataUri, verified: data.verified === true }] : []
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
/**
 * `brand_analysis` that U-PIG fills from its local Brand_Discovery (provider "brand_discovery"), which replaced ChatGPT.
 * A candidate whose BKB domains include the scanned host reads as the official domain; the only candidate with
 * other BKB domains reads as suspected impersonation. Brand_Discovery itself never verifies who owns the website.
 */
function fromBrandDiscovery(data: Record<string, unknown>): BrandAnalysis {
  const candidates = (Array.isArray(data.candidates) ? data.candidates as unknown[] : []).flatMap((item) => { const row = record(item); return row ? [row] : [] })
  const match = data.status === 'POSSIBLE_EXISTING' ? candidates.find((item) => item.domain_in_bkb === true) ?? candidates[0] : undefined
  const inBkb = typeof match?.domain_in_bkb === 'boolean' ? match.domain_in_bkb : undefined
  const brandName = match ? text(data.brand_name, 200) ?? text(match.name, 200) : data.status === 'NEEDS_VERIFICATION' ? text(data.site_name, 200) : undefined
  const others = candidates.filter((item) => item !== match).flatMap((item) => text(item.name, 200) ?? [])
  // What the BIR server on the LAN (Brand_Discovery) answered for this scan; without it only local BKB matches are shown.
  const verdict = record(data.bkb), reason = text(verdict?.classification_reason, 60) ?? ''
  const remote = reason === 'REMOTE_BIR'
    ? verdict?.status === 'POSSIBLE_EXISTING' ? `BIR server: the brand is in the BKB${text(verdict.brand_name, 200) ? ` (${text(verdict.brand_name, 200)})` : ''}.`
      : verdict?.status === 'NOT_FOUND' ? 'BIR server: no matching brand in the BKB.' : 'BIR server: not enough evidence for a conclusion.'
    : reason === 'REMOTE_BUSY' ? 'BIR server was busy and gave no answer; only local BKB matches are shown.'
      : reason.startsWith('REMOTE_') ? 'BIR server gave no usable answer; only local BKB matches are shown.' : undefined
  const notes = [match && others.length ? `Other possible brands in the BKB: ${others.join(', ')}.` : undefined, remote].filter(Boolean).join(' ')
  return {
    status: data.status === 'UNAVAILABLE' ? 'UNAVAILABLE' : !brandName ? 'UNKNOWN'
      : inBkb ? 'OFFICIAL_DOMAIN' : inBkb === false && candidates.length === 1 ? 'SUSPECTED_IMPERSONATION' : 'BRAND_IDENTIFIED',
    brandName, registeredDomain: text(data.registered_domain, 253), aliases: [],
    logos: Array.isArray(data.logos) && (data.logo_brand_id == null || data.logo_brand_id === match?.brand_id) ? data.logos.slice(0, 3).flatMap(logo) : [],
    description: match ? undefined : text(record(data.candidate_profile)?.description_hint),
    reasoning: notes || undefined,
    officialDomains: Array.isArray(match?.domains) ? match.domains.slice(0, 20).flatMap((item: unknown) => text(item, 253) ?? []) : [],
    domainInOfficialList: inBkb, sources: [],
  }
}
export function adaptBrandAnalysis(raw: unknown): BrandAnalysis | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const data = raw as Record<string, unknown>
  if (data.provider === 'brand_discovery') return typeof data.status === 'string' ? fromBrandDiscovery(data) : undefined
  if (typeof data.status !== 'string' || !Object.hasOwn(BRAND_STATUS_LABELS, data.status)) return undefined
  return {
    status: data.status as BrandAnalysis['status'],
    registeredDomain: text(data.registered_domain, 253),
    aliases: Array.isArray(data.aliases) ? [...new Set(data.aliases.slice(0, 20).flatMap(item => text(item, 200) ?? []))] : [],
    logos: Array.isArray(data.logos) ? data.logos.slice(0, 3).flatMap(logo) : [],
    brandName: text(data.brand_name, 200), organization: text(data.organization, 300),
    description: text(data.description), reasoning: text(data.reasoning),
    confidence: ['HIGH', 'MEDIUM', 'LOW'].includes(String(data.confidence)) ? String(data.confidence) : undefined,
    domainInOfficialList: typeof data.domain_in_official_list === 'boolean' ? data.domain_in_official_list : undefined,
    isOfficialSite: typeof data.is_official_site === 'boolean' ? data.is_official_site : undefined,
    officialDomains: Array.isArray(data.official_domains) ? data.official_domains.slice(0, 20).flatMap((item) => text(item, 253) ?? []) : [],
    sources: Array.isArray(data.sources) ? data.sources.slice(0, 20).flatMap((item) => sourceLink(item) ?? []) : [],
  }
}
