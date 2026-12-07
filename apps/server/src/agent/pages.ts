/**
 * Страницы согласия OAuth. Без JavaScript (CSP сайта запрещает inline-скрипты),
 * всё содержимое экранируется. Стиль — как у приложения: тёмная ночная тема.
 */

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
  font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#eef0ff;
  background:radial-gradient(120% 80% at 50% 0%,#2b2f6b 0%,#14162f 55%,#0b0c1c 100%)}
main{width:100%;max-width:420px;padding:28px 24px;border-radius:28px;
  background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);
  box-shadow:0 30px 80px rgba(0,0,0,.45);backdrop-filter:blur(18px)}
.moon{width:56px;height:56px;border-radius:50%;margin-bottom:16px;
  background:radial-gradient(circle at 35% 35%,#fff6d6,#f4c86a 60%,#c98b2c);
  box-shadow:0 0 40px rgba(244,200,106,.45)}
h1{font-size:22px;line-height:1.25;margin:0 0 8px}
p{margin:0 0 14px;color:#c7cbef}
ul{margin:0 0 18px;padding-left:20px;color:#c7cbef}
label{display:block;font-weight:600;margin:6px 0 8px}
input[type=text]{width:100%;padding:14px 16px;border-radius:16px;border:1px solid rgba(255,255,255,.2);
  background:rgba(0,0,0,.25);color:#fff;font:600 22px/1 ui-monospace,SFMono-Regular,Menlo,monospace;
  letter-spacing:.18em;text-align:center;text-transform:uppercase}
input[type=text]:focus{outline:2px solid #8fa2ff;outline-offset:2px}
.row{display:flex;gap:10px;margin-top:18px}
button,.btn{flex:1;display:inline-block;text-align:center;text-decoration:none;cursor:pointer;
  padding:14px 18px;border-radius:999px;border:0;font:600 16px/1.2 inherit;min-height:48px}
.primary{background:linear-gradient(135deg,#8fa2ff,#b28cff);color:#0b0c1c}
.ghost{background:rgba(255,255,255,.08);color:#eef0ff;border:1px solid rgba(255,255,255,.16)}
.err{padding:12px 14px;border-radius:14px;background:rgba(255,99,120,.14);border:1px solid rgba(255,99,120,.4);color:#ffd2d9;margin-bottom:14px}
.hint{font-size:14px;color:#9aa0d0;margin-top:16px}
b{color:#fff}
`;

const layout = (title: string, body: string, head = ''): string =>
  `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<meta name="robots" content="noindex"><title>${esc(title)}</title>${head}<style>${STYLE}</style></head>` +
  `<body><main><div class="moon" aria-hidden="true"></div>${body}</main></body></html>`;

export function consentPage(args: { clientName: string; action: string; hidden: Record<string, string | undefined>; error?: string }): string {
  const hidden = Object.entries(args.hidden)
    .filter(([k, v]) => v !== undefined && k !== 'connect_code' && k !== 'decision')
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v!)}">`)
    .join('');
  return layout(
    'Подключение к «Режиму»',
    `<h1>${esc(args.clientName)} хочет подключиться к «Режиму»</h1>
<p>Агент сможет от вашего имени:</p>
<ul><li>видеть, спит ли малыш, план дня и статистику;</li><li>записывать сон, кормления и подгузники;</li><li>удалять ошибочные записи.</li></ul>
${args.error ? `<div class="err" role="alert">${esc(args.error)}</div>` : ''}
<form method="post" action="${esc(args.action)}">${hidden}
<label for="code">Код подключения</label>
<input id="code" name="connect_code" type="text" inputmode="text" autocomplete="one-time-code" autocapitalize="characters"
  spellcheck="false" maxlength="9" placeholder="ABCD-2345" required autofocus>
<p class="hint">Код — в приложении «Режим»: Настройки → ИИ-ассистент → «Получить код». Он живёт 15 минут.</p>
<div class="row"><button class="ghost" type="submit" name="decision" value="deny" formnovalidate>Отмена</button>
<button class="primary" type="submit" name="decision" value="allow">Подключить</button></div>
</form>
<p class="hint">Отключить агента можно в любой момент: Настройки → Устройства.</p>`,
  );
}

/** Возврат в агента. Не 302: под CSP form-action редирект формы на чужой адрес блокируется. */
export function donePage(redirect: string, success: boolean): string {
  const url = esc(redirect);
  return layout(
    success ? 'Готово' : 'Отменено',
    `<h1>${success ? 'Готово! Агент подключён' : 'Подключение отменено'}</h1>
<p>${success ? 'Сейчас вернём вас в приложение агента.' : 'Можно вернуться в приложение агента.'}</p>
<div class="row"><a class="btn primary" href="${url}">Вернуться</a></div>`,
    `<meta http-equiv="refresh" content="0;url=${url}">`,
  );
}

export function errorPage(message: string): string {
  return layout('Ошибка подключения', `<h1>Не получилось подключить</h1><div class="err">${esc(message)}</div>`);
}

/** Короткая справка для человека, открывшего адрес MCP в браузере. */
export function helpPage(mcpUrl: string): string {
  return layout(
    'ИИ-ассистент «Режима»',
    `<h1>Подключение ИИ-ассистента</h1>
<p>Это адрес MCP-сервера «Режима». Добавьте его в ассистенте (Meta Muse, Claude, ChatGPT и др.) как коннектор / MCP-сервер:</p>
<p><b>${esc(mcpUrl)}</b></p>
<p>Ассистент откроет страницу входа — введите код из приложения: Настройки → ИИ-ассистент → «Получить код».</p>`,
  );
}
