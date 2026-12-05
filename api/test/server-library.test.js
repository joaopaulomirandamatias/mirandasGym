/* The community library end to end against the real server.js in a child process (LIBRARY=on):
   share with a consent, browse, import (the files land in the importer's own folder), report,
   auto-hide, admin approve / hide / restore / remove (which takes importers' copies too), ban,
   unshare, account deletion, the review switch, personal media, the file checks and the budgets.
   Plus the switch being off by default. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';
import * as M from './media-samples.mjs';
import { currentConsent } from '../consent.js';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'http://localhost:8080';
const SECRET = crypto.randomBytes(32).toString('hex');
const mint = uid => {
  const payload = `${uid}:${Date.now() + 86400000}:0`;
  return payload + '.' + crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
};
const USERS = [
  { id: 'u_admin', name: 'Adam', admin: true, owner: true },
  { id: 'u_anna', name: 'Anna' },
  { id: 'u_ben', name: 'Ben' },
  { id: 'u_cleo', name: 'Cleo' },
  { id: 'u_dan', name: 'Dan' },
  { id: 'u_eve', name: 'Eve' },
];
const c = currentConsent('library');
const CONSENT = { v: c.v, hash: c.hash, own: true };

// A JPEG that is only a JFIF header and the scan: what a canvas re-encode writes.
const cleanJpeg = (n = 600) => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0', 'latin1'), Buffer.alloc(9),
  Buffer.from([0xff, 0xda, 0x00, 0x08]), crypto.randomBytes(n), Buffer.from([0xff, 0xd9])
]);
// The same with an Exif block, the kind a phone camera writes with the GPS position in it.
const exifJpeg = () => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]), Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(8),
  Buffer.from([0xff, 0xda, 0x00, 0x08]), crypto.randomBytes(200), Buffer.from([0xff, 0xd9])
]);
const ref = (bytes, mime, kind, extra = {}) => ({ kind, hash: M.sha(bytes), mime, size: bytes.length, width: 256, height: 256, ...extra });

async function start(t, env = {}, { acceptedUsers = USERS.map(user => user.id) } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-library-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users: USERS.map(u => ({ ...u, created: new Date().toISOString() })), creds: [], subs: [], invites: [] }));
  const h = { log: '', dataDir };
  let child;
  async function listen() {
    child = spawn(process.execPath, ['server.js'], {
      cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN, RP_ID: 'localhost', MEDIA_MIN_FREE_MB: '1', LIBRARY: 'on', ...env }
    });
    child.stdout.on('data', d => h.log += d);
    child.stderr.on('data', d => h.log += d);
    const port = await boundPort(child, () => h.log);
    h.api = `http://127.0.0.1:${port}`;
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'close');
    child.kill('SIGKILL');
    await closed;
  }
  t.after(async () => { await stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  await listen();
  h.call = async (who, method, p, body, headers = {}) => {
    const r = await fetch(h.api + p, {
      method, headers: { 'Content-Type': 'application/json', ...(who ? { Cookie: `gymsid=${mint(who)}` } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  };
  h.put = (who, bytes, declare) => fetch(`${h.api}/api/media/${M.sha(bytes)}`, { method: 'PUT', headers: { Cookie: `gymsid=${mint(who)}`, 'Content-Type': declare }, body: bytes });
  h.raw = (who, p) => fetch(h.api + p, { headers: { Cookie: `gymsid=${mint(who)}` } });
  h.share = (who, body) => h.call(who, 'POST', '/api/shared', { consent: CONSENT, lang: 'en', ...body });
  h.restart = async (beforeStart) => { await stop(); beforeStart?.(); await listen(); };
  if (acceptedUsers.length) {
    const { body } = await h.call(acceptedUsers[0], 'GET', '/api/community-rules');
    const { v, hash } = body.rules;
    for (const who of acceptedUsers) {
      const result = await h.call(who, 'POST', '/api/community-rules', { accepted: true, v, hash });
      assert.equal(result.status, 200);
    }
  }
  return h;
}

test('off by default: no config block, every route 404 sharing-off', async t => {
  const h = await start(t, { LIBRARY: '' });
  assert.equal((await h.call('u_anna', 'GET', '/api/config')).body.shared, undefined);
  const r = await h.call('u_anna', 'GET', '/api/shared');
  assert.equal(r.status, 404);
  assert.equal(r.body.code, 'sharing-off');
  assert.equal((await h.share('u_anna', { type: 'tip', payload: { exId: '0001', text: 'hi' } })).body.code, 'sharing-off');
});

test('publication rules require an explicit current acceptance and persist per account', async t => {
  const h = await start(t, {}, { acceptedUsers: [] });
  const pathToRules = '/api/community-rules';
  const read = (who, headers) => h.call(who, 'GET', pathToRules, undefined, headers);
  const accept = (who, body) => h.call(who, 'POST', pathToRules, body);
  const first = await read('u_anna');
  const { rules } = first.body;
  assert.deepEqual(first.body, { accepted: false, rules });
  assert.match(rules.hash, /^[a-f0-9]{64}$/);
  assert.match(rules.text, /assédio|Assédio/);
  const receipt = { accepted: true, v: rules.v, hash: rules.hash };
  assert.equal((await read(null)).status, 401);
  assert.equal((await accept(null, receipt)).status, 401);
  for (const body of [{ ...receipt, accepted: false }, { ...receipt, userId: 'u_ben' }, { ...receipt, hash: 'bad' }]) {
    assert.equal((await accept('u_anna', body)).body.code, 'community-rules-invalid');
  }
  const outdated = await accept('u_anna', { ...receipt, v: rules.v - 1 });
  assert.equal(outdated.status, 409);
  assert.equal(outdated.body.code, 'community-rules-changed');
  assert.deepEqual(outdated.body.rules, rules);

  const tip = { type: 'tip', payload: { exId: '0001', text: 'Respire antes da série.' } };
  const refusal = await h.share('u_anna', { ...tip, communityRules: receipt });
  assert.equal(refusal.status, 403);
  assert.equal(refusal.body.code, 'community-rules-required');
  assert.deepEqual(refusal.body.rules, rules);
  assert.match(refusal.body.error, /Desafios no site do BudBoost/);

  const results = await Promise.all([accept('u_anna', receipt), accept('u_anna', receipt)]);
  const accepted = results[0].body;
  assert.ok(Number.isSafeInteger(accepted.acceptedAt));
  for (const result of results) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { accepted: true, rules, acceptedAt: accepted.acceptedAt });
  }
  assert.equal((await read('u_ben')).body.accepted, false);
  const stored = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).users.find(row => row.id === 'u_anna');
  assert.deepEqual(stored.communityRules, { v: rules.v, hash: rules.hash, acceptedAt: accepted.acceptedAt });
  await h.restart();
  assert.deepEqual((await read(null, { Authorization: `Bearer ${mint('u_anna')}` })).body, accepted);
  assert.equal((await h.call('u_anna', 'POST', '/api/shared', tip)).body.code, 'consent-own');
  const item = await h.share('u_anna', tip);
  assert.equal(item.status, 201);
  const itemPath = `/api/shared/${item.body.id}`;
  const edit = { rev: item.body.item.rev, title: 'Uma boa pausa' };
  assert.equal((await h.call('u_ben', 'PATCH', itemPath, edit)).body.code, 'not-owner');
  await h.restart(() => {
    const file = path.join(h.dataDir, 'db.json');
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    db.users.find(row => row.id === 'u_anna').communityRules.hash = '0'.repeat(64);
    fs.writeFileSync(file, JSON.stringify(db));
  });
  assert.deepEqual((await read('u_anna')).body, { accepted: false, rules });
  assert.equal((await h.call('u_anna', 'PATCH', itemPath, edit)).body.code, 'community-rules-required');
  assert.equal((await h.call('u_ben', 'GET', itemPath)).status, 200);
  assert.equal((await h.call('u_anna', 'DELETE', itemPath)).body.status, 'withdrawn');
});

test('challenge publication rules cover new content and preserve moderation and participation', async t => {
  const h = await start(t, { GROUP_CHALLENGES: '1' }, { acceptedUsers: ['u_admin', 'u_anna', 'u_ben'] });
  const route = (who, method, tail = '', body) => h.call(who, method, `/api/challenges${tail}`, body);
  const day = offset => new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
  const draft = { title: 'Desafio para a turma', rules: 'Registre o treino de hoje.', startDate: day(-1), endDate: day(1),
    timeZone: 'UTC', collectiveGoalDays: 1, teamNames: ['Coral', 'Marinho'] };
  const refuse = async (promise) => {
    const result = await promise;
    assert.equal(result.status, 403);
    assert.equal(result.body.code, 'community-rules-required');
  };
  await refuse(route('u_cleo', 'POST', '', { ...draft, accepted: true }));
  const created = await route('u_admin', 'POST', '', draft);
  assert.equal(created.status, 201);
  const { challenge: { id }, invite: { code } } = created.body;
  assert.equal((await route('u_cleo', 'POST', '/preview', { code })).status, 200);
  for (const who of ['u_anna', 'u_ben', 'u_cleo']) assert.equal((await route(who, 'POST', '/join', { code })).status, 200);
  const photo = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4n20KAAQMAaBY5vjjAAAAAElFTkSuQmCC';
  const checkin = { id, photo, shareWithGroup: false };
  await refuse(route('u_cleo', 'POST', '/checkin', checkin));
  assert.equal((await route('u_dan', 'POST', '/checkin', checkin)).status, 404);
  const shared = await route('u_anna', 'POST', '/checkin', { ...checkin, shareWithGroup: true });
  const own = await route('u_ben', 'POST', '/checkin', checkin);
  assert.equal(shared.status, 201);
  assert.equal(own.status, 201);
  const sharedId = shared.body.checkin.id, privateId = own.body.checkin.id;
  const review = checkinId => route('u_admin', 'POST', '/review', { id, checkinId, status: 'approved' });
  assert.equal((await review(sharedId)).status, 200);
  const root = await route('u_ben', 'POST', '/comment', { id, checkinId: sharedId, text: 'Bom treino!' });
  assert.equal(root.status, 201);
  const achievement = { id, achievement: 'collective-goal' };
  const mural = await route('u_admin', 'POST', '/achievements', achievement);
  assert.equal(mural.status, 200);
  const publication = mural.body.item.id;

  await h.restart(() => {
    const file = path.join(h.dataDir, 'db.json');
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const row of db.users) if (row.communityRules) row.communityRules.v--;
    fs.writeFileSync(file, JSON.stringify(db));
  });
  const detail = await route('u_ben', 'GET', `/detail?id=${id}`);
  const teamId = detail.body.teamRanking[0].team.id;
  await refuse(route('u_admin', 'PATCH', '/teams', { id, operation: 'create', name: 'Roxo' }));
  await refuse(route('u_admin', 'PATCH', '/teams', { id, operation: 'rename', teamId, name: 'Roxo' }));
  assert.equal((await route('u_ben', 'PATCH', '/teams', { id, operation: 'rename', teamId, name: 'Roxo' })).body.code, 'organizer-required');
  assert.equal((await route('u_admin', 'PATCH', '/teams', { id, operation: 'assign', teamId, userId: 'u_anna' })).status, 200);
  assert.equal((await review(privateId)).status, 200);
  await refuse(route('u_ben', 'PATCH', '/audience', { id, checkinId: privateId, shareWithGroup: true }));
  await refuse(route('u_cleo', 'POST', '/comment', { id, checkinId: sharedId, text: 'Boa!' }));
  await refuse(route('u_cleo', 'POST', '/comment', { id, checkinId: sharedId, text: 'Até amanhã!', parentId: root.body.comment.id, requestId: 'fixture-reply' }));
  await refuse(route('u_cleo', 'POST', '/achievements', achievement));
  await refuse(route('u_cleo', 'POST', '/alerts/share', achievement));
  assert.equal((await route('u_cleo', 'POST', '/reaction', { id, checkinId: sharedId, reaction: 'cheer' })).status, 200);
  assert.equal((await route('u_cleo', 'POST', '/report', { id, checkinId: sharedId, reason: 'spam' })).status, 200);
  const reports = await route('u_admin', 'GET', `/reports?id=${id}`);
  assert.equal((await route('u_admin', 'POST', '/moderate', { id, reportId: reports.body.reports[0].id, action: 'dismiss' })).status, 200);
  assert.equal((await route('u_anna', 'PATCH', '/audience', { id, checkinId: sharedId, shareWithGroup: false })).status, 200);
  assert.equal((await route('u_admin', 'DELETE', `/achievements?id=${id}&publicationId=${publication}`)).status, 200);
  assert.equal((await route('u_cleo', 'POST', '/relationship', { id, userId: 'u_anna', operation: 'block' })).status, 200);
  assert.equal((await h.call('u_cleo', 'GET', '/api/data')).status, 200);
  assert.equal((await route('u_ben', 'POST', '/withdraw', { id, checkinId: privateId })).status, 200);
  assert.equal((await route('u_cleo', 'POST', '/leave', { id })).status, 200);
});

test('the whole road: share, browse, import, report, auto-hide, admin remove, unshare', async t => {
  const h = await start(t);
  const { call } = h;
  // Config tells a session what this server shares, and the consent to show.
  const cfg = (await call('u_anna', 'GET', '/api/config')).body.shared;
  assert.ok(cfg.types.includes('sound') && !cfg.types.includes('photo'));
  assert.equal(cfg.consent.hash, c.hash);
  assert.equal(cfg.limits.videoMB, 25);
  assert.equal((await call(null, 'GET', '/api/config')).body.shared, undefined, 'not before signing in');

  // Consent: the tick, then the current text.
  const sound = M.wav(22050);
  const soundRef = ref(sound, 'audio/wav', 'audio', { width: 1, height: 1, dur: 1 });
  const body = { type: 'sound', src: 'sound:s1', title: 'Gong', desc: 'A big gong for the end of a rest.', payload: { name: 'Gong', m: soundRef } };
  assert.equal((await h.call('u_anna', 'POST', '/api/shared', { ...body, consent: { v: c.v, hash: c.hash } })).body.code, 'consent-own');
  const stale = await h.call('u_anna', 'POST', '/api/shared', { ...body, consent: { v: c.v, hash: 'x'.repeat(64), own: true } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'consent-outdated');
  assert.equal(stale.body.consent.hash, c.hash);

  // The file has to be uploaded first.
  const missing = await h.share('u_anna', body);
  assert.equal(missing.status, 409);
  assert.deepEqual(missing.body.missing, [soundRef.hash]);
  assert.equal((await h.put('u_anna', sound, 'audio/wav')).status, 201);
  const shared = await h.share('u_anna', body);
  assert.equal(shared.status, 201, JSON.stringify(shared.body));
  const id = shared.body.id;
  assert.match(id, /^s_[a-z2-7]{16}$/);
  assert.equal(shared.body.status, 'live');
  assert.equal(shared.body.item.by.name, 'Anna');
  assert.ok(fs.existsSync(path.join(h.dataDir, 'shared', 'media', soundRef.hash + '.wav')), 'copied into the shared folder');
  const log = (await call('u_anna', 'GET', '/api/admin/audit')).status;
  assert.equal(log, 403, 'Anna is no admin');

  // Browse: Ben sees it with Anna's name and the date, finds it by a word, opens it.
  const list = await call('u_ben', 'GET', '/api/shared?type=sound&sort=new');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  const card = list.body.items[0];
  assert.equal(card.by.name, 'Anna');
  assert.ok(card.at > 0);
  assert.equal(card.mine, undefined);
  assert.equal(card.src, undefined, 'only the owner learns which of hers it is');
  assert.equal((await call('u_anna', 'GET', '/api/shared?mine=1')).body.items[0].src, 'sound:s1');
  assert.equal(card.importers, undefined, 'never sent');
  assert.equal(card.reports, undefined, 'never sent');
  assert.equal((await call('u_ben', 'GET', '/api/shared?q=gong')).body.items.length, 1);
  assert.equal((await call('u_ben', 'GET', '/api/shared?q=trumpet')).body.items.length, 0);
  assert.equal((await call('u_ben', 'GET', `/api/shared/${id}`)).body.item.payload.name, 'Gong');
  const preview = await h.raw('u_ben', `/api/shared/media/${soundRef.hash}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Buffer.from(await preview.arrayBuffer()).length, sound.length);

  // Import: a copy, the file in Ben's own folder, the origin frozen with Anna's name.
  assert.equal((await h.raw('u_ben', `/api/media/${soundRef.hash}`)).status, 404, 'not Ben\'s yet');
  const imp = await call('u_ben', 'POST', `/api/shared/${id}/import`, {});
  assert.equal(imp.status, 200);
  assert.equal(imp.body.origin.kind, 'library');
  assert.equal(imp.body.origin.by, 'Anna');
  assert.equal(imp.body.origin.id, id);
  assert.equal(imp.body.origin.server, ORIGIN);
  assert.deepEqual(imp.body.media, [soundRef.hash]);
  assert.equal((await h.raw('u_ben', `/api/media/${soundRef.hash}`)).status, 200, 'now Ben\'s own');
  await call('u_ben', 'POST', `/api/shared/${id}/import`, {});
  assert.equal((await call('u_cleo', 'GET', `/api/shared/${id}`)).body.item.stats.imports, 1, 'once per person');
  await call('u_cleo', 'POST', `/api/shared/${id}/import`, {});
  assert.equal((await call('u_cleo', 'GET', '/api/shared?sort=popular')).body.items[0].stats.imports, 2);

  // Report: never your own, once per person, a reason from the list.
  assert.equal((await call('u_anna', 'POST', `/api/shared/${id}/report`, { reason: 'spam' })).body.code, 'own-item');
  assert.equal((await call('u_ben', 'POST', `/api/shared/${id}/report`, { reason: 'nope' })).body.code, 'bad-reason');
  assert.equal((await call('u_ben', 'POST', `/api/shared/${id}/report`, { reason: 'spam', note: 'Too loud' })).body.status, 'live');
  assert.equal((await call('u_ben', 'POST', `/api/shared/${id}/report`, { reason: 'spam' })).body.code, 'already-reported');
  assert.equal((await call('u_cleo', 'POST', `/api/shared/${id}/report`, { reason: 'offensive' })).body.status, 'live');
  // The third person: out of sight until an admin decides.
  assert.equal((await call('u_dan', 'POST', `/api/shared/${id}/report`, { reason: 'other' })).body.status, 'pending');
  assert.equal((await call('u_eve', 'GET', '/api/shared')).body.items.length, 0, 'gone from the list');
  assert.equal((await call('u_eve', 'POST', `/api/shared/${id}/import`, {})).status, 404, 'no new imports');
  assert.equal((await call('u_anna', 'GET', '/api/shared?mine=1')).body.items[0].status, 'pending', 'the owner still sees it');

  // The admin's list has the reports, with names; approve brings it back and resets the count.
  const mod = await call('u_admin', 'GET', '/api/admin/shared?reported=1');
  assert.equal(mod.status, 200);
  assert.equal(mod.body.counts.pending, 1);
  assert.deepEqual(mod.body.items[0].reports.map(r => r.by).sort(), ['Ben', 'Cleo', 'Dan']);
  assert.equal(mod.body.items[0].owner.name, 'Anna');
  assert.equal(mod.body.items[0].importers, 2);
  assert.equal((await call('u_ben', 'GET', '/api/admin/shared')).status, 403, 'not for everyone');
  assert.equal((await call('u_admin', 'POST', `/api/admin/shared/${id}`, { action: 'approve' })).body.code, 'reason-needed');
  assert.equal((await call('u_admin', 'POST', `/api/admin/shared/${id}`, { action: 'approve', reason: 'just a loud gong' })).body.status, 'live');
  assert.equal((await call('u_eve', 'GET', '/api/shared')).body.items.length, 1);
  assert.equal((await call('u_admin', 'POST', `/api/admin/shared/${id}`, { action: 'hide', reason: 'checking' })).body.status, 'hidden');
  assert.equal((await call('u_eve', 'GET', '/api/shared')).body.items.length, 0);
  assert.equal((await call('u_admin', 'POST', `/api/admin/shared/${id}`, { action: 'restore', reason: 'fine' })).body.status, 'live');

  // A licence report hides it with one voice.
  assert.equal((await call('u_eve', 'POST', `/api/shared/${id}/report`, { reason: 'licensed', note: 'This is from a film' })).body.status, 'pending');

  // Remove: the files leave the shared folder and the importers' folders, the hash is blocked.
  const rm = await call('u_admin', 'POST', `/api/admin/shared/${id}`, { action: 'remove', reason: 'licensed audio' });
  assert.equal(rm.body.status, 'removed');
  assert.equal(rm.body.copiesRemoved, 2);
  assert.equal((await h.raw('u_ben', `/api/media/${soundRef.hash}`)).status, 404, 'Ben\'s copy is gone');
  assert.equal((await h.raw('u_cleo', `/api/media/${soundRef.hash}`)).status, 404, 'and Cleo\'s');
  assert.equal((await h.raw('u_anna', `/api/shared/media/${soundRef.hash}`)).status, 404);
  assert.ok(!fs.existsSync(path.join(h.dataDir, 'shared', 'media', soundRef.hash + '.wav')));
  const again = await h.share('u_anna', { ...body, title: 'Gong again' });
  assert.equal(again.status, 422);
  assert.equal(again.body.code, 'media-blocked');
  // Every step is in the activity log.
  const evs = (await call('u_admin', 'GET', '/api/admin/audit')).body.events.map(e => e.ev);
  for (const ev of ['shared.publish', 'shared.report', 'shared.autohide', 'shared.approve', 'shared.hide', 'shared.restore', 'shared.remove']) assert.ok(evs.includes(ev), ev);

  // Unshare: a tip Ben imported stays his after Anna withdraws it; nobody new gets it.
  const tip = await h.share('u_anna', { type: 'tip', title: 'Squat tip', payload: { exId: '0001', exName: 'Squat', text: 'Knees out, chest up.' } });
  assert.equal(tip.status, 201);
  assert.equal((await call('u_ben', 'GET', '/api/shared?ex=0001')).body.items.length, 1, 'tips about one exercise');
  assert.equal((await call('u_ben', 'GET', '/api/shared?ex=0002')).body.items.length, 0);
  const tipImp = await call('u_ben', 'POST', `/api/shared/${tip.body.id}/import`, {});
  assert.equal(tipImp.body.payload.text, 'Knees out, chest up.');
  assert.equal((await call('u_ben', 'DELETE', `/api/shared/${tip.body.id}`)).body.code, 'not-owner');
  assert.equal((await call('u_anna', 'DELETE', `/api/shared/${tip.body.id}`)).body.status, 'withdrawn');
  assert.equal((await call('u_cleo', 'GET', '/api/shared?type=tip')).body.items.length, 0);
  assert.equal((await call('u_cleo', 'POST', `/api/shared/${tip.body.id}/import`, {})).status, 404);
  assert.equal((await call('u_anna', 'GET', '/api/shared?mine=1&type=tip')).body.items[0].status, 'withdrawn');
  const annaLog = (await call('u_anna', 'GET', '/api/sharing/log')).status;
  assert.ok(annaLog === 404 || annaLog === 200);
});

test('a new version, If-Match, and the owner alone may change it', async t => {
  const h = await start(t);
  const s = await h.share('u_anna', { type: 'measures', title: 'Bodybuilding points', payload: { fields: [{ name: 'Calf', unit: 'cm' }] } });
  const id = s.body.id;
  assert.equal((await h.call('u_ben', 'PATCH', `/api/shared/${id}`, { rev: 1, title: 'Mine now' })).body.code, 'not-owner');
  assert.equal((await h.call('u_anna', 'PATCH', `/api/shared/${id}`, { title: 'Old' }, { 'If-Match': '7' })).status, 412);
  const up = await h.call('u_anna', 'PATCH', `/api/shared/${id}`, { payload: { fields: [{ name: 'Calf', unit: 'cm' }, { name: 'Neck', unit: 'cm' }] } }, { 'If-Match': '1' });
  assert.equal(up.status, 200);
  assert.equal(up.body.version, 2);
  assert.equal(up.body.rev, 2);
  assert.equal((await h.call('u_ben', 'GET', `/api/shared/${id}`)).body.item.payload.fields.length, 2);
});

test('the files: metadata, WebM, size caps, a type that does not fit, the profile picture', async t => {
  const h = await start(t);
  const dirty = exifJpeg();
  await h.put('u_anna', dirty, 'image/jpeg');
  const r = await h.share('u_anna', { type: 'exercise', payload: { ex: { n: 'Cable thing', eq: 'cable' }, media: ref(dirty, 'image/jpeg', 'image') } });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'media-metadata');

  // A 1:1 copy of a built-in catalogue picture: blocked by its hash, whatever it is called.
  const stillDir = path.join(API, '..', 'catalogue', 'media', 'still');
  const first = fs.existsSync(stillDir) ? fs.readdirSync(stillDir).find(n => n.endsWith('.webp')) : null;
  if (first) {
    const bytes = fs.readFileSync(path.join(stillDir, first));
    assert.equal((await h.put('u_anna', bytes, 'image/webp')).status, 201);
    const lic = await h.share('u_anna', { type: 'exercise', payload: { ex: { n: 'My squat' }, media: ref(bytes, 'image/webp', 'image') } });
    assert.equal(lic.status, 422);
    assert.equal(lic.body.code, 'media-blocked');
    assert.match(lic.body.error, /licensed/);
  }

  const webm = M.ebml('webm', 600);
  await h.put('u_anna', webm, 'video/webm');
  assert.equal((await h.share('u_anna', { type: 'exercise', payload: { ex: { n: 'Clip' }, media: ref(webm, 'video/webm', 'video') } })).body.code, 'media-webm');

  const tagged = Buffer.concat([M.wav(2205), Buffer.from('LIST\x08\0\0\0INFOtest', 'latin1')]);
  tagged.writeUInt32LE(tagged.length - 8, 4);
  await h.put('u_anna', tagged, 'audio/wav');
  assert.equal((await h.share('u_anna', { type: 'sound', payload: { name: 'Tagged', m: ref(tagged, 'audio/wav', 'audio', { width: 1, height: 1 }) } })).body.code, 'media-metadata');

  const long = M.wav(22050 * 40);
  await h.put('u_anna', long, 'audio/wav');
  assert.equal((await h.share('u_anna', { type: 'sound', payload: { name: 'Long', m: ref(long, 'audio/wav', 'audio', { width: 1, height: 1 }) } })).body.code, 'media-too-long');

  const pic = cleanJpeg(40 * 1024);
  await h.put('u_anna', pic, 'image/jpeg');
  assert.equal((await h.share('u_anna', { type: 'avatar', payload: { m: ref(pic, 'image/jpeg', 'image') } })).body.code, 'media-too-large', 'a profile picture is 32 KB');
  assert.equal((await h.share('u_anna', { type: 'sound', payload: { name: 'x', m: ref(pic, 'image/jpeg', 'image') } })).body.code, 'bad-payload');

  const face = cleanJpeg(8000);
  await h.put('u_anna', face, 'image/jpeg');
  const av = await h.share('u_anna', { type: 'avatar', payload: { m: ref(face, 'image/jpeg', 'image') } });
  assert.equal(av.status, 201, JSON.stringify(av.body));
  // The picture is next to her name from now on.
  const tip = await h.share('u_anna', { type: 'tip', payload: { exId: '0001', text: 'Breathe.' } });
  assert.equal(tip.body.item.by.avatar, M.sha(face));
  const still = cleanJpeg(3000);
  await h.put('u_anna', still, 'image/jpeg');
  const ex = await h.share('u_anna', { type: 'exercise', title: 'Banded walk', payload: { ex: { n: 'Banded walk', id: '0042', url: 'javascript:alert(1)', _ts: 5 }, media: ref(still, 'image/jpeg', 'image') } });
  assert.equal(ex.status, 201, JSON.stringify(ex.body));
  assert.equal(ex.body.item.payload.ex.id, undefined, 'never a catalogue id');
  assert.equal(ex.body.item.payload.ex.url, undefined, 'only http(s) links');
});

test('SHARE_REVIEW=on: an admin approves first; personal media need their own switch', async t => {
  const h = await start(t, { SHARE_REVIEW: 'on' });
  const s = await h.share('u_anna', { type: 'look', title: 'Purple rain', payload: { flame: { v: 'bolt', c: '#bf5af2' }, accent: 'purple' } });
  assert.equal(s.body.status, 'pending');
  assert.equal((await h.call('u_ben', 'GET', '/api/shared')).body.items.length, 0);
  assert.equal((await h.call('u_admin', 'GET', '/api/admin/shared?status=pending')).body.items.length, 1);
  await h.call('u_admin', 'POST', `/api/admin/shared/${s.body.id}`, { action: 'approve', reason: 'nice' });
  assert.equal((await h.call('u_ben', 'GET', '/api/shared')).body.items.length, 1);
  assert.equal((await h.share('u_anna', { type: 'photo', payload: { media: [] } })).body.code, 'type-off');
});

test('SHARE_PERSONAL_MEDIA=on: photos are possible, and always reviewed', async t => {
  const h = await start(t, { SHARE_PERSONAL_MEDIA: 'on' });
  assert.ok((await h.call('u_anna', 'GET', '/api/config')).body.shared.types.includes('progress'));
  const pic = cleanJpeg(5000);
  await h.put('u_anna', pic, 'image/jpeg');
  const s = await h.share('u_anna', { type: 'progress', payload: { media: [ref(pic, 'image/jpeg', 'image')], caption: 'Week 12' } });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal(s.body.status, 'pending');
  await h.call('u_admin', 'POST', `/api/admin/shared/${s.body.id}`, { action: 'approve', reason: 'fine' });
  assert.equal((await h.call('u_ben', 'POST', `/api/shared/${s.body.id}/import`, {})).body.code, 'not-importable', 'only to look at');
  const local = await h.share('u_anna', { type: 'formvideo', payload: { media: [ref(pic, 'image/jpeg', 'image', { local: true })] } });
  assert.equal(local.status, 422);
});

test('a ban pauses sharing and hides what was live; the unban brings back exactly that', async t => {
  const h = await start(t);
  const a = await h.share('u_anna', { type: 'tip', payload: { exId: '0001', text: 'One' } });
  const b = await h.share('u_anna', { type: 'tip', payload: { exId: '0002', text: 'Two' } });
  await h.call('u_admin', 'POST', `/api/admin/shared/${b.body.id}`, { action: 'hide', reason: 'off topic' });
  assert.equal((await h.call('u_admin', 'POST', '/api/admin/users/u_anna/sharing', { banned: true })).body.code, 'reason-needed');
  const ban = await h.call('u_admin', 'POST', '/api/admin/users/u_anna/sharing', { banned: true, reason: 'spam wave' });
  assert.equal(ban.body.items, 1);
  assert.equal((await h.share('u_anna', { type: 'tip', payload: { exId: '0003', text: 'Three' } })).body.code, 'banned');
  assert.equal((await h.call('u_anna', 'PATCH', `/api/shared/${a.body.id}`, { rev: a.body.item.rev, title: 'x' })).body.code, 'banned');
  assert.equal((await h.call('u_ben', 'GET', '/api/shared')).body.items.length, 0);
  assert.equal((await h.call('u_ben', 'POST', '/api/admin/users/u_anna/sharing', { banned: false })).status, 403);
  await h.call('u_admin', 'POST', '/api/admin/users/u_anna/sharing', { banned: false });
  const back = (await h.call('u_ben', 'GET', '/api/shared')).body.items;
  assert.deepEqual(back.map(i => i.id), [a.body.id], 'the one an admin hid stays hidden');
});

test('a ban and unban never publish an item that was waiting for review or auto-hidden', async t => {
  const h = await start(t, { SHARE_REVIEW: 'on' });
  const waiting = await h.share('u_anna', { type: 'tip', payload: { exId: '0001', text: 'Waiting' } });
  const reported = await h.share('u_anna', { type: 'tip', payload: { exId: '0002', text: 'Reported' } });
  await h.call('u_admin', 'POST', `/api/admin/shared/${reported.body.id}`, { action: 'approve', reason: 'fine' });
  assert.equal((await h.call('u_ben', 'POST', `/api/shared/${reported.body.id}/report`, { reason: 'licensed' })).body.status, 'pending');
  const ban = await h.call('u_admin', 'POST', '/api/admin/users/u_anna/sharing', { banned: true, reason: 'spam wave' });
  assert.equal(ban.body.items, 0, 'nothing of hers was live');
  await h.call('u_admin', 'POST', '/api/admin/users/u_anna/sharing', { banned: false });
  assert.equal((await h.call('u_ben', 'GET', '/api/shared')).body.items.length, 0);
  assert.equal((await h.call('u_ben', 'GET', `/api/shared/${waiting.body.id}`)).status, 404);
  const items = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'shared', 'items.json'), 'utf8')).items;
  assert.equal(items.find(i => i.id === waiting.body.id).status, 'pending', 'still waiting for review');
  assert.equal(items.find(i => i.id === reported.body.id).mod.action, 'auto-hide', 'the reports still count');
});

test('account deletion withdraws everything; an importer keeps the copy', async t => {
  const h = await start(t);
  const sound = M.wav(4410);
  await h.put('u_dan', sound, 'audio/wav');
  const s = await h.share('u_dan', { type: 'sound', payload: { name: 'Beep', m: ref(sound, 'audio/wav', 'audio', { width: 1, height: 1 }) } });
  await h.call('u_ben', 'POST', `/api/shared/${s.body.id}/import`, {});
  const del = await h.call('u_admin', 'POST', '/api/admin/user/delete', { id: 'u_dan' });
  assert.equal(del.status, 200);
  assert.equal((await h.call('u_cleo', 'GET', '/api/shared')).body.items.length, 0);
  assert.equal((await h.raw('u_ben', `/api/media/${M.sha(sound)}`)).status, 200, 'Ben\'s copy stays');
  // What Dan shared leaves the server now, not after the withdraw grace: the file and his words.
  assert.ok(!fs.existsSync(path.join(h.dataDir, 'shared', 'media', M.sha(sound) + '.wav')), 'the shared file is gone');
  const items = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'shared', 'items.json'), 'utf8')).items;
  const row = items.find(i => i.id === s.body.id);
  assert.equal(row.status, 'withdrawn');
  assert.deepEqual([row.title, row.payload], ['', {}]);
  assert.ok(!JSON.stringify(items).includes('Beep'));
  // An admin can still remove it: the bytes are blocked and Ben's copy goes.
  const rm = await h.call('u_admin', 'POST', `/api/admin/shared/${s.body.id}`, { action: 'remove', reason: 'licensed music' });
  assert.equal(rm.status, 200, JSON.stringify(rm.body));
  assert.equal(rm.body.copiesRemoved, 1);
  assert.equal((await h.raw('u_ben', `/api/media/${M.sha(sound)}`)).status, 404);
});

test('an admin removal takes the copy an import made, never the importer\'s own upload of the same file', async t => {
  const h = await start(t);
  const sound = M.wav(4410);
  for (const who of ['u_dan', 'u_ben']) await h.put(who, sound, 'audio/wav');
  const s = await h.share('u_dan', { type: 'sound', payload: { name: 'Beep', m: ref(sound, 'audio/wav', 'audio', { width: 1, height: 1 }) } });
  // Ben had these bytes before he imported (his own upload); Cleo did not.
  assert.equal((await h.call('u_ben', 'POST', `/api/shared/${s.body.id}/import`, {})).status, 200);
  assert.equal((await h.call('u_cleo', 'POST', `/api/shared/${s.body.id}/import`, {})).status, 200);
  const rm = await h.call('u_admin', 'POST', `/api/admin/shared/${s.body.id}`, { action: 'remove', reason: 'licensed music' });
  assert.equal(rm.status, 200, JSON.stringify(rm.body));
  assert.equal(rm.body.copiesRemoved, 1, 'only Cleo\'s copy');
  assert.equal((await h.raw('u_cleo', `/api/media/${M.sha(sound)}`)).status, 404);
  assert.equal((await h.raw('u_ben', `/api/media/${M.sha(sound)}`)).status, 200, 'Ben\'s own upload stays');
});

test('a new version that names a file the importer already had: an admin removal leaves it too', async t => {
  const h = await start(t);
  const v1 = M.wav(4410), v2 = M.wav(8820);
  await h.put('u_dan', v1, 'audio/wav');
  await h.put('u_ben', v2, 'audio/wav');
  const s = await h.share('u_dan', { type: 'sound', payload: { name: 'Beep', m: ref(v1, 'audio/wav', 'audio', { width: 1, height: 1 }) } });
  assert.equal((await h.call('u_ben', 'POST', `/api/shared/${s.body.id}/import`, {})).status, 200);
  // Dan's v2 uses bytes Ben uploaded himself. Ben takes v2 too; Cleo only takes v2.
  await h.put('u_dan', v2, 'audio/wav');
  const up = await h.call('u_dan', 'PATCH', `/api/shared/${s.body.id}`, { rev: s.body.item.rev, payload: { name: 'Beep', m: ref(v2, 'audio/wav', 'audio', { width: 1, height: 1 }) } });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal((await h.call('u_ben', 'POST', `/api/shared/${s.body.id}/import`, {})).status, 200);
  assert.equal((await h.call('u_cleo', 'POST', `/api/shared/${s.body.id}/import`, {})).status, 200);
  const rm = await h.call('u_admin', 'POST', `/api/admin/shared/${s.body.id}`, { action: 'remove', reason: 'licensed music' });
  assert.equal(rm.status, 200, JSON.stringify(rm.body));
  assert.equal(rm.body.copiesRemoved, 1, 'only Cleo\'s copy');
  assert.equal((await h.raw('u_cleo', `/api/media/${M.sha(v2)}`)).status, 404);
  assert.equal((await h.raw('u_ben', `/api/media/${M.sha(v2)}`)).status, 200, 'Ben\'s own upload stays');
});

test('an import that fails halfway still counts the file it copied: a retry and an admin removal take it', async t => {
  // A 25 KB quota: Ben's filler and the first photo fit, the second does not.
  const h = await start(t, { MEDIA_QUOTA_MB: '0.0244140625' });
  const a = M.jpeg(9000), b = M.jpeg(9001), filler = M.jpeg(9002);
  for (const x of [a, b]) await h.put('u_dan', x, 'image/jpeg');
  await h.put('u_ben', filler, 'image/jpeg');
  const s = await h.share('u_dan', { type: 'exercise', payload: { ex: { n: 'Two photos' }, media: ref(a, 'image/jpeg', 'image', { poster: { hash: M.sha(b), mime: 'image/jpeg', size: b.length, width: 256, height: 256 } }) } });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  const imp = () => h.call('u_ben', 'POST', `/api/shared/${s.body.id}/import`, {});
  assert.equal((await imp()).body.code, 'media-quota');
  // Ben keeps the first photo, lets the filler go and tries again.
  const state = { unit: 'kg', routines: [], workouts: [], customEx: [{ id: 'cx0', n: 'Two photos', bp: 'back', custom: true, media: { ...ref(a, 'image/jpeg', 'image'), at: 1 } }] };
  const put = await h.call('u_ben', 'PUT', '/api/data', { state });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal((await h.call('u_ben', 'POST', '/api/media/sweep', {})).status, 200);
  assert.equal((await imp()).status, 200);
  const rm = await h.call('u_admin', 'POST', `/api/admin/shared/${s.body.id}`, { action: 'remove', reason: 'licensed' });
  assert.equal(rm.body.copiesRemoved, 2, 'both files were copied by the import');
  assert.equal((await h.raw('u_ben', `/api/media/${M.sha(a)}`)).status, 404);
});

test('account deletion keeps a file someone else shared too', async t => {
  const h = await start(t);
  const sound = M.wav(4410);
  for (const who of ['u_dan', 'u_eve']) await h.put(who, sound, 'audio/wav');
  const body = { type: 'sound', payload: { name: 'Beep', m: ref(sound, 'audio/wav', 'audio', { width: 1, height: 1 }) } };
  await h.share('u_dan', body);
  const e = await h.share('u_eve', body);
  assert.equal((await h.call('u_admin', 'POST', '/api/admin/user/delete', { id: 'u_dan' })).status, 200);
  assert.ok(fs.existsSync(path.join(h.dataDir, 'shared', 'media', M.sha(sound) + '.wav')));
  assert.equal((await h.raw('u_ben', `/api/shared/media/${M.sha(sound)}`)).status, 200);
  assert.equal((await h.call('u_ben', 'GET', '/api/shared')).body.items.map(i => i.id).join(), e.body.id);
});

test('budgets: the 21st share in an hour is 429 with Retry-After', async t => {
  const h = await start(t);
  for (let i = 0; i < 20; i++) assert.equal((await h.share('u_eve', { type: 'tip', payload: { exId: '0001', text: 'Tip ' + i } })).status, 201);
  const r = await h.share('u_eve', { type: 'tip', payload: { exId: '0001', text: 'one more' } });
  assert.equal(r.status, 429);
  assert.equal(r.body.code, 'rate-limited');
  assert.ok(+r.headers.get('retry-after') > 0);
});
