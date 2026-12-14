import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runProgressEmailPreflight } from '../coach/buddy/progress-email-preflight.js';

const DOMAIN = 'notifica.budboost.example';
const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const API_KEY = 'resend-private-test-key';
const DKIM = 'p=' + 'a'.repeat(60);
const SECRET = 'whsec_' + Buffer.alloc(32, 27).toString('base64');
const MX = 'feedback-smtp.us-east-1.amazonses.com';
const SPF = 'v=spf1 include:amazonses.com ~all';
const env = Object.freeze({ ORIGIN: 'https://budboost.example', BASE_PATH: '/app', BUDDY_PROGRESS_EMAIL: 'yes',
  BUDDY_PROGRESS_EMAIL_FROM: `E-mail privado <personagem@${DOMAIN}>`, RESEND_API_KEY: API_KEY,
  BUDDY_PROGRESS_EMAIL_RESEND_WEBHOOK_SECRET: SECRET, BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS: 'opaque-test-1,opaque-test-2' });

function fixture({ dns = {}, replies = [] } = {}) {
  const lookups = [];
  const calls = [];
  const resolve = type => async name => {
    lookups.push(`${type} ${name}`);
    const result = dns[`${type} ${name}`];
    if (typeof result === 'string') throw Object.assign(new Error('diagnóstico privado'), { code: result });
    return result ?? [];
  };
  const run = override => runProgressEmailPreflight({ env, ...override,
    resolver: { resolveTxt: resolve('TXT'), resolveMx: resolve('MX'), resolveCname: resolve('CNAME') },
    async fetchImpl(url, options) {
      const reply = replies[calls.length];
      calls.push([url, options]);
      if (reply) return reply;
      throw new Error('fixture only: no network');
    } });
  return { run, lookups, calls };
}

test('inspects the exact candidate subdomain without local sending configuration or a Resend request', async () => {
  const f = fixture({ dns: {
    [`TXT resend._domainkey.${DOMAIN}.`]: [[DKIM.slice(0, 10), DKIM.slice(10)]],
    [`TXT send.${DOMAIN}.`]: [[SPF]], [`MX send.${DOMAIN}.`]: [{ exchange: MX.toUpperCase() + '.', priority: 10 }],
  } });
  const result = await f.run({ env: {}, domain: DOMAIN.toUpperCase() });
  assert.equal(result.domain, DOMAIN);
  assert.equal(result.senderDomain, null);
  assert.deepEqual(result.local, { pilotEnabled: false, pilotAccounts: 'ausente', accountCount: null, origin: 'ausente-ou-invalido',
    transport: 'ausente-ou-invalido', webhook: 'ausente', outgoingConfigured: false });
  assert.equal(result.dns.source, 'sondagem-padrao');
  assert.deepEqual(result.dns.records.map(row => row.status), ['encontrado', 'encontrado', 'encontrado']);
  assert.deepEqual(result.resend, { status: 'nao-consultado', verifiedForSending: false });
  assert.deepEqual(f.lookups, [`TXT resend._domainkey.${DOMAIN}.`, `TXT send.${DOMAIN}.`, `MX send.${DOMAIN}.`]);
  assert.equal(f.calls.length, 0);
});

test('separates local runtime configuration and DNS misses without disclosing secrets or addresses', async () => {
  const f = fixture({ dns: {
    [`TXT resend._domainkey.${DOMAIN}.`]: 'ENOTFOUND', [`TXT send.${DOMAIN}.`]: [['v=spf1 -all']],
    [`MX send.${DOMAIN}.`]: 'ETIMEOUT',
  } });
  const result = await f.run();
  assert.deepEqual(result.local, { pilotEnabled: true, pilotAccounts: 'restrito', accountCount: 2,
    origin: 'formato-valido', transport: 'formato-valido', webhook: 'formato-valido', outgoingConfigured: true });
  assert.deepEqual(result.dns.records.map(row => row.status), ['ausente', 'divergente', 'consulta-indisponivel']);
  assert.equal(result.resend.verifiedForSending, false);
  assert.equal(f.calls.length, 0);
  const output = JSON.stringify(result);
  for (const privateValue of [API_KEY, SECRET, 'personagem@', 'E-mail privado', 'opaque-test-1', 'diagnóstico privado', 'v=spf1']) {
    assert.ok(!output.includes(privateValue));
  }

  const paused = await f.run({ env: { ...env, BUDDY_PROGRESS_EMAIL: '0', BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS: '' } });
  assert.equal(paused.local.pilotEnabled, false);
  assert.equal(paused.local.pilotAccounts, 'invalido');
  assert.equal(paused.local.webhook, 'formato-valido');
  assert.equal(paused.local.outgoingConfigured, false);
});

test('requires a valid restricted audience or the exact general opt-in and keeps the list authoritative', async () => {
  const f = fixture();
  for (const [list, all, mode, accountCount, outgoing] of [
    [undefined, undefined, 'ausente', null, false],
    [undefined, 'true', 'ausente', null, false],
    [undefined, '0', 'ausente', null, false],
    [undefined, '1', 'geral-explicito', null, true],
    ['opaque-test-1, opaque-test-1, opaque-test-2', '1', 'restrito', 2, true],
    ['', '1', 'invalido', null, false],
    ['opaque-test-1,broken ID', '1', 'invalido', null, false],
  ]) {
    const result = await f.run({ env: { ...env, BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS: list, BUDDY_PROGRESS_EMAIL_ALL_ACCOUNTS: all } });
    assert.equal(result.local.pilotAccounts, mode);
    assert.equal(result.local.accountCount, accountCount);
    assert.equal(result.local.outgoingConfigured, outgoing);
    assert.equal(result.local.webhook, 'formato-valido');
    assert.doesNotMatch(JSON.stringify(result), /opaque-test-|broken ID/);
  }
  assert.equal(f.calls.length, 0);
});

test('rejects a conflicting sender domain, an outside DNS owner and unsupported arguments without making requests', async () => {
  const f = fixture();
  assert.equal((await f.run({ domain: 'budboost.example', domainId: ID })).dns.source, 'dominio-do-remetente-divergente');
  const expectedDns = { name: DOMAIN, records: [{ record: 'SPF', name: 'forge.unrelated.example.', type: 'CNAME', value: 'send.forge.rmta.net' }] };
  assert.equal((await f.run({ expectedDns })).dns.source, 'registros-informados-invalidos');
  await assert.rejects(f.run({ domain: 'https://bad.example' }));
  await assert.rejects(f.run({ domainId: '../whatever' }));
  await assert.rejects(f.run({ domainId: ID, expectedDns }));
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.calls, []);
});

const customRecords = [
  { record: 'DKIM', type: 'TXT', name: 'resend._domainkey', value: DKIM },
  { record: 'SPF', type: 'TXT', name: 'outbound', value: `"${SPF}"` },
  { record: 'SPF', type: 'MX', name: `outbound.${DOMAIN}.`, priority: 10, value: MX },
  { record: 'SPF', type: 'CNAME', name: 'forge', value: 'send.forge.rmta.net' },
  { record: 'Tracking', type: 'CNAME', name: 'tracks', value: 'ignored.example' },
  { record: 'Receiving', type: 'MX', name: '@', priority: 10, value: 'ignored.example' },
];

test('compares exact custom return-path and Forge records from a local snapshot without claiming provider verification', async () => {
  const f = fixture({ dns: {
    [`TXT resend._domainkey.${DOMAIN}.`]: [[DKIM.slice(0, 10), DKIM.slice(10)]], [`TXT outbound.${DOMAIN}.`]: [[SPF]],
    [`MX outbound.${DOMAIN}.`]: [{ exchange: MX, priority: 5 }], [`CNAME forge.${DOMAIN}.`]: ['SEND.FORGE.RMTA.NET.'],
  } });
  const result = await f.run({ expectedDns: { name: DOMAIN, records: customRecords } });
  assert.equal(result.dns.source, 'registros-informados');
  assert.deepEqual(result.dns.records.map(row => row.status), ['encontrado', 'encontrado', 'divergente', 'encontrado']);
  assert.deepEqual(result.resend, { status: 'nao-consultado', verifiedForSending: false });
  assert.equal(f.lookups.length, 4);
  assert.equal(f.calls.length, 0);
  for (const value of [DKIM, SPF, MX, 'send.forge.rmta.net', 'ignored.example']) assert.ok(!JSON.stringify(result).includes(value));
});

test('checks Resend hosts copied from the parent DNS zone without duplicating the sender subdomain', async () => {
  const zone = 'budboost.example';
  const records = [
    { record: 'DKIM', type: 'TXT', name: 'resend._domainkey.notifica', value: DKIM },
    { record: 'SPF', type: 'MX', name: 'send.notifica', priority: 10, value: MX },
    { record: 'SPF', type: 'TXT', name: 'send.notifica', value: SPF },
    { record: 'SPF', type: 'CNAME', name: `rsend.${DOMAIN}.`, value: 'send.forge.rmta.net' },
  ];
  const f = fixture({ replies: [detail({ records })], dns: {
    [`TXT resend._domainkey.${DOMAIN}.`]: [[DKIM]], [`MX send.${DOMAIN}.`]: [{ exchange: MX, priority: 10 }],
    [`TXT send.${DOMAIN}.`]: [[SPF]], [`CNAME rsend.${DOMAIN}.`]: ['send.forge.rmta.net.'],
  } });
  const expectedNames = [`TXT resend._domainkey.${DOMAIN}.`, `MX send.${DOMAIN}.`, `TXT send.${DOMAIN}.`, `CNAME rsend.${DOMAIN}.`];
  for (const [source, options] of [
    ['registros-informados', { expectedDns: { name: DOMAIN, records } }],
    ['registros-do-resend', { domainId: ID }],
  ]) {
    const report = await f.run({ dnsZone: zone.toUpperCase() + '.', ...options });
    assert.equal(report.dns.zone, zone);
    assert.equal(report.dns.source, source);
    assert.deepEqual(report.dns.records.map(row => row.status), Array(4).fill('encontrado'));
  }
  assert.deepEqual(f.lookups, [...expectedNames, ...expectedNames]);
  assert.equal(f.calls.length, 1);
});

test('does not look up a parent apex or sibling when using a parent DNS zone', async () => {
  const f = fixture();
  const dnsZone = 'budboost.example';
  for (const name of ['@', 'send.another', 'send.another.budboost.example.']) {
    const expectedDns = { name: DOMAIN, records: [{ record: 'SPF', type: 'TXT', name, value: SPF }] };
    assert.equal((await f.run({ dnsZone, expectedDns })).dns.source, 'registros-informados-invalidos');
  }
  await assert.rejects(f.run({ dnsZone: 'boost.example', domainId: ID }), /Zona DNS incompatível/);
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.calls, []);
});

function detail(overrides = {}) {
  return Response.json({ object: 'domain', id: ID, name: DOMAIN, status: 'not_started', capabilities: { sending: 'enabled' },
    records: customRecords, ...overrides });
}

test('GET reads only the requested Resend domain and distinguishes domain verification from sending capability', async () => {
  const f = fixture({ replies: [detail(), detail({ status: 'partially_verified' }), detail({ status: 'verified', capabilities: { sending: 'disabled' } }),
    detail({ status: 'verified' }), detail({ status: 'verified', name: 'other.example' })] });
  for (const [verification, sending, verifiedForSending] of [
    ['not_started', 'enabled', false], ['partially_verified', 'enabled', false], ['verified', 'disabled', false], ['verified', 'enabled', true],
  ]) {
    const result = await f.run({ domainId: ID });
    assert.deepEqual(result.resend, { status: 'consultado', verification, sending, verifiedForSending });
    assert.equal(result.dns.source, 'registros-do-resend');
    assert.ok(!JSON.stringify(result).includes(ID));
  }
  const mismatch = await f.run({ domainId: ID });
  assert.deepEqual(mismatch.resend, { status: 'dominio-divergente', verifiedForSending: false });
  assert.ok(!JSON.stringify(mismatch).includes('other.example'));
  for (const [url, opts] of f.calls) {
    assert.equal(url, `https://api.resend.com/domains/${ID}`);
    assert.equal(opts.method, 'GET');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.body, undefined);
    assert.equal(opts.headers.authorization, `Bearer ${API_KEY}`);
    assert.ok(opts.signal instanceof AbortSignal);
  }
});

test('keeps DNS diagnostics when the existing key cannot read domains and limits redirect and oversized responses', async () => {
  const f = fixture({ replies: [new Response('dados privados do provedor', { status: 403 }), new Response(null,
    { status: 302, headers: { location: 'https://unexpected.example' } }), new Response('x'.repeat(70 * 1024))] });
  for (const status of ['acesso-recusado', 'redirecionamento-recusado', 'resposta-invalida']) {
    const result = await f.run({ domainId: ID });
    assert.deepEqual(result.resend, { status, verifiedForSending: false });
    assert.equal(result.dns.source, 'sondagem-padrao');
    assert.ok(!JSON.stringify(result).includes('unexpected.example'));
    assert.ok(!JSON.stringify(result).includes('dados privados do provedor'));
  }
  assert.equal(f.calls.length, 3);
});
