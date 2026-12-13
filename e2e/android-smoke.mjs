/** Run only on the empty AOSP CI emulator. No family, account or camera access. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

const app = 'ru.zoz.rezhim.debug'
const adb = (...args) => execFileSync('adb', ['-s', 'emulator-5554', ...args], { encoding: 'utf8', timeout: 60_000 }).trim()
const shell = (...args) => adb('shell', ...args)
const launch = () => console.log(shell('am', 'start', '-W', '-n', app + '/ru.zoz.rezhim.MainActivity'))

async function eventually(get, name, timeout = 30_000) {
  const until = Date.now() + timeout
  let last
  do {
    try { last = await get(); if (last) return last } catch (error) { last = error.message }
    await sleep(250)
  } while (Date.now() < until)
  throw Error(name + ' did not become ready: ' + last)
}

async function withWebView(run) {
  const pid = await eventually(() => shell('pidof', '-s', app), 'App PID')
  assert.match(pid, /^\d+$/)
  const port = adb('forward', 'tcp:0', 'localabstract:webview_devtools_remote_' + pid)
  assert.match(port, /^\d+$/)
  let ws
  try {
    const page = await eventually(async () => {
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) })
      const pages = await response.json()
      return pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl && p.url.startsWith('https://localhost/'))
    }, 'Capacitor WebView', 60_000)
    const socket = new URL(page.webSocketDebuggerUrl)
    socket.hostname = '127.0.0.1'
    socket.port = port
    ws = new WebSocket(socket)
    await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
    let id = 0
    const evaluate = async expression => {
      ws.send(JSON.stringify({ id: ++id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
      for (;;) {
        const [message] = await once(ws, 'message', { signal: AbortSignal.timeout(5000) })
        const json = JSON.parse(message.data)
        if (json.id !== id) continue
        if (json.error || json.result.exceptionDetails) throw Error(JSON.stringify(json.error || json.result.exceptionDetails))
        return json.result.result.value
      }
    }
    await eventually(() => evaluate('document.querySelectorAll("[role=tab]").length === 5 && !!document.querySelector("main h1")'), 'Five tabs / main heading')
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
})
shell('am', 'force-stop', app)
launch()
await withWebView(async ({ evaluate, tab, button }) => {
  await eventually(() => evaluate('!!' + button('Проснулся')), 'Stored sleep')
  await tab('settings')
  assert.equal(await evaluate('document.querySelector("#child-name").value'), 'QA Fixture')
  console.log('PASS profile and active sleep persisted across force-stop + relaunch')
})
