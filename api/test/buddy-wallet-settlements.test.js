import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSharedTopupStore } from '../coach/buddy/shared-topups.js';
import { createSponsorStore } from '../coach/buddy/sponsor-store.js';
import { BuddyStorageError, RESERVATION_MS } from '../coach/buddy/store.js';
import { deriveKey, open } from '../integrations/crypto.js';

const DAY = 24 * 60 * 60 * 1000;
const secret = 'test-wallet-seal';
const cycle = { ownerId: 'sponsor-fixture', startsAt: 100, expiresAt: 9e12, buddyCredits: 6,
  kind: 'group', membershipId: 'member-link' };

function fixture(t, createStore) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-wallet-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const receipts = new Map();
  let at = Date.UTC(2026, 5, 1);
  const restart = () => createStore({ dir, secret, now: () => at, readReceipt: uid => receipts.get(uid) });
  return { dir, receipts, restart, wallet: restart(), now: () => at, advance: ms => { at += ms; } };
}

test('cycle settlement proofs bind to the reserved requester and funding identity', t => {
  const { wallet, now, advance } = fixture(t, createSponsorStore);
  const reserve = (uid, id, audited) => wallet.reserve(cycle, uid, id, undefined, undefined, audited);
  assert.equal(reserve('ana', 'charged-request', true), true);
  assert.equal(reserve('bia', 'released-request', true), true);
  assert.equal(reserve('caio', 'legacy-request'), true);
  const reservedAt = now();
  const initial = wallet.readSettlements(cycle);
  assert.deepEqual(initial('ana', 'charged-request', reservedAt), { status: 'held', at: reservedAt });
  assert.equal(initial('bia', 'charged-request', reservedAt), null);
  assert.equal(initial('ana', 'charged-request', reservedAt - 1), null);
  assert.equal(initial('ana', 'charged-request', reservedAt, { ...cycle, membershipId: 'rejoined' }), null);
  assert.equal(initial('caio', 'legacy-request', reservedAt), null);

  advance(100);
  wallet.settle(cycle, 'ana', 'charged-request', true);
  wallet.settle(cycle, 'bia', 'released-request', false);
  wallet.settle(cycle, 'caio', 'legacy-request', true);
  wallet.settle(cycle, 'ana', 'charged-request', true);
  wallet.settle(cycle, 'bia', 'released-request', true);
  assert.equal(wallet.balance(cycle).used, 2);
  const latest = wallet.readSettlements(cycle);
  assert.deepEqual(latest('ana', 'charged-request', now()), { status: 'charged', at: now(), credits: 1 });
  assert.deepEqual(latest('bia', 'released-request', now()), { status: 'released', at: now(), credits: 0 });
  assert.deepEqual(latest('ana', 'charged-request', reservedAt), { status: 'held', at: reservedAt });
  assert.deepEqual(initial('ana', 'charged-request', now()), { status: 'held', at: reservedAt });
  assert.equal(latest('caio', 'legacy-request', now()), null);
});

test('the cycled-wallet reader preserves escrow state while normal recovery records the durable debit', t => {
  const { wallet, dir, now, advance, receipts, restart } = fixture(t, createSponsorStore);
  assert.equal(wallet.reserve(cycle, 'ana', 'request', undefined, undefined, true), true);
  assert.equal(wallet.reserve(cycle, 'bia', 'interrupted', undefined, undefined, true), true);
  receipts.set('ana', { ...cycle, requestId: 'request' });
  const originalRename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.startsWith(dir + path.sep)) throw Object.assign(new Error('simulated IO failure'), { code: 'EIO' });
    return originalRename(from, to);
  });
  assert.throws(() => wallet.settle(cycle, 'ana', 'request', true), BuddyStorageError);
  fault.mock.restore();

  const reservedAt = now();
  advance(RESERVATION_MS + 1);
  const recovered = restart();
  assert.deepEqual(recovered.readSettlements(cycle)('ana', 'request', now()), { status: 'held', at: reservedAt });
  assert.equal(recovered.balance(cycle).used, 1);
  const lookup = recovered.readSettlements(cycle);
  assert.deepEqual(lookup('ana', 'request', now()), { status: 'charged', at: now(), credits: 1 });
  assert.deepEqual(lookup('bia', 'interrupted', now()), { status: 'released', at: now(), credits: 0 });
  assert.equal(restart().balance(cycle).used, 1);
});

test('a stale membership cannot settle an audited hold through either path', t => {
  const { wallet, now, advance, receipts } = fixture(t, createSponsorStore);
  const stale = { ...cycle, membershipId: 'prior-membership' };
  assert.equal(wallet.reserve(cycle, 'ana', 'request', undefined, undefined, true), true);
  wallet.settle(stale, 'ana', 'request', true);
  assert.deepEqual(wallet.readSettlements(cycle)('ana', 'request', now()), { status: 'held', at: now() });
  receipts.set('ana', { ...stale, requestId: 'request' });
  advance(RESERVATION_MS + 1);
  assert.equal(wallet.balance(cycle).used, 0);
  assert.deepEqual(wallet.readSettlements(cycle)('ana', 'request', now()), { status: 'released', at: now(), credits: 0 });
});

test('a repeated cycle reservation reuses capacity and cannot replace or reopen a charged hold', t => {
  const { wallet, now, advance } = fixture(t, createSponsorStore);
  const funding = { ...cycle, buddyCredits: 2 };
  const reserve = sponsor => wallet.reserve(sponsor, 'ana', 'request', undefined, undefined, true);
  assert.equal(reserve(funding), true);
  advance(10);
  wallet.settle(funding, 'ana', 'request', false);
  const releasedAt = now();
  advance(10);
  assert.equal(reserve(funding), true);
  const retriedAt = now();
  const lookup = wallet.readSettlements(funding);
  assert.deepEqual(lookup('ana', 'request', releasedAt), { status: 'released', at: releasedAt, credits: 0 });
  assert.deepEqual(lookup('ana', 'request', retriedAt), { status: 'held', at: retriedAt });
  assert.equal(reserve({ ...funding, membershipId: 'another-membership' }), false);
  advance(RESERVATION_MS - 1);
  assert.equal(reserve(funding), true);
  advance(2);
  assert.equal(wallet.balance(funding).available, 1);

  wallet.settle(funding, 'ana', 'request', true);
  assert.equal(reserve(funding), false);
  assert.equal(wallet.balance(funding).used, 1);
  assert.deepEqual(wallet.readSettlements(funding)('ana', 'request', now()), { status: 'charged', at: now(), credits: 1 });
});

test('a shared lot refund preserves only the charged response on that lot', t => {
  const { wallet, now, advance, receipts, restart } = fixture(t, createSharedTopupStore);
  const scope = { source: 'group', scopeId: 'group-fixture', ownerId: 'buyer-fixture' };
  const lot = { orderId: 'lot-fixture', credits: 3, active: true };
  const sponsor = { ...cycle, extra: { scope, orderId: lot.orderId } };
  const alternate = { ...sponsor, extra: { scope, orderId: 'another-lot' } };
  wallet.setGrant(scope, lot);
  wallet.setGrant(scope, { ...lot, orderId: 'another-lot' });
  assert.equal(wallet.reserve(sponsor, 'ana', 'charged-request', true), true);
  assert.equal(wallet.reserve(sponsor, 'ana', 'charged-request', true), true);
  assert.equal(wallet.reserve(alternate, 'ana', 'charged-request', true), false);
  assert.equal(wallet.reserve(sponsor, 'bia', 'released-request', true), true);
  assert.equal(wallet.reserve(alternate, 'caio', 'other-request', true), true);
  receipts.set('ana', { ...sponsor, requestId: 'charged-request' });
  const reservedAt = now();
  advance(20);
  wallet.setGrant(scope, { ...lot, active: false });

  const reopened = restart();
  const lookup = reopened.readSettlements(sponsor);
  assert.deepEqual(lookup('ana', 'charged-request', now()), { status: 'charged', at: now(), credits: 1 });
  assert.deepEqual(lookup('bia', 'released-request', now()), { status: 'released', at: now(), credits: 0 });
  assert.deepEqual(lookup('ana', 'charged-request', reservedAt), { status: 'held', at: reservedAt });
  assert.equal(lookup('caio', 'other-request', now()), null);
  assert.equal(lookup('ana', 'charged-request', now(), alternate), null);
  assert.deepEqual(lookup('caio', 'other-request', now(), alternate), { status: 'held', at: reservedAt });

  reopened.settle(sponsor, 'ana', 'charged-request', true);
  reopened.setGrant(scope, { ...lot, active: false });
  assert.equal(reopened.summary(scope, cycle).used, 1);
  assert.equal(reopened.summary(scope, cycle).available, 2);
  reopened.setGrant(scope, lot);
  assert.equal(reopened.summary(scope, cycle).available, 4);
  assert.equal(reopened.reserve(sponsor, 'ana', 'charged-request', true), false);
});

test('wallet proofs age out on normal writes and leave an opaque key while retained', t => {
  const { wallet, now, advance, dir } = fixture(t, createSponsorStore);
  assert.equal(wallet.reserve(cycle, 'private-member', 'unknown-outside-wallet', undefined, undefined, true), true);
  wallet.settle(cycle, 'private-member', 'unknown-outside-wallet', false);
  const [ownerDir] = fs.readdirSync(dir);
  const file = path.join(dir, ownerDir, `${cycle.startsAt}.enc`);
  const persisted = () => JSON.parse(open(deriveKey('budboost-buddy-sponsor:' + secret),
    fs.readFileSync(file, 'utf8'), `buddy-sponsor:${cycle.ownerId}:${cycle.startsAt}`));
  assert.equal(Object.keys(persisted().settlements).length, 1);
  assert.doesNotMatch(JSON.stringify(persisted().settlements), /private-member|unknown-outside-wallet/);

  advance(30 * DAY);
  assert.deepEqual(wallet.readSettlements(cycle)('private-member', 'unknown-outside-wallet', now()),
    { status: 'released', at: now() - 30 * DAY, credits: 0 });
  advance(1);
  assert.equal(wallet.readSettlements(cycle)('private-member', 'unknown-outside-wallet', now()), null);
  assert.equal(Object.keys(persisted().settlements).length, 1, 'reading the wallet projection does not write');
  assert.equal(wallet.reserve(cycle, 'ana', 'new-request'), true);
  assert.deepEqual(persisted().settlements, {});
  wallet.removeOwner(cycle.ownerId);
  assert.equal(wallet.readSettlements(cycle)('private-member', 'unknown-outside-wallet', now()), null);
  assert.deepEqual(fs.readdirSync(dir), []);
});
