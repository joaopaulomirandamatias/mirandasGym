// Offline evaluation of held-out clips. Only anonymous case numbers and annotations belong
// in the input. The count of a series always comes from its intervals.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateBuddyVideo } from './buddy-video-evaluate/benchmark.mjs'

export { evaluateBuddyVideo }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('Uso: node scripts/check-buddy-video-benchmark.mjs <amostras.json>')
    const input = JSON.parse(readFileSync(process.argv[2], 'utf8'))
    console.log(JSON.stringify(evaluateBuddyVideo(input), null, 2))
  } catch (error) {
    // JSON parser and filesystem errors may include local paths or fragments of private data.
    console.error(error instanceof SyntaxError || error.code ? 'Não foi possível ler o arquivo JSON.' : error.message)
    process.exitCode = 1
  }
}
