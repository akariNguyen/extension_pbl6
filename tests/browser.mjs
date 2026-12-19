// Live extension integration test. Uses a disposable Chrome profile and the running backend.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const base = process.env.PHISHGUARD_API_BASE || 'http://172.20.10.5:8010'
const executable = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
assert.ok(existsSync(executable), 'Set CHROME_PATH to a Chrome executable.')
const profile = mkdtempSync(join(tmpdir(), 'phishguard-live-'))
const browser = spawn(executable, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--user-data-dir=${profile}`,
  ...(process.env.PHISHGUARD_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), 'about:blank',
], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
let nextId = 0, buffer = ''
const pending = new Map(), exceptions = [], checks = []
browser.stdio[4].on('data', (chunk) => {
  buffer += chunk
  let end
  while ((end = buffer.indexOf('\0')) >= 0) {
    const raw = buffer.slice(0, end); buffer = buffer.slice(end + 1)
    if (!raw) continue
    const message = JSON.parse(raw), callback = pending.get(message.id)
    if (callback) {
      pending.delete(message.id)
      if (message.error) callback.reject(new Error(JSON.stringify(message.error)))
      else callback.resolve(message.result)
    } else if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text)
  }
})
browser.on('error', (error) => { for (const callback of pending.values()) callback.reject(error) })
function call(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++nextId, timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)) }, 15000)
    pending.set(id, { resolve: (result) => { clearTimeout(timer); resolve(result) }, reject: (error) => { clearTimeout(timer); reject(error) } })
    browser.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0')
  })
}
async function evaluate(sessionId, expression) {
  const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId)
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
  return result.result.value
}
async function attach(targetId) {
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true })
  await call('Runtime.enable', {}, sessionId)
  return sessionId
}
async function waitFor(description, work, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await work()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Timed out: ${description}`)
}
function passed(name, details) { checks.push({ name, details }); console.log(`PASS ${name}${details ? ': ' + details : ''}`) }
let control, extension
const storage = (area = 'session') => evaluate(control, `chrome.storage.${area}.get(null)`)
const message = (data) => evaluate(control, `chrome.runtime.sendMessage(${JSON.stringify(data)})`)
async function openPopup(targetId) {
  await call('Target.activateTarget', { targetId })
  const pageInfo = await call('Target.getTargetInfo', { targetId })
  const allTargets = await call('Target.getTargets', { filter: [{}] })
  const tabTarget = allTargets.targetInfos.find((target) => target.type === 'tab' && target.url === pageInfo.targetInfo.url)
  if (!tabTarget) throw new Error(`No tab target: ${JSON.stringify(allTargets.targetInfos)}`)
  await call('Extensions.triggerAction', { id: extension.id, targetId: tabTarget.targetId })
  // Native popup rendering is unreliable in headless Chrome. Trigger the real action
  // for activeTab, then exercise the identical popup document in a normal tab.
  const { targetInfos } = await call('Target.getTargets')
  for (const target of targetInfos.filter((item) => item.url === `chrome-extension://${extension.id}/popup.html`)) {
    await call('Target.closeTarget', { targetId: target.targetId }).catch(() => {})
  }
  const target = await call('Target.createTarget', { url: `chrome-extension://${extension.id}/popup.html#scan` })
  const session = await attach(target.targetId)
  try {
    await waitFor('popup rendered', () => evaluate(session, "Boolean(document.querySelector('.website .button'))"))
  } catch (error) {
    console.error('Popup debug', await evaluate(session, 'JSON.stringify({url:location.href,body:document.body?.innerText,html:document.documentElement?.outerHTML})'))
    console.error('Exceptions', JSON.stringify(exceptions))
    throw error
  }
  await call('Target.activateTarget', { targetId })
  return { targetId: target.targetId, session }
}
async function waitResult(jobId) {
  return waitFor('backend scan completes', async () => {
    const data = await storage('local')
    return data.history?.find((entry) => entry.id === jobId)
  }, 375000)
}
try {
  console.log('Browser', (await call('Browser.getVersion')).product)
  extension = await call('Extensions.loadUnpacked', { path: resolve('dist') })
  const controlTarget = await call('Target.createTarget', { url: `chrome-extension://${extension.id}/popup.html#settings` })
  control = await attach(controlTarget.targetId)
  await waitFor('settings rendered', () => evaluate(control, "Boolean(document.querySelector('.settings'))"))
  passed('Manifest loads and Settings renders')
  if (process.argv.includes('--worker-smoke')) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ready = await evaluate(control, `new Promise((resolve, reject) => {
        const worker = new Worker(chrome.runtime.getURL('assets/scan.worker.js'), { type: 'module' });
        const timer = setTimeout(() => { worker.terminate(); reject(new Error('Worker startup timeout')); }, 5000);
        worker.onmessage = (event) => { clearTimeout(timer); worker.terminate(); resolve(event.data.type); };
        worker.onerror = (event) => { clearTimeout(timer); worker.terminate(); reject(new Error(event.message || 'Worker load failed')); };
        worker.postMessage({ type: 'PING' });
      })`)
      assert.equal(ready, 'ready')
    }
    assert.deepEqual(exceptions, [])
    passed('Built module worker starts and acknowledges messages in Chrome three times')
  } else {
  const health = await message({ type: 'HEALTH' })
  assert.equal(health.ok, true, health.error); assert.equal(health.data.modelLoaded, true)
  const model = await message({ type: 'MODEL_INFO' })
  assert.equal(model.ok, true, model.error); passed('Extension connects to live model', model.data)
  const apiKey = process.env.PHISHGUARD_API_KEY || (existsSync('dist/local-config.json') ? JSON.parse(readFileSync('dist/local-config.json', 'utf8')).apiKey : '')
  const settings = { apiKey, apiBase: base, dashboardUrl: 'http://localhost:5173', notifications: false, historyLimit: 10 }
  assert.equal((await message({ type: 'SAVE_SETTINGS', settings })).ok, true)
  assert.equal((await message({ type: 'SAVE_SETTINGS', settings: { ...settings, historyLimit: 0 } })).ok, false)
  assert.equal((await message({ type: 'SAVE_SETTINGS', settings: { ...settings, apiBase: 'http://remote.example' } })).ok, false)
  assert.equal(await evaluate(control, "chrome.permissions.contains({permissions:['notifications']})"), false)
  passed('Settings save, invalid values rejected')
  await evaluate(control, "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Test connection')).click()")
  await waitFor('Settings connection confirmation', () => evaluate(control, "document.body.innerText.includes('Backend online · Model ready.')"))
  passed('Test connection button shows model ready')

  const website = await call('Target.createTarget', { url: 'https://example.com/' })
  const websiteSession = await attach(website.targetId)
  await waitFor('website URL ready', () => evaluate(websiteSession, "location.href.startsWith('https://example.com/')"))
  let popup = await openPopup(website.targetId)
  await waitFor('activeTab URL visible', () => evaluate(popup.session, "document.querySelector('.website h2')?.textContent === 'example.com'"))
  const [activeTab] = await evaluate(control, 'chrome.tabs.query({active:true,currentWindow:true})')
  passed('Toolbar grants activeTab and displays current website')
  await evaluate(popup.session, "document.querySelector('.website .button').click()")
  const job = await waitFor('scan starts', async () => (await storage()).activeJob)
  assert.equal(job.tabId, activeTab.id)
  assert.equal(await evaluate(control, `chrome.action.getBadgeText({tabId:${activeTab.id}})`), '...')
  assert.equal((await message({ type: 'START_SCAN', tabId: activeTab.id, url: job.url })).ok, true)
  assert.equal((await storage()).activeJob.id, job.id)
  passed('Scan button starts worker, scanning badge, duplicate scan deduplicated')
  await call('Target.closeTarget', { targetId: popup.targetId }).catch(() => {})
  const first = await waitResult(job.id)
  assert.equal(first.status, 'complete', JSON.stringify(first)); assert.ok(first.probability >= 0 && first.probability <= 1)
  passed('Live AI scan completes after popup closes', `${first.prediction} · ${(first.probability * 100).toFixed(4)}% · ${first.mode}`)
  popup = await openPopup(website.targetId)
  await waitFor('result renders', () => evaluate(popup.session, "Boolean(document.querySelector('.verdict'))"))
  const expectedBadge = first.prediction === 'phishing' ? 'WARN' : 'OK'
  assert.equal(await evaluate(control, `chrome.action.getBadgeText({tabId:${activeTab.id}})`), expectedBadge)
  const selected = (await storage())[`tab:${activeTab.id}`]
  assert.equal(selected.result.probability, first.probability)
  assert.ok(await evaluate(popup.session, 'document.body.innerText.includes(' + JSON.stringify(first.prediction.toUpperCase()) + ')'))
  if (selected.result.screenshotPath) await waitFor('screenshot displays', () => evaluate(popup.session, "Boolean(document.querySelector('img.preview')?.naturalWidth > 0)"))
  passed('Actual verdict, probability, mode, screenshot and badge render')
  if (selected.result.brandAnalysis) {
    await waitFor('brand identity card renders', () => evaluate(popup.session, "Boolean(document.querySelector('[aria-label=\"Brand identification\"]'))"))
    const brand = selected.result.brandAnalysis
    const rendered = await evaluate(popup.session, "document.querySelector('.brand-analysis').innerText")
    if (brand.brandName) assert.ok(rendered.includes(brand.brandName))
    if (brand.registeredDomain) assert.ok(rendered.includes(brand.registeredDomain))
    for (const alias of brand.aliases) assert.ok(rendered.includes(alias))
    passed('Live brand name, registered domain and aliases render', brand.status)
  }
  const shot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, popup.session)
  writeFileSync(join(profile, 'result.png'), Buffer.from(shot.data, 'base64'))

  if (process.argv.includes('--frontend-smoke')) {
    const feTarget = await call('Target.createTarget', { url: settings.dashboardUrl + '/scanner' })
    const feSession = await attach(feTarget.targetId)
    await waitFor('frontend scanner ready', () => evaluate(feSession, "Boolean(document.getElementById('scan-url'))"))
    await evaluate(feSession, `(() => {
      const input = document.getElementById('scan-url');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'https://example.com/');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await evaluate(feSession, "document.querySelector('.scan-input-wrap button').click()")
    const rendered = await waitFor('frontend brand evidence returned', async () => {
      const text = await evaluate(feSession, "document.querySelector('.brand-analysis')?.innerText")
      return text?.includes('Verification sources') ? text : undefined
    }, 360000)
    assert.ok(rendered.includes(selected.result.brandAnalysis.brandName))
    assert.ok(rendered.includes(selected.result.brandAnalysis.registeredDomain))
    for (const alias of selected.result.brandAnalysis.aliases) assert.ok(rendered.includes(alias))
    assert.equal(await evaluate(feSession, "Boolean(document.querySelector('input[type=password]'))"), false)
    passed('Frontend scans without a key input and displays live brand identity, aliases and sources')
    await call('Target.closeTarget', { targetId: feTarget.targetId })
  }
  if (!process.argv.includes('--scan-smoke')) {
  // Start again, then navigate away while the real backend is working.
  await evaluate(popup.session, "document.querySelector('.website .button').click()")
  const secondJob = await waitFor('second scan starts', async () => { const job = (await storage()).activeJob; return job?.id !== first.id && job })
  await call('Page.navigate', { url: 'https://example.com/?phishguard_navigation_test=1' }, websiteSession)
  await waitFor('navigation clears badge', async () => (await evaluate(control, `chrome.action.getBadgeText({tabId:${activeTab.id}})`)) === '')
  const second = await waitResult(secondJob.id)
  assert.equal(second.status, 'complete', JSON.stringify(second))
  assert.equal((await storage())[`tab:${activeTab.id}`], undefined)
  assert.equal(await evaluate(control, `chrome.action.getBadgeText({tabId:${activeTab.id}})`), '')
  passed('Navigation during live scan clears stale tab state and badge')
  const secondWebsite = await call('Target.createTarget', { url: 'https://example.org/' })
  const [otherTab] = await evaluate(control, 'chrome.tabs.query({active:true,currentWindow:true})')
  assert.equal(await evaluate(control, `chrome.action.getBadgeText({tabId:${otherTab.id}})`), '')
  passed('New tab does not inherit previous badge')

  await call('Target.activateTarget', { targetId: controlTarget.targetId })
  await evaluate(control, "location.hash='history'")
  await waitFor('history renders', () => evaluate(control, "document.querySelectorAll('.history-entry').length === 2"))
  await evaluate(control, "(()=>{const e=document.querySelector('.search input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'does-not-match');e.dispatchEvent(new Event('input',{bubbles:true}));})()")
  await waitFor('history search filters records', () => evaluate(control, "document.querySelectorAll('.history-entry').length === 0"))
  await evaluate(control, "(()=>{const e=document.querySelector('.search input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'');e.dispatchEvent(new Event('input',{bubbles:true}));})()")
  await waitFor('history search clears', () => evaluate(control, "document.querySelectorAll('.history-entry').length === 2"))
  await evaluate(control, "(()=>{const e=document.querySelector('select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,'error');e.dispatchEvent(new Event('change',{bubbles:true}));})()")
  await waitFor('history prediction filter', () => evaluate(control, "document.querySelectorAll('.history-entry').length === 0"))
  await evaluate(control, "(()=>{const e=document.querySelector('select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,'all');e.dispatchEvent(new Event('change',{bubbles:true}));})()")
  await waitFor('history filter resets', () => evaluate(control, "document.querySelectorAll('.history-entry').length === 2"))
  await evaluate(control, "document.querySelector('.history-entry .icon-button').click()")
  await waitFor('delete history row', () => evaluate(control, "document.querySelectorAll('.history-entry').length === 1"))
  await message({ type: 'DELETE_HISTORY' })
  await waitFor('empty history state', () => evaluate(control, "document.body.innerText.includes('Your history starts here')"))
  passed('History search, prediction filter, row delete, clear and empty state')

  await evaluate(control, "location.hash='scan'")
  await waitFor('unsupported extension URL handled', () => evaluate(control, "document.querySelector('.website .button')?.disabled && document.body.innerText.includes('Unsupported page')"))
  passed('Unsupported browser/extension page disables scanning')
  const beforeDashboard = (await call('Target.getTargets')).targetInfos.map((target) => target.targetId)
  await evaluate(control, "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Dashboard')).click()")
  const dashboard = await waitFor('Dashboard button opens configured URL', async () => {
    const { targetInfos } = await call('Target.getTargets')
    return targetInfos.find((target) => !beforeDashboard.includes(target.targetId) && target.url.startsWith(settings.dashboardUrl))
  })
  await call('Target.closeTarget', { targetId: dashboard.targetId })
  await call('Target.activateTarget', { targetId: controlTarget.targetId })
  passed('Dashboard button opens configured address')
  const offlineSettings = { ...settings, apiBase: 'http://127.0.0.1:1' }
  assert.equal((await message({ type: 'SAVE_SETTINGS', settings: offlineSettings })).ok, true)
  const offline = await message({ type: 'HEALTH' }); assert.equal(offline.ok, false)
  await waitFor('offline indicator renders', () => evaluate(control, "document.body.innerText.includes('Backend offline')"))
  await message({ type: 'SAVE_SETTINGS', settings })
  await waitFor('backend reconnects', () => evaluate(control, "document.body.innerText.includes('Model ready')"))
  passed('Offline error and reconnect without stopping the user backend')
  assert.deepEqual(exceptions, [], 'Unexpected browser JavaScript exceptions')
  passed('No unhandled JavaScript exceptions')
  console.log(JSON.stringify({ checks: checks.length, model: model.data, realResult: first, profile, screenshot: join(profile, 'result.png') }, null, 2))
  await call('Target.closeTarget', { targetId: secondWebsite.targetId }).catch(() => {})
  } else {
    assert.deepEqual(exceptions, [])
    console.log(JSON.stringify({ checks: checks.length, model: model.data, prediction: first.prediction, probability: first.probability, mode: first.mode }))
  }
  }
} catch (error) {
  console.error('FAIL', error.stack)
  console.error('Disposable profile:', profile)
  process.exitCode = 1
} finally {
  await call('Browser.close').catch(() => {})
  browser.kill()
}
