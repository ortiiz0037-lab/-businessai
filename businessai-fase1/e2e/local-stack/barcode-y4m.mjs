/**
 * A simulated camera for the browser tests: writes a short Y4M video (the format Chromium's
 * --use-file-for-fake-video-capture reads) that shows one EAN-13 barcode, drawn here from the
 * standard EAN-13 tables (no image files in the repository, nothing downloaded).
 *
 * This is a SIMULATOR: it proves the page's camera path (permission → stream → decoder → lookup)
 * works end to end in Chromium. It does not replace trying a real phone, tablet or webcam.
 */
import { writeFileSync } from 'node:fs'

const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011']
const G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111']
const R = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100']
const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL']

export function ean13Valid(code) {
  if (!/^\d{13}$/.test(code)) return false
  const d = [...code].map(Number)
  const sum = d.slice(0, 12).reduce((s, x, i) => s + x * (i % 2 ? 3 : 1), 0)
  return (10 - (sum % 10)) % 10 === d[12]
}

/** the 95 modules of an EAN-13 symbol, '1' = bar */
export function ean13Modules(code) {
  if (!ean13Valid(code)) throw new Error(`not a valid EAN-13: ${code}`)
  const d = [...code].map(Number)
  const par = PARITY[d[0]]
  let m = '101'
  for (let i = 1; i <= 6; i++) m += (par[i - 1] === 'L' ? L : G)[d[i]]
  m += '01010'
  for (let i = 7; i <= 12; i++) m += R[d[i]]
  return m + '101'
}

/** Y4M (4:2:0), `frames` identical frames of a black-on-white barcode centred on a white page */
export function writeBarcodeY4m(path, code, { width = 640, height = 480, module = 4, frames = 15 } = {}) {
  const mods = ean13Modules(code)
  const y = Buffer.alloc(width * height, 235)          // white (video range)
  const left = Math.floor((width - mods.length * module) / 2)
  const top = Math.floor(height * 0.2), bottom = Math.floor(height * 0.8)
  for (let row = top; row < bottom; row++) {
    for (let i = 0; i < mods.length; i++) {
      if (mods[i] !== '1') continue
      y.fill(16, row * width + left + i * module, row * width + left + (i + 1) * module)   // black
    }
  }
  const chroma = Buffer.alloc((width / 2) * (height / 2), 128)
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F10:1 Ip A1:1 C420jpeg\n`)
  const frame = Buffer.concat([Buffer.from('FRAME\n'), y, chroma, chroma])
  writeFileSync(path, Buffer.concat([header, ...Array.from({ length: frames }, () => frame)]))
  return path
}
