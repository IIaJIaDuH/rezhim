// Re-render PWA and legacy density variants of the Android icon using Inkscape.
// The adaptive launcher and system splash use res/drawable/rezhim_mark.xml directly.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const source = readFileSync('public/icons/rezhim-mark.svg', 'utf8')
const sky = `<defs><radialGradient id="twilight" gradientUnits="userSpaceOnUse" cx="51.84" cy="76.68" r="70.2">
  <stop offset="0" stop-color="#644478"/>
  <stop offset="0.56" stop-color="#29376D"/>
  <stop offset="1" stop-color="#101635"/>
</radialGradient></defs>`

function render(file, size, shape) {
  // Adaptive layers are full 108×108. Legacy icons represent the mask only.
  // Maskable PWA keeps the artwork inside the central 80% diameter safe area.
  const inset = shape === 'maskable' ? 13 : shape === 'foreground' ? 0 : 18
  const side = 108 - inset * 2
  const radius = shape === 'round' ? 36 : shape === 'rounded' ? 17 : 0
  const back = shape === 'foreground' ? '' : sky +
    `<rect x="${inset}" y="${inset}" width="${side}" height="${side}" rx="${radius}" fill="url(#twilight)"/>`
  const input = source
    .replace('0 0 108 108', `${inset} ${inset} ${side} ${side}`)
    .replace('<defs>', back + '<defs>')
  execFileSync('inkscape', ['--pipe', '--export-type=png', '--export-filename=' + file,
    '--export-width=' + size, '--export-height=' + size], { input })
}

for (const [density, scale] of Object.entries({ mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 })) {
  const prefix = 'android/app/src/main/res/mipmap-' + density + '/ic_launcher'
  render(prefix + '.png', 48 * scale, 'rounded')
  render(prefix + '_round.png', 48 * scale, 'round')
  render(prefix + '_foreground.png', 108 * scale, 'foreground')
}
for (const size of [48, 192, 512]) render(`public/icons/icon-${size}.png`, size, 'rounded')
for (const size of [192, 512]) render(`public/icons/icon-maskable-${size}.png`, size, 'maskable')
render('public/icons/apple-touch-icon.png', 180, 'square')
