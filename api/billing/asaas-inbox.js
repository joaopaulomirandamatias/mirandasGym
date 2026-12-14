import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, syncDir } from '../durable.js';
import { deriveKey, open, seal } from '../integrations/crypto.js';

const AAD = 'budboost-asaas-inbox:v1';
const MAX_PENDING = 1024;
const MAX_COMPLETED = 3000;
const BATCH_SIZE = 8;
const POLL_MS = 5_000;

export function createAsaasInbox({ file, secret, process, now = Date.now, onError = () => {} }) {
  if (typeof secret !== 'string' || secret.length < 16) throw new Error('Asaas webhook inbox secret missing');
  const key = deriveKey(`budboost-asaas-inbox:${secret}`);
  let state, running, poll, scheduled;

  function read() {
    if (state) return state;
    try {
      const saved = JSON.parse(open(key, fs.readFileSync(file, 'utf8'), AAD));
      if (saved?.v !== 1 || !Array.isArray(saved.pending) || !Array.isArray(saved.completed)) throw new Error();
      state = saved;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Asaas webhook inbox unavailable');
      state = { v: 1, pending: [], completed: [] };
    }
    return state;
  }

  function save(next) {
    const dir = path.dirname(file);
    if (fs.mkdirSync(dir, { recursive: true, mode: 0o700 })) syncDir(path.dirname(dir));
    atomicWrite(file, seal(key, JSON.stringify(next), AAD), 0o600);
    state = next;
  }

  function accept(event, validate) {
    const current = read();
    if (current.completed.includes(event.id) || current.pending.some(row => row.event.id === event.id)) return false;
    if (current.pending.length >= MAX_PENDING) throw new Error('Asaas webhook inbox full');
    if (validate && validate(event) !== true) throw new Error('Asaas webhook order has not been verified locally');
    save({ ...current, pending: [...current.pending, { event, attempts: 0, retryAt: now() }] });
    wake();
    return true;
  }

  async function runBatch() {
    const ready = read().pending.filter(row => row.retryAt <= now()).slice(0, BATCH_SIZE);
    for (const row of ready) {
      let retry;
      try { await process(row.event); }
      catch {
        const attempts = row.attempts + 1;
        const delay = Math.min(300_000, 5_000 * 2 ** Math.min(row.attempts, 6));
        retry = { ...row, attempts, retryAt: now() + delay };
        if (attempts === 6) onError('retries');
      }
      const current = read();
      if (retry) {
        save({ ...current, pending: current.pending.map(item => item === row ? retry : item) });
      } else {
        save({ ...current, pending: current.pending.filter(item => item !== row),
          completed: [...current.completed, row.event.id].slice(-MAX_COMPLETED) });
      }
    }
    return ready.length;
  }

  function run() {
    return (running ||= runBatch().finally(() => { running = null; }));
  }

  function wake() {
    if (!poll || running || scheduled) return;
    scheduled = setImmediate(async () => {
      scheduled = null;
      try { if (await run() === BATCH_SIZE) wake(); }
      catch { onError('storage'); }
    }).unref();
  }

  function start() {
    if (poll) return;
    poll = setInterval(wake, POLL_MS).unref();
    wake();
  }

  function stop() {
    clearInterval(poll);
    clearImmediate(scheduled);
    poll = scheduled = null;
  }

  return { accept, run, start, stop };
}
