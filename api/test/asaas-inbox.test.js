import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAsaasInbox } from '../billing/asaas-inbox.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budboost-asaas-inbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { file: path.join(dir, 'billing', 'inbox.enc'), secret: 'test-only-instance-secret' };
}

test('a pending Asaas event survives restart and does not delay later events', async t => {
  const options = fixture(t);
  const first = { id: 'event_hold', type: 'PAYMENT_CHARGEBACK_REQUESTED', payment: { id: 'sandbox-charge' } };
  const later = { id: 'event_restore', type: 'PAYMENT_RESTORED', payment: first.payment };
  const applied = [];
  let time = 20_000, restored = false;
  const open = () => createAsaasInbox({ ...options, now: () => time, async process(event) {
    if (event.id === first.id && !restored) throw new Error('simulated provider still in review');
    if (event.id === later.id) restored = true;
    applied.push(event.id);
  } });

  const firstProcess = open();
  assert.equal(firstProcess.accept(first), true);
  assert.equal(firstProcess.accept(first), false);
  assert.deepEqual(applied, []);
  assert.equal(fs.readFileSync(options.file, 'utf8').includes(first.payment.id), false);
  assert.equal(fs.statSync(options.file).mode & 0o777, 0o600);

  const pendingProcess = open();
  assert.equal(await pendingProcess.run(), 1);

  const restarted = open();
  assert.equal(restarted.accept(later), true);
  assert.equal(await restarted.run(), 1);
  assert.deepEqual(applied, [later.id]);
  time += 5_000;
  assert.equal(await restarted.run(), 1);
  assert.deepEqual(applied, [later.id, first.id]);
  const last = open();
  assert.equal(last.accept(first), false);
  assert.equal(last.accept(later), false);
  assert.equal(await last.run(), 0);
});

test('recording a notice during an active lookup survives that lookup’s completion', async t => {
  const options = fixture(t);
  const { promise: lookup, resolve } = Promise.withResolvers();
  const applied = [];
  const inbox = createAsaasInbox({ ...options, async process(event) {
    if (event.id === 'event_waiting') await lookup;
    applied.push(event.id);
  } });
  inbox.accept({ id: 'event_waiting' });
  const processing = inbox.run();
  assert.equal(inbox.accept({ id: 'event_concurrent' }), true);
  resolve();
  assert.equal(await processing, 1);
  assert.deepEqual(applied, ['event_waiting']);
  assert.equal(await inbox.run(), 1);
  assert.deepEqual(applied, ['event_waiting', 'event_concurrent']);
});

test('the Asaas inbox keeps a corrupt journal and refuses to acknowledge new notices', async t => {
  const options = fixture(t);
  fs.mkdirSync(path.dirname(options.file));
  fs.writeFileSync(options.file, 'malformed data');
  const inbox = createAsaasInbox({ ...options, process: async () => assert.fail('must not dispatch corrupt input') });
  assert.throws(() => inbox.accept({ id: 'event_new' }), /inbox unavailable/);
  await assert.rejects(inbox.run(), /inbox unavailable/);
  assert.equal(fs.readFileSync(options.file, 'utf8'), 'malformed data');
});
