# Одноразовый HTTPS-стенд для готового архива

Проверяйте только доверенный архив, полученный через `bash package-release.sh`.
Скрипт запускает код релиза и npm-скрипты его зависимостей. Нужны Node 24,
Python 3.12, OpenSSL, nginx и Playwright для Python с Chromium. Запускайте
без root и без `python -O`. Веб и API слушают только 127.0.0.1.

```sh
python3 -m venv /tmp/rezhim-qa
source /tmp/rezhim-qa/bin/activate
python -m pip install playwright==1.57.0
python -m playwright install --only-shell chromium
python -u e2e/staging.py artifacts/rezhim-web-server-*.tar.gz
```

Укажите ровно один архив. Если nginx или Chromium находятся не в стандартных
местах, укажите `NGINX_BIN`, `NGINX_MIME_TYPES`, `CHROMIUM_PATH`. В CI пакеты
nginx извлекаются в каталог задания, системная служба не запускается.

Проверяются хеши, старт через симлинк `current`, реальный конфиг nginx из
архива, CSP, кеширование, CORS, запросы без токена, закрытые внутренние пути,
лупа с виртуальной камерой Chromium и два независимых профиля. Один родитель
добавляет запись без сети; после восстановления второй должен получить её
ровно один раз, с автором. Сводка для Muse проверяется на вымышленных данных
без публикации и без копирования в системный буфер. Сертификат и SQLite
создаются на время прогона. Публичный DNS, Android-устройства, Push и
боевой сервер в этом тесте не участвуют.
