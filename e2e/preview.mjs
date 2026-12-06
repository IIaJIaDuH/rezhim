import http from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { resolve, extname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// This helper is only a child of smoke.mjs; it never builds or mutates the app.
const root = resolve(fileURLToPath(new URL('../dist/', import.meta.url)))
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' }
const server = http.createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname)
    let file = resolve(root, `.${pathname}`)
    if (file !== root && !file.startsWith(root + sep)) { res.writeHead(403).end(); return }
    if (pathname.endsWith('/')) file = resolve(file, 'index.html')
    try { if (!(await stat(file)).isFile()) throw new Error('not a file') }
    catch { if (extname(pathname)) { res.writeHead(404).end(); return }; file = resolve(root, 'index.html') }
    res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' })
    res.end(await readFile(file))
  } catch { res.writeHead(500).end('Preview read failed') }
})
server.on('error', (error) => { console.error(error.message); process.exitCode = 1 })
server.listen(4175, '127.0.0.1', () => process.send?.({ ready: true, url: 'http://127.0.0.1:4175' }))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)))
// A crashed parent cannot leave a preview behind.
process.on('disconnect', () => server.close(() => process.exit(0)))
