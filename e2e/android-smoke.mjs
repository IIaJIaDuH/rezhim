/** Run only on the empty AOSP CI emulator. No family, account or camera access. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

const app = 'ru.zoz.rezhim.debug'
const adb = (...args) => execFileSync('adb', ['-s', 'emulator-5554', ...args], { encoding: 'utf8', timeout: 60_000 }).trim()
const shell = (...args) => adb('shell', ...args)
const launch = () => console.log(shell('am', 'start', '-n', app + '/ru.zoz.rezhim.MainActivity'))

async function eventually(get, name, timeout = 30_000) {
  const until = Date.now() + timeout
  let last
  do {
    try { last = await get(); if (last) return last } catch (error) { last = error.message }
    await sleep(250)
  } while (Date.now() < until)
  throw Error(name + ' did not become ready: ' + last)
}

// Unlike AbortSignal.timeout's unref'ed timer this bounds the request even if
// the CDP socket vanishes while we wait. Listen before sending, ignore events
// and unrelated request ids, and never replay a possibly completed click.
function evaluateCommand(socket, id, expression) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(Error('WebView CDP timed out')), 5000)
    const done = (error, value) => {
      clearTimeout(timer)
      socket.removeEventListener('open', send)
      socket.removeEventListener('message', message)
      socket.removeEventListener('error', closed)
      socket.removeEventListener('close', closed)
      if (error) reject(error)
      else resolve(value)
    }
    const closed = () => done(Error('WebView CDP disconnected'))
    const send = () => {
      try {
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
      } catch (error) { done(error) }
    }
    const message = event => {
      try {
        const json = JSON.parse(event.data)
        if (json.id !== id) return
        if (json.error || json.result.exceptionDetails) return done(Error(JSON.stringify(json.error || json.result.exceptionDetails)))
        done(null, json.result.result.value)
      } catch (error) { done(error) }
    }
    socket.addEventListener('close', closed)
    socket.addEventListener('error', closed)
    socket.addEventListener('message', message)
    if (socket.readyState === WebSocket.OPEN) send()
    else if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener('open', send)
    else closed()
  })
}

async function openWebView(port) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2000)
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: controller.signal })
    const pages = await response.json()
    const page = pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl && p.url.startsWith('https://localhost/'))
    if (!page) throw Error('Local Capacitor page not ready')
    const socket = new URL(page.webSocketDebuggerUrl)
    socket.hostname = '127.0.0.1'
    socket.port = port
    return new WebSocket(socket)
  } finally { clearTimeout(timer) }
}

async function withWebView(run, { coldStart = false } = {}) {
  const pid = await eventually(() => shell('pidof', '-s', app), 'App PID')
  assert.match(pid, /^\d+$/)
  const port = adb('forward', 'tcp:0', 'localabstract:webview_devtools_remote_' + pid)
  assert.match(port, /^\d+$/)
  let ws
  try {
    let id = 0
    const evaluate = async expression => {
      if (!ws || ws.readyState !== WebSocket.OPEN) ws = await openWebView(port)
      try {
        return await evaluateCommand(ws, ++id, expression)
      } catch (error) {
        ws.close()
        ws = undefined
        throw error
      }
    }
    if (!coldStart) await eventually(() => evaluate('document.querySelectorAll("[role=tab]").length === 5 && !!document.querySelector("main h1")'), 'Five tabs / main heading')
    const tab = async name => {
      await evaluate('document.querySelector("#tab-' + name + '").click()')
      await eventually(() => evaluate('!!document.querySelector("#panel-' + name + ' h1") && document.querySelector("#tab-' + name + '").ariaSelected === "true"'), name)
    }
    const button = label => '[...document.querySelectorAll("button")].find(b => b.textContent.trim() === ' + JSON.stringify(label) + ' && !b.disabled)'
    const click = async label => {
      await eventually(() => evaluate('!!' + button(label)), label)
      await evaluate(button(label) + '.click()')
    }
    await run({ evaluate, tab, click, button })
  } finally {
    ws?.close()
    adb('forward', '--remove', 'tcp:' + port)
  }
}

assert.equal(shell('getprop', 'ro.kernel.qemu') || shell('getprop', 'ro.boot.qemu'), '1', 'An isolated emulator is required')
assert.match(adb('install', 'android-artifact/app-debug.apk'), /Success/)
launch()
await withWebView(async ({ evaluate, tab, click, button }) => {
  // Observe the actual cold launch immediately. Reloading would detach this target.
  await eventually(() => evaluate(`
    !!document.querySelector('#launch.launch-animated')
    && document.querySelector('#launch .launch-copy strong')?.textContent === 'Баюн'
    && getComputedStyle(document.querySelector('#launch .diary-eye')).animationName === 'bayun-peek'
    && !document.querySelector('main')
    && [...document.querySelectorAll('#launch .diary-leaf')].filter(
      el => getComputedStyle(el).animationName === 'diary-turn'
    ).length === 3`), 'Diary cover and two turning pages')
  const elapsed = await eventually(() => evaluate(`
    !document.querySelector('#launch') && !!document.querySelector('main h1')
    && document.querySelectorAll('[role=tab]').length === 5 && performance.now()`), 'Diary handoff')
  assert.ok(elapsed >= 3300, 'APK left the intro too early: ' + elapsed + ' ms')
  console.log('PASS Android diary: Bayun blinks, two sheets turn, main after ' + Math.round(elapsed) + ' ms')
  for (const name of ['now', 'plan', 'journal', 'stats', 'settings']) await tab(name)
  console.log('PASS installed APK: embedded WebView and all five tabs')
  const fill = async (id, value) => {
    const input = 'document.getElementById(' + JSON.stringify(id) + ')'
    await evaluate('Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(' + input + ',' + JSON.stringify(value) + ');' + input + '.dispatchEvent(new Event("input",{bubbles:true}))')
    await eventually(() => evaluate(input + '.value === ' + JSON.stringify(value)), id)
  }
  await fill('child-name', 'QA Fixture')
  await fill('child-birth', new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10))
  await click('Сохранить')
  await eventually(() => evaluate('!!' + button('нет изменений').replace(' && !b.disabled', '')), 'Save complete')
  await click('Открыть лупу')
  await eventually(() => evaluate('!!document.querySelector("dialog[open]") && !!' + button('Включить камеру')), 'Camera opt-in')
  await evaluate('document.querySelector("dialog [aria-label=Закрыть]").click()')
  await eventually(() => evaluate('!document.querySelector("dialog[open]")'), 'Camera closed')
  await click('Подготовить сводку')
  await eventually(() => evaluate('!!document.querySelector("dialog[open]") && !!' + button('7 суток')), 'Muse review')
  await evaluate('document.querySelector("dialog [aria-label=Закрыть]").click()')
  await eventually(() => evaluate('!document.querySelector("dialog[open]")'), 'Summary closed')
  console.log('PASS synthetic profile, camera opt-in, Muse preview; no capture or external account')
  await tab('now')
  await click('Заснул')
  await eventually(() => evaluate('!!' + button('Проснулся')), 'Active sleep')
}, { coldStart: true })
shell('am', 'force-stop', app)
launch()
await withWebView(async ({ evaluate, tab, button }) => {
  await eventually(() => evaluate('!!' + button('Проснулся')), 'Stored sleep')
  await tab('settings')
  assert.equal(await evaluate('document.querySelector("#child-name").value'), 'QA Fixture')
  console.log('PASS profile and active sleep persisted across force-stop + relaunch')
})

// Android 15 AOSP DocumentsUI. Restrict taps to its enabled Save control for our
// synthetic filename. Don't grant storage access or pre-populate the destination.
async function saveControl() {
  const file = '/data/local/tmp/rezhim-saf.xml'
  shell('uiautomator', 'dump', file)
  const nodes = adb('exec-out', 'cat', file).match(/<node\b[^>]*>/g) ?? []
  const picker = nodes.filter(node => /package="com[.]android[.]documentsui"/.test(node))
  if (!picker.some(node => node.includes('resource-id="android:id/title"') && /text="rezhim-\d{4}-\d{2}-\d{2}/.test(node))) return false
  const save = picker.find(node => node.includes('resource-id="android:id/button1"') && node.includes('enabled="true"'))
  const rect = save?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)?.slice(1).map(Number)
  if (!rect || rect[0] >= rect[2] || rect[1] >= rect[3]) return false
  return [Math.floor((rect[0] + rect[2]) / 2), Math.floor((rect[1] + rect[3]) / 2)].map(String)
}

await withWebView(async ({ evaluate, tab, click }) => {
  await tab('settings')
  const status = text => eventually(() => evaluate('Array.from(document.querySelectorAll("[role=status]")).some(el => el.textContent.trim() === ' + JSON.stringify(text) + ')'), text)
  await click('Скачать JSON')
  const point = await eventually(saveControl, 'Android JSON save dialog')
  shell('input', 'tap', ...point)
  await status('Файл сохранён.')
  const files = () => shell('find /sdcard/Download /sdcard/Documents -maxdepth 1 -type f -name "rezhim-*" 2>/dev/null || true').split('\n').filter(Boolean)
  const json = await eventually(() => files().find(path => /^\/sdcard\/(Download|Documents)\/rezhim-\d{4}-\d{2}-\d{2}[.]json$/.test(path)), 'Local JSON file')
  const backup = JSON.parse(adb('exec-out', 'cat', json))
  assert.equal(backup.app, 'rezhim')
  assert.equal(backup.child.name, 'QA Fixture')
  assert.ok(backup.sleeps.some(row => row.endAt === null))
  console.log('PASS Android SAF: user-approved JSON on local storage contains test profile and sleep')

  await click('Скачать CSV')
  await eventually(saveControl, 'Android CSV save dialog')
  // First Back may only dismiss the keyboard. Never send another Back to our app.
  for (let i = 0; i < 3; i++) {
    if (!shell('dumpsys window | grep mCurrentFocus || true').includes('com.android.documentsui')) break
    shell('input', 'keyevent', 'KEYCODE_BACK')
    await sleep(900)
  }
  await status('Сохранение отменено.')
  assert.equal(files().some(path => path.endsWith('.csv')), false)
  console.log('PASS Android SAF: cancelled CSV created no file and reported no success')
})
