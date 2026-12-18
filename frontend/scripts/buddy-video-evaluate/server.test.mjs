// @vitest-environment node
import { once } from 'node:events'
import { request } from 'node:http'
import { it, expect } from 'vitest'
import { evaluationServer } from '../serve-buddy-video-evaluation.mjs'

it('serves only declared local assets from an exact loopback origin and accepts no uploads', async () => {
  const server = evaluationServer(new Map([['/', 'ok'], ['/model.wasm', 'demo']]))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  const read = (path, opts = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, ...opts }, res => {
      res.resume()
      res.once('end', () => resolve({ status: res.statusCode, ...res.headers }))
    })
    req.on('error', reject)
    req.end()
  })
  try {
    expect(await read('/')).toMatchObject({
      status: 200, 'content-type': 'text/html', 'cache-control': 'no-store',
      'content-security-policy': expect.stringContaining("frame-ancestors 'none'"),
    })
    expect((await read('/model.wasm'))['content-type']).toBe('application/wasm')
    expect((await read('/', { method: 'POST' })).status).toBe(404)
    expect((await read('/', { headers: { host: 'outside.invalid' } })).status).toBe(404)
    expect((await read('/other')).status).toBe(404)
  } finally {
    server.close()
    server.closeAllConnections()
  }
})
