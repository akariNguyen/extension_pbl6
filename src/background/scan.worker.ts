import { scanUrl } from '../services/api'
import { SCAN_TIMEOUT_MS, type Job } from '../types/api'
self.onmessage = async (event: MessageEvent<Job | { type: 'PING' }>) => {
  if ('type' in event.data && event.data.type === 'PING') {
    self.postMessage({ type: 'ready' })
    return
  }
  const job = event.data as Job
  try { self.postMessage({ jobId: job.id, result: await scanUrl(job.apiBase, job.url, SCAN_TIMEOUT_MS,
    (stage, result) => self.postMessage({ type: 'progress', jobId: job.id, stage, result }), job.apiKey, job.brand === true) }) }
  catch (error) { self.postMessage({ jobId: job.id, error: error instanceof Error ? error.message : 'Scan failed.' }) }
}
