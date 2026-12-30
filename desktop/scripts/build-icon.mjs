import { readFile, writeFile } from 'node:fs/promises'
import { Resvg } from '@resvg/resvg-js'
import { PNG } from 'pngjs'

const asset = name => new URL('../assets/icon.' + name, import.meta.url)
const master = new Resvg(await readFile(asset('svg')), { font: { loadSystemFonts: false } }).render().asPng()
await writeFile(asset('png'), master)
const source = PNG.sync.read(master)
if (source.width !== 1024 || source.height !== 1024) throw new Error('图标母版应为 1024 × 1024')

// Area average premultiplied RGBA so the transparent edge stays clear at 16px.
function resize(size) {
  const result = new PNG({ width: size, height: size })
  const step = source.width / size
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const left = x * step, top = y * step
    let r = 0, g = 0, b = 0, a = 0
    for (let j = Math.floor(top); j < top + step; j++) {
      const height = Math.min(j + 1, top + step) - Math.max(j, top)
      for (let i = Math.floor(left); i < left + step; i++) {
        const pixel = (j * source.width + i) * 4
        const area = (Math.min(i + 1, left + step) - Math.max(i, left)) * height
        const alpha = source.data[pixel + 3] * area
        r += source.data[pixel] * alpha
        g += source.data[pixel + 1] * alpha
        b += source.data[pixel + 2] * alpha
        a += alpha
      }
    }
    if (a) result.data.set([r / a, g / a, b / a, a / (step * step)].map(Math.round), (y * size + x) * 4)
  }
  return PNG.sync.write(result)
}

const sizes = [16, 24, 32, 48, 64, 128, 256]
const header = Buffer.alloc(6 + 16 * sizes.length)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(sizes.length, 4)
let offset = header.length
const images = sizes.map((size, i) => {
  const entry = 6 + i * 16
  const png = resize(size)
  header[entry] = header[entry + 1] = size % 256
  header.writeUInt16LE(1, entry + 4)
  header.writeUInt16LE(32, entry + 6)
  header.writeUInt32LE(png.length, entry + 8)
  header.writeUInt32LE(offset, entry + 12)
  offset += png.length
  return png
})
await writeFile(asset('ico'), Buffer.concat([header, ...images]))
