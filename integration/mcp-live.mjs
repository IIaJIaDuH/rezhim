/**
 * Живая проверка ИИ-ассистента по настоящему HTTP: OAuth 2.1 (регистрация, PKCE, согласие по коду,
 * refresh, revoke) и MCP-инструменты — так же, как это делает Meta Muse.
 *
 * Локально (поднимает собранный сервер на временной базе, сам создаёт семью):
 *   cd apps/server && npm run build && cd ../.. && node integration/mcp-live.mjs
 *
 * Против боевого сервера (код берётся в приложении: Настройки → ИИ-ассистент → «Получить код»):
 *   node integration/mcp-live.mjs --remote https://glazkam.ru/api --code ABCD-2345
 *   Добавьте --write, чтобы проверить и запись (подгузник, который тут же удаляется).
 *   В конце агент отзывается, в семье не остаётся лишних подключений.
 *
 * Код выхода 0 — все проверки прошли.
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }

const REDIRECT = 'http://127.0.0.1:9/callback'
let passed = 0
let failed = 0
const check = (ok, label, detail = '') => {
  if (ok) { passed++; console.log(`OK   ${label}`) } else { failed++; console.log(`FAIL ${label}${detail ? ` — ${detail}` : ''}`) }
  return ok
}
const must = (ok, label, detail) => { if (!check(ok, label, detail)) throw new Error(`остановка: ${label}`) }

let server
let dir
let ownerToken
let base = value('--remote')?.replace(/\/+$/, '')
let connectCode = value('--code')
const write = !base || flag('--write')

async function startLocal() {
  dir = mkdtempSync(join(tmpdir(), 'rezhim-mcp-'))
  const port = 18_000 + Math.floor(Math.random() * 2000)
  base = `http://127.0.0.1:${port}/v1`
  server = spawn(process.execPath, [join(repo, 'apps/server/dist/index.js')], {
    env: {
      ...process.env,
      REZHIM_HOST: '127.0.0.1', REZHIM_PORT: String(port), REZHIM_DB: join(dir, 'db.sqlite'), REZHIM_LOG_LEVEL: 'warn',
      REZHIM_SETUP_TOKEN: 'local-setup-token-0123456789', REZHIM_JWT_SECRET: randomBytes(48).toString('base64'),
      REZHIM_PUBLIC_URL: base, REZHIM_TZ: 'Europe/Moscow',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break } catch { /* ещё стартует */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  const setup = await fetch(`${base}/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-setup-token': 'local-setup-token-0123456789' },
    body: JSON.stringify({ displayName: 'Мама', deviceLabel: 'Телефон мамы' }),
  })
  must(setup.status === 201, 'локальный сервер: семья создана', String(setup.status))
  const { token } = await setup.json()
  ownerToken = token
  const birth = new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10)
  const settings = await fetch(`${base}/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      name: 'Мира', birthAt: birth, edd: null, sex: 'f', softMode: false, gestationWeeks: 40, manualWindowMin: null,
      regressionEnabled: true, riseTime: '07:00', bedtime: '20:00', theme: 'auto', quietStart: '22:00', quietEnd: '07:00',
      notifications: { early: true, settle: true, late: true, wake: false },
    }),
  })
  must(settings.status === 200, 'локальный сервер: профиль ребёнка сохранён', String(settings.status))
  const code = await fetch(`${base}/agent/connect-code`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
  must(code.status === 201, 'код подключения выдан приложению', String(code.status))
  connectCode = (await code.json()).code
}

const form = (data) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString() })

async function main() {
  if (!base) await startLocal()
  else if (!connectCode) throw new Error('Для --remote нужен --code из приложения (Настройки → ИИ-ассистент)')
  console.log(`Сервер: ${base}${write ? '' : ' (только чтение)'}`)

  // 1. Обнаружение: без токена MCP отвечает 401 и называет метаданные.
  const mcpUrl = `${base}/mcp`
  const anon = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) })
  const challenge = anon.headers.get('www-authenticate') ?? ''
  must(anon.status === 401 && challenge.includes('resource_metadata='), 'MCP без токена: 401 с resource_metadata', `${anon.status} ${challenge}`)
  const prmUrl = /resource_metadata="([^"]+)"/.exec(challenge)[1]
  const prm = await (await fetch(prmUrl)).json().catch(() => ({}))
  must(prm.resource === mcpUrl, 'метаданные ресурса (RFC 9728) доступны', JSON.stringify(prm))
  const issuer = prm.authorization_servers?.[0]
  const asUrl = `${new URL(issuer).origin}/.well-known/oauth-authorization-server${new URL(issuer).pathname}`
  // Локально nginx нет: метаданные живут под /v1/.well-known/…
  const asRes = await fetch(server ? `${base}/.well-known/oauth-authorization-server` : asUrl)
  const as = await asRes.json().catch(() => ({}))
  must(as.token_endpoint && as.registration_endpoint && as.code_challenge_methods_supported?.includes('S256'),
    `метаданные сервера авторизации (RFC 8414)${server ? '' : ` по ${asUrl}`}`, JSON.stringify(as))

  // 2. Динамическая регистрация клиента.
  const reg = await fetch(as.registration_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'QA mcp-live', redirect_uris: [REDIRECT] }),
  })
  must(reg.status === 201, 'регистрация клиента', String(reg.status))
  const { client_id: clientId } = await reg.json()

  // 3. Согласие: страница и POST с кодом из приложения.
  const verifier = randomBytes(32).toString('base64url')
  const query = {
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'qa-state',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: mcpUrl,
  }
  const page = await fetch(`${as.authorization_endpoint}?${new URLSearchParams(query)}`)
  const pageHtml = await page.text()
  check(page.status === 200 && pageHtml.includes('QA mcp-live') && !pageHtml.includes('<script'), 'страница согласия без скриптов')
  const wrong = await fetch(as.authorization_endpoint, form({ ...query, connect_code: 'ZZZZ-ZZZZ', decision: 'allow' }))
  check(wrong.status === 400 && (await wrong.text()).includes('Код не подошёл'), 'неверный код отклонён')
  const done = await fetch(as.authorization_endpoint, form({ ...query, connect_code: connectCode, decision: 'allow' }))
  const back = /url=([^"]+)"/.exec(await done.text())?.[1]?.replaceAll('&amp;', '&')
  must(Boolean(back), 'согласие принято, есть адрес возврата в агента')
  const backUrl = new URL(back)
  check(backUrl.searchParams.get('state') === 'qa-state', 'state вернулся без изменений')

  // 4. Обмен кода на токены (PKCE).
  const exchange = (code, codeVerifier) =>
    fetch(as.token_endpoint, form({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, client_id: clientId, redirect_uri: REDIRECT }))
  const tok = await exchange(backUrl.searchParams.get('code'), verifier)
  must(tok.status === 200, 'токены выданы по PKCE', String(tok.status))
  const tokens = await tok.json()
  const replay = await exchange(backUrl.searchParams.get('code'), verifier)
  check(replay.status === 400, 'код авторизации одноразовый')

  if (server) {
    // Чужой code_verifier: нужен свежий код подключения, на боевом сервере эту проверку не делаем.
    const fresh = await fetch(`${base}/agent/connect-code`, { method: 'POST', headers: { authorization: `Bearer ${ownerToken}` } })
    const freshCode = (await fresh.json()).code
    const done2 = await fetch(as.authorization_endpoint, form({ ...query, connect_code: freshCode, decision: 'allow' }))
    const back2 = new URL(/url=([^"]+)"/.exec(await done2.text())[1].replaceAll('&amp;', '&'))
    const stolen = await exchange(back2.searchParams.get('code'), randomBytes(32).toString('base64url'))
    check(stolen.status === 400, 'чужой code_verifier отклонён')
  }

  // 5. MCP.
  let id = 0
  const rpc = async (token, method, params = {}) => {
    const res = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  const call = async (name, args = {}) => (await rpc(tokens.access_token, 'tools/call', { name, arguments: args })).body?.result
  const text = (r) => r?.content?.map((c) => c.text).join('\n') ?? ''

  const init = await rpc(tokens.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qa', version: '1' } })
  check(init.body?.result?.serverInfo?.name === 'rezhim', 'initialize', JSON.stringify(init.body))
  const list = await rpc(tokens.access_token, 'tools/list')
  const names = list.body?.result?.tools?.map((t) => t.name) ?? []
  check(['get_status', 'get_day_plan', 'get_statistics', 'get_journal', 'get_child_profile', 'start_sleep', 'end_sleep', 'log_sleep', 'log_feed', 'log_diaper', 'delete_entry'].every((n) => names.includes(n)), `tools/list: ${names.length} инструментов`)
  const prompts = await rpc(tokens.access_token, 'prompts/list')
  check(prompts.body?.result?.prompts?.length >= 2, 'prompts/list')

  for (const name of ['get_status', 'get_day_plan', 'get_child_profile', 'get_journal']) {
    const r = await call(name)
    check(r && !r.isError && text(r).length > 0, `${name}: ${text(r).split('\n')[0].slice(0, 90)}`)
  }
  const stats = await call('get_statistics', { days: 7 })
  check(stats && !stats.isError, 'get_statistics за 7 дней')
  const bad = await call('log_feed', { kind: 'bottle', amountMl: -5 })
  check(bad?.isError === true, 'некорректные аргументы → isError, без записи')

  if (write) {
    const diaper = await call('log_diaper', { kind: 'wet' })
    check(diaper && !diaper.isError, `log_diaper: ${text(diaper).split('\n')[0]}`)
    const entryId = diaper?.structuredContent?.id
    const journal = await call('get_journal', { hours: 1 })
    check(Boolean(entryId) && JSON.stringify(journal?.structuredContent ?? {}).includes(entryId), 'запись агента видна в журнале')
    if (entryId) {
      const del = await call('delete_entry', { id: entryId })
      check(del && !del.isError, 'delete_entry убирает тестовую запись')
    } else check(false, 'log_diaper вернул id записи', JSON.stringify(diaper?.structuredContent))
  }

  // 6. Refresh с ротацией, затем отзыв.
  const ref = await fetch(as.token_endpoint, form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))
  must(ref.status === 200, 'refresh выдаёт новую пару', String(ref.status))
  const next = await ref.json()
  const reuse = await fetch(as.token_endpoint, form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))
  check(reuse.status === 400, 'старый refresh после ротации не действует')
  const rev = await fetch(as.revocation_endpoint ?? `${base}/oauth/revoke`, form({ token: next.refresh_token, client_id: clientId }))
  check(rev.status === 200, 'revoke')
  const after = await rpc(next.access_token, 'tools/list')
  check(after.status === 401, 'после отзыва MCP отвечает 401', String(after.status))
}

try {
  await main()
} catch (error) {
  failed++
  console.log(`FAIL ${error.message}`)
} finally {
  server?.kill('SIGTERM')
  if (dir) rmSync(dir, { recursive: true, force: true })
}
console.log(`\n${passed}/${passed + failed} проверок пройдено`)
process.exitCode = failed ? 1 : 0
