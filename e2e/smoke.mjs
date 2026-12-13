import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve, isAbsolute } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const repo = resolve(fileURLToPath(new URL('../', import.meta.url)))
const modulePath = process.env.PLAYWRIGHT_MODULE || '/home/zoz/.dsh/profiles/web/node_modules/playwright-core/index.mjs'
const chromiumPath = process.env.CHROMIUM_PATH || '/home/zoz/.dsh/bot/workspace/.pw-browsers/chromium-1248/chrome-linux64/chrome'
const output = resolve(process.env.QA_OUTPUT_DIR || `/tmp/regime-qa/${new Date().toISOString().replace(/[:.]/g, '-')}`)
assert(!output.startsWith(repo + '/'), 'QA_OUTPUT_DIR must be outside the repository')
const baseURL = (process.env.BASE_URL || 'http://127.0.0.1:4175').replace(/\/$/, '')
const selected = process.env.QA_ONLY ? new RegExp(process.env.QA_ONLY) : null
const report = { startedAt: new Date().toISOString(), baseURL, deterministicTime: '2026-12-05T10:00:00Z', output, tests: [], diagnostics: [], screenshots: [], layouts: [] }
let preview, browser, activeTest = ''
const contexts = new Set()
let interrupt
const interrupted = new Promise((_, reject) => { interrupt = reject })
const runTimeout = setTimeout(() => interrupt(new Error('Smoke exceeded finite 240 second deadline')), 240_000)
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => interrupt(new Error(`Interrupted by ${signal}`)))

async function startPreview() {
  for (const file of ['index.html', 'sw.js', 'manifest.webmanifest']) await access(resolve(repo, 'dist', file))
  const index = await readFile(resolve(repo, 'dist/index.html'), 'utf8')
  assert(!index.includes('/@vite/client'), 'Production build required, not Vite dev')
  preview = fork(fileURLToPath(new URL('./preview.mjs', import.meta.url)), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  let logs = ''
  preview.stdout.on('data', (s) => { logs += s }); preview.stderr.on('data', (s) => { logs += s })
  await new Promise((accept, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Preview did not become ready: ${logs}`)), 10_000)
    preview.once('message', (message) => { clearTimeout(timeout); message.ready ? accept() : reject(new Error(JSON.stringify(message))) })
    preview.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`Preview exited ${code}: ${logs}`)) })
    preview.once('error', (error) => { clearTimeout(timeout); reject(error) })
  })
}

async function createSession({ width = 360, theme = 'light' } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, locale: 'ru-RU', timezoneId: 'UTC', colorScheme: theme, acceptDownloads: true, reducedMotion: 'reduce' })
  contexts.add(context)
  const session = { context, offline: false, name: activeTest, page: null }
  context.on('page', (page) => {
    page.setDefaultTimeout(5_000)
    page.setDefaultNavigationTimeout(15_000)
    page.on('console', (message) => { if (message.type() === 'error' || message.type() === 'warning') report.diagnostics.push({ test: session.name, kind: `console.${message.type()}`, text: message.text(), location: message.location(), expected: false }) })
    page.on('pageerror', (error) => report.diagnostics.push({ test: session.name, kind: 'pageerror', text: error.message, expected: false }))
    page.on('requestfailed', (request) => report.diagnostics.push({ test: session.name, kind: 'requestfailed', url: request.url(), text: request.failure()?.errorText, expected: session.offline && /ERR_INTERNET_DISCONNECTED|NS_ERROR_OFFLINE/.test(request.failure()?.errorText || '') }))
    page.on('response', (response) => { if (response.status() >= 400) report.diagnostics.push({ test: session.name, kind: 'http', url: response.url(), status: response.status(), expected: false }) })
  })
  session.page = await context.newPage()
  await session.page.clock.install({ time: new Date(report.deterministicTime) })
  await session.page.goto(baseURL, { waitUntil: 'networkidle' })
  return session
}

async function closeSession(session) { if (session) { await session.context.close(); contexts.delete(session.context) } }
async function test(name, fn) {
  if (selected && !selected.test(name)) return
  const started = performance.now()
  activeTest = name
  try { const evidence = await fn(); report.tests.push({ name, status: 'passed', durationMs: Math.round(performance.now() - started), evidence: evidence ?? null }); console.log(`PASS ${name}`) }
  catch (error) { report.tests.push({ name, status: 'failed', durationMs: Math.round(performance.now() - started), error: error.message, stack: error.stack }); console.error(`FAIL ${name}: ${error.message}`) }
}
async function screenshot(page, name) { const path = resolve(output, `${name}.png`); await page.screenshot({ path, fullPage: true, animations: 'disabled' }); report.screenshots.push(path); return path }
async function visible(locator) { await locator.waitFor({ state: 'visible' }); assert(await locator.isVisible()) }
async function textContains(locator, expected) { await visible(locator.filter({ hasText: expected })); return locator.innerText() }
async function poll(fn, predicate, description, timeout = 5000) {
  const until = performance.now() + timeout
  let value
  do { value = await fn(); if (predicate(value)) return value; await new Promise((accept) => setTimeout(accept, 40)) } while (performance.now() < until)
  assert.fail(`${description}: ${JSON.stringify(value)}`)
}
async function auditLayout(page, screen, width, theme) {
  const result = await page.evaluate(() => {
    const shown = (el) => { const b = el.getBoundingClientRect(); const s = getComputedStyle(el); return b.width > 0 && b.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.clip !== 'rect(0px, 0px, 0px, 0px)' && s.clipPath !== 'inset(50%)' }
    const controls = [...document.querySelectorAll('button,a,input:not([type="hidden"]),select,textarea,[role="tab"]')].filter(shown)
    const clipped = controls.flatMap((el) => { const b = el.getBoundingClientRect(); return b.left < -1 || b.right > innerWidth + 1 ? [{ text: el.getAttribute('aria-label') || el.textContent?.trim() || el.getAttribute('name'), left: b.left, right: b.right }] : [] })
    const smallTargets = controls.filter((el) => !['checkbox', 'radio', 'file'].includes(el.getAttribute('type'))).flatMap((el) => { const b = el.getBoundingClientRect(); return b.height < 48 || b.width < 48 ? [{ text: el.getAttribute('aria-label') || el.textContent?.trim() || el.getAttribute('name'), width: b.width, height: b.height }] : [] })
    const overflowingContainers = [...document.querySelectorAll('main,nav,section,ol,ul,[class]')].filter(shown).filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1).map((el) => ({ tag: el.tagName, text: el.textContent?.trim().slice(0, 90), width: el.clientWidth, scrollWidth: el.scrollWidth }))
    const overflowingControlText = controls.flatMap((el) => { const bounds = el.getBoundingClientRect(); const range = document.createRange(); range.selectNodeContents(el); const text = range.getBoundingClientRect(); return text.width && (text.left < bounds.left - 1 || text.right > bounds.right + 1) ? [{ text: el.getAttribute('aria-label') || el.textContent?.trim(), targetWidth: bounds.width, textWidth: text.width }] : [] })
    return { viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth, clipped, smallTargets, overflowingContainers, overflowingControlText, theme: document.documentElement.dataset.theme || document.documentElement.className, background: getComputedStyle(document.body).backgroundColor }
  })
  report.layouts.push({ screen, width, theme, ...result })
  assert(result.document <= result.viewport + 1 && result.body <= result.viewport + 1, `${screen}/${width}/${theme}: horizontal overflow ${JSON.stringify(result)}`)
  assert.equal(result.clipped.length, 0, `${screen}/${width}/${theme}: horizontally clipped targets ${JSON.stringify(result.clipped)}`)
  assert.equal(result.smallTargets.length, 0, `${screen}/${width}/${theme}: targets below 48px ${JSON.stringify(result.smallTargets)}`)
  assert.equal(result.overflowingContainers.length, 0, `${screen}/${width}/${theme}: internal horizontal overflow ${JSON.stringify(result.overflowingContainers)}`)
  assert.equal(result.overflowingControlText.length, 0, `${screen}/${width}/${theme}: text escapes target ${JSON.stringify(result.overflowingControlText)}`)
  return result
}

try {
  await mkdir(output, { recursive: true })
  if (!process.env.BASE_URL) await startPreview()
  const { chromium } = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath)
  browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
  report.browser = browser.version()
  const { runScenarios } = await import('./scenarios.mjs')
  await Promise.race([runScenarios({ assert, test, createSession, closeSession, visible, textContains, screenshot, auditLayout, poll, report, baseURL, output }), interrupted])
  await test('runtime: no unexpected console/page/network errors', async () => {
    const errors = report.diagnostics.filter((d) => !d.expected && d.kind !== 'console.warning')
    assert.equal(errors.length, 0, JSON.stringify(errors, null, 2))
    return { warnings: report.diagnostics.filter((d) => d.kind === 'console.warning'), errors }
  })
} catch (error) { report.tests.push({ name: 'runner setup', status: 'failed', error: error.message, stack: error.stack }); console.error(error.stack) }
finally {
  clearTimeout(runTimeout)
  for (const context of contexts) await context.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (preview && preview.exitCode === null) { preview.kill('SIGTERM'); await new Promise((done) => { const timer = setTimeout(() => { preview.kill('SIGKILL'); done() }, 2000); preview.once('exit', () => { clearTimeout(timer); done() }) }) }
  report.finishedAt = new Date().toISOString()
  report.counts = { passed: report.tests.filter((t) => t.status === 'passed').length, failed: report.tests.filter((t) => t.status === 'failed').length, skipped: 0 }
  await mkdir(output, { recursive: true })
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  await writeFile(resolve(output, 'report.txt'), [`${report.counts.passed} passed; ${report.counts.failed} failed; 0 skipped`, `Browser ${report.browser || 'not started'}`, ...report.tests.map((t) => `${t.status.toUpperCase()} ${t.name}${t.error ? `\n${t.error}` : ''}`), `JSON evidence: ${output}/report.json`].join('\n') + '\n')
  console.log(`RESULT ${report.counts.passed} passed, ${report.counts.failed} failed, 0 skipped; ${output}/report.json`)
  process.exitCode = report.counts.failed ? 1 : 0
}
