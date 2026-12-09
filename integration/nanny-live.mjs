/**
 * Живая проверка видеоняни: собранный сервер + собранная PWA + два «телефона»
 * (два контекста Chromium с поддельной камерой и микрофоном).
 *
 * Проверяет: создание семьи и вход второго родителя по коду, панель ИИ-ассистента
 * (адрес MCP и код), WebRTC-видео от камеры к родителю, счётчик смотрящих,
 * проверочную тревогу, смену роли и закрытие экрана.
 *
 *   pnpm build && (cd apps/server && npm run build) && node integration/nanny-live.mjs
 *
 * Переменные (необязательные):
 *   PLAYWRIGHT_MODULE — путь к playwright-core/index.mjs, если `playwright` не ставится через require;
 *   CHROMIUM_PATH     — путь к Chromium;
 *   QA_OUTPUT_DIR     — куда сложить скриншоты (по умолчанию не сохраняются).
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const { chromium } = process.env.PLAYWRIGHT_MODULE
  ? await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href)
  : createRequire(import.meta.url)('playwright')
const OUT = process.env.QA_OUTPUT_DIR
if (OUT) mkdirSync(OUT, { recursive: true })
const shot = async (page, name) => { if (OUT) await page.screenshot({ path: join(OUT, `nanny-${name}.png`) }) }

const API = 18_500 + Math.floor(Math.random() * 500)
const WEB = 19_000 + Math.floor(Math.random() * 500)
const SETUP = 'nanny-live-setup-token-0123456789'
const dir = mkdtempSync(join(tmpdir(), 'rezhim-nanny-'))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

let passed = 0
let failed = 0
const check = (ok, label, detail = '') => {
  if (ok) { passed++; console.log(`OK   ${label}`) } else { failed++; console.log(`FAIL ${label}${detail ? ` — ${detail}` : ''}`) }
}
const step = async (label, fn) => {
  try { const detail = await fn(); check(true, detail ? `${label}: ${detail}` : label) } catch (e) { check(false, label, e.message.split('\n')[0]); throw e }
}

const server = spawn(process.execPath, [join(repo, 'apps/server/dist/index.js')], {
  env: {
    ...process.env,
    REZHIM_HOST: '127.0.0.1', REZHIM_PORT: String(API), REZHIM_DB: join(dir, 'db.sqlite'), REZHIM_LOG_LEVEL: 'warn',
    REZHIM_SETUP_TOKEN: SETUP, REZHIM_JWT_SECRET: 'nanny-live-jwt-secret-0123456789abcdefghij',
    REZHIM_ALLOWED_ORIGINS: `http://127.0.0.1:${WEB}`, REZHIM_PUBLIC_URL: `http://127.0.0.1:${API}/v1`, REZHIM_NANNY_POLL_MS: '3000',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
})
const web = spawn(join(repo, 'node_modules/.bin/vite'), ['preview', '--port', String(WEB), '--host', '127.0.0.1', '--strictPort'], { cwd: repo, stdio: 'ignore' })
let browser
const pageErrors = []

async function phone(name) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['camera', 'microphone'] })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${name}: ${e.message}`))
  await page.goto(`http://127.0.0.1:${WEB}/`)
  return page
}

async function join2family(page, name, how) {
  await page.click('#tab-settings')
  await page.getByLabel('Адрес API').fill(`http://127.0.0.1:${API}/`)
  await page.getByLabel('Адрес API').blur()
  await page.getByLabel('Ваше имя для второго родителя').fill(name)
  if (how.setup) {
    await page.getByLabel('Первое устройство').check()
    await page.getByLabel('Токен первоначальной настройки').fill(how.setup)
    await page.getByRole('button', { name: 'Создать семью и включить обмен' }).click()
  } else {
    await page.getByLabel('Код приглашения — 6 цифр').fill(how.invite)
    await page.getByRole('button', { name: 'Присоединиться и включить обмен' }).click()
  }
  await page.getByText('Устройство подключено к семье.').waitFor({ timeout: 20_000 })
}

try {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${API}/health`)).ok && (await fetch(`http://127.0.0.1:${WEB}/`)).ok) break } catch { /* стартуют */ }
    await wait(150)
  }
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  })

  const mom = await phone('камера')
  const dad = await phone('родитель')
  await step('первый телефон создал семью', () => join2family(mom, 'Мама', { setup: SETUP }))
  let invite
  await step('приглашение создано', async () => {
    await mom.getByRole('button', { name: 'Создать приглашение' }).click()
    invite = (await mom.locator('strong.tracking-widest').textContent()).trim()
    if (!/^\d{6}$/.test(invite)) throw new Error(`код «${invite}»`)
    return invite
  })
  await step('второй телефон вошёл по коду', () => join2family(dad, 'Папа', { invite }))

  await step('ИИ-ассистент: адрес MCP и код подключения', async () => {
    await mom.getByRole('button', { name: 'Получить код' }).click()
    const code = (await mom.getByTestId('connect-code').textContent()).trim()
    const url = (await mom.getByTestId('mcp-url').textContent()).trim()
    if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code) || !url.endsWith('/mcp')) throw new Error(`${url} ${code}`)
    return `${url} ${code}`
  })

  await mom.goto(`http://127.0.0.1:${WEB}/?nanny=camera`)
  await dad.goto(`http://127.0.0.1:${WEB}/?nanny=watch`)
  await step('родитель в эфире', () => dad.getByText('В эфире').first().waitFor({ timeout: 30_000 }))
  await step('видео дошло до родителя', async () => {
    let size
    for (let i = 0; i < 40; i++) {
      size = await dad.locator('video').first().evaluate((v) => ({ w: v.videoWidth, h: v.videoHeight }))
      if (size.w > 0) break
      await wait(250)
    }
    if (!(size.w > 0 && size.h > 0)) throw new Error(JSON.stringify(size))
    return `${size.w}×${size.h}`
  })
  await step('камера видит одного смотрящего', () => mom.getByText('Смотрят: 1').waitFor({ timeout: 10_000 }))
  await shot(mom, 'camera')
  await shot(dad, 'parent')

  await step('проверочная тревога отправлена', async () => {
    await mom.getByRole('button', { name: 'Проверить тревогу' }).click()
    const answer = mom.getByText(/Ни один телефон|Отправлено/)
    await answer.waitFor({ timeout: 10_000 })
    return (await answer.textContent()).trim()
  })

  await step('смена роли: снова выбор «камера / смотреть»', async () => {
    await dad.getByRole('button', { name: 'Сменить' }).click()
    await dad.getByRole('button', { name: /Смотреть и слушать/ }).waitFor({ timeout: 10_000 })
    await shot(dad, 'picker')
  })
  await step('видеоняня закрывается, «Сейчас» на месте', async () => {
    await dad.getByRole('button', { name: 'Закрыть видеоняню' }).click()
    await dad.locator('.nanny').waitFor({ state: 'detached', timeout: 10_000 }).catch((e) => { throw new Error(`экран не закрылся: ${e.message}`) })
    await dad.click('#tab-now')
    await dad.getByRole('button', { name: /Видеоняня/ }).waitFor({ timeout: 10_000 }).catch(async (e) => {
      throw new Error(`нет кнопки на «Сейчас»: ${(await dad.locator('main').innerText()).slice(0, 300).replace(/\s+/g, ' ')}`)
    })
  })
  check(pageErrors.length === 0, 'без ошибок JavaScript на страницах', pageErrors.join('; '))
} catch {
  /* причина уже напечатана в step */
} finally {
  await browser?.close()
  server.kill('SIGTERM')
  web.kill('SIGTERM')
  rmSync(dir, { recursive: true, force: true })
}
console.log(`\n${passed}/${passed + failed} проверок пройдено`)
process.exitCode = failed ? 1 : 0
