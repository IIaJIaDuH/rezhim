Не по порядку: Kimi-делегаты сдохли на пустом ответе (а Kimi у нас и кодер, и ревьюер), так что от этапа кодинга я работал руками — и это оказалось быстрее спора с мёртвым маршрутом.

Сделано: план, ТЗ на 12 разделов с рамками по жалобам на NapCoach и по доказательной базе (окна — не исследования, Канапари в PubMed нашёл ноль работ по термину), движок окон и плана с 14 тестами, экран «Сейчас» и «План», оффлайн-PWA, JDK+Android SDK внутри репозитория без root, и рабочий debug-APK на 4,7 МБ — лежит в [artifacts/rezhim-debug.apk](napcoach-oss/artifacts/rezhim-debug.apk). Инструкция по установке — [docs/APK.md](napcoach-oss/docs/APK.md).

Дальше без трёх ответов не двинусь: от них зависит и объём, и сервер, и подпись.

````ui4a/tsx
import { sendMessage } from "$dsh/chat"
import { usePersistedState } from "$dsh/state"

const FEED = [
  { id: "with-feeding", label: "Кормление тоже" },
  { id: "sleep-only", label: "Только сон" },
]

const HOST = [
  { id: "own-subdomain", label: "Поддомен на своём сервере" },
  { id: "lan", label: "Только LAN + Tailscale" },
  { id: "later", label: "Решу позже, пока без сети" },
]

const label = (list: { id: string; label: string }[], id: string) =>
  list.find((o) => o.id === id)?.label ?? id

export default function Kickoff() {
  const [feed, setFeed] = usePersistedState("kickoff2:feed", "with-feeding")
  const [host, setHost] = usePersistedState("kickoff2:host", "own-subdomain")
  const [name, setName] = usePersistedState("kickoff2:name", "Режим")
  const [sent, setSent] = usePersistedState<boolean>("kickoff2:sent", false)

  const submit = () => {
    if (sent) return
    setSent(true)
    sendMessage(
      `Продолжаем по ТЗ. Кормление: ${label(FEED, feed)}. Хостинг: ${label(HOST, host)}. Имя: ${name.trim() || "Режим"}.`,
    )
  }

  const pill =
    "cursor-pointer rounded-md border border-line px-3 py-1.5 text-sm hover:bg-hover has-[:checked]:border-transparent has-[:checked]:bg-[var(--dsw-alias-button-primary-fill)] has-[:checked]:text-[var(--dsw-alias-label-primary-foreground)]"

  return (
    <div className="bg-layer border border-line rounded-lg p-4 text-sm">
      <p className="font-medium text-label">Три решения перед следующим куском</p>

      <div className="mt-3 divide-y divide-line">
        <fieldset className="pb-3" disabled={sent}>
          <legend className="mb-2 text-muted">Кормление в первой версии</legend>
          <div className="flex flex-wrap gap-2">
            {FEED.map((o) => (
              <label key={o.id} className={pill}>
                <input
                  type="radio"
                  name="kickoff-feed"
                  className="sr-only"
                  checked={feed === o.id}
                  onChange={() => setFeed(o.id)}
                />
                {o.label}
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="py-3" disabled={sent}>
          <legend className="mb-2 text-muted">Где живёт PWA и синхронизация</legend>
          <div className="flex flex-wrap gap-2">
            {HOST.map((o) => (
              <label key={o.id} className={pill}>
                <input
                  type="radio"
                  name="kickoff-host"
                  className="sr-only"
                  checked={host === o.id}
                  onChange={() => setHost(o.id)}
                />
                {o.label}
              </label>
            ))}
          </div>
        </fieldset>

        <div className="pt-3">
          <label className="mb-2 block text-muted" htmlFor="kickoff-name">
            Как назвать
          </label>
          <input
            id="kickoff-name"
            value={name}
            disabled={sent}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded-md border border-line bg-page px-3 py-1.5"
          />
        </div>
      </div>

      <button
        type="button"
        onClick={submit}
        disabled={sent}
        className="mt-4 w-full rounded-md bg-[var(--dsw-alias-button-primary-fill)] px-3 py-2 text-[var(--dsw-alias-label-primary-foreground)] disabled:opacity-60"
      >
        {sent ? "Записано" : "Дальше"}
      </button>

      {sent && (
        <p className="mt-3 text-muted">
          Кормление: {label(FEED, feed)} · хостинг: {label(HOST, host)} · имя: {name.trim() || "Режим"}
        </p>
      )}
    </div>
  )
}
````

Что уже проверено, а не обещано: тесты движка зелёные (14/14), сборка APK воспроизводится одной командой, инвариант суток 1440 держится на 200 случайных комбинациях.
