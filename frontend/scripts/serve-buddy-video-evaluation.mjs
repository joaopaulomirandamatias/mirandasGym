// A read-only loopback tool, separate from the application's public build and its API.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = new URL('./buddy-video-evaluate/', import.meta.url)
const assets = new URL('../public/buddy-video/', import.meta.url)
const model = [
  'tf-core.min.js', 'tf-converter.min.js', 'tf-backend-wasm.min.js',
  'tfjs-backend-wasm.wasm', 'tfjs-backend-wasm-simd.wasm', 'tfjs-backend-wasm-threaded-simd.wasm',
  'model.json', 'group1-shard1of3.bin', 'group1-shard2of3.bin', 'group1-shard3of3.bin', 'LICENSE.txt',
]
const types = {
  '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.txt': 'text/plain',
  '.wasm': 'application/wasm', '.json': 'application/json', '.bin': 'application/octet-stream',
}

// Build in memory, without a Vite dev server, project environment variables or a filesystem route.
async function loadFiles() {
  const { build } = await import('vite')
  const bundle = await build({
    root: fileURLToPath(root), configFile: false, envFile: false, publicDir: false, logLevel: 'silent',
    build: {
      write: false,
      lib: { entry: fileURLToPath(new URL('app.js', root)), formats: ['es'], fileName: 'app' },
    },
  })
  const chunks = [bundle].flat().flatMap(result => result.output)
  if (chunks.length !== 1 || chunks[0].type !== 'chunk') throw new Error('Unexpected evaluation bundle')
  const files = new Map([
    ['/', await readFile(new URL('index.html', root))],
    ['/style.css', await readFile(new URL('style.css', root))],
    ['/app.js', chunks[0].code],
  ])
  for (const path of ['worker.js', ...model.map(name => 'v1/' + name)]) {
    files.set('/buddy-video/' + path, await readFile(new URL(path, assets)))
  }
  return files
}

export function evaluationServer(files) {
  return createServer((req, res) => {
    if (req.headers.host !== '127.0.0.1:' + req.socket.localPort || req.method !== 'GET' || !files.has(req.url)) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, {
      'Content-Type': types[extname(req.url === '/' ? 'index.html' : req.url)],
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; style-src 'self'; media-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
    })
    res.end(files.get(req.url))
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const server = evaluationServer(await loadFiles())
    server.listen(0, '127.0.0.1', () => {
      console.log('Validação local do Buddy em http://127.0.0.1:' + server.address().port + '/')
      console.log('Para encerrar o servidor, pressione Ctrl+C.')
    })
  } catch {
    console.error('Não foi possível iniciar o avaliador. Em frontend, execute npm ci --ignore-scripts e npm run prepare:buddy-video.')
    process.exitCode = 1
  }
}
