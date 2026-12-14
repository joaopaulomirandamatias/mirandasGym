import assert from 'node:assert/strict';
import test from 'node:test';
import { runWhatsAppPreflight } from '../coach/buddy/progress-whatsapp-preflight.js';

const central = 'https://budboost.example/#/central';
const env = {
  ORIGIN: 'https://budboost.example',
  BUDDY_PROGRESS_WHATSAPP: '0',
  BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS: 'fixture_account',
  BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER: '+12025550100',
  BUDDY_PROGRESS_WHATSAPP_META_WABA_ID: '123456',
  BUDDY_PROGRESS_WHATSAPP_META_NUMBER_ID: '654321',
  BUDDY_PROGRESS_WHATSAPP_META_APP_SECRET: 'a'.repeat(32),
  BUDDY_PROGRESS_WHATSAPP_META_VERIFY_TOKEN: 'b'.repeat(32),
  BUDDY_PROGRESS_WHATSAPP_EVOLUTION_ORIGIN: 'https://evolution.example',
  BUDDY_PROGRESS_WHATSAPP_EVOLUTION_INSTANCE: 'budboost-fake',
  BUDDY_PROGRESS_WHATSAPP_EVOLUTION_API_KEY: 'fake-provider-credential',
  BUDDY_PROGRESS_WHATSAPP_PREFLIGHT_META_ACCESS_TOKEN: 'fake-meta-read-only-credential',
  BUDDY_PROGRESS_WHATSAPP_TEMPLATE: 'budboost_resumo',
};
const instance = { name: 'budboost-fake', integration: 'WHATSAPP-BUSINESS', number: '654321', businessId: '123456',
  connectionStatus: 'open', token: 'private-instance-value' };
const template = { name: 'budboost_resumo', language: 'pt_BR', status: 'APPROVED', components: [
  { type: 'BODY', text: 'Seu resumo está pronto.' },
  { type: 'BUTTONS', buttons: [{ type: 'URL', url: central, text: 'Abrir no BudBoost' }] },
] };
const metaNumber = { id: '654321', display_phone_number: '+1 (202) 555-0100' };
const metaEndpoint = 'https://graph.facebook.com/v25.0/654321?fields=id%2Cdisplay_phone_number';
const templateEndpoint = 'https://graph.facebook.com/v25.0/123456/message_templates';

function fixture({ instances = [instance], templates = [template], meta = metaNumber, templatePages = [] } = {}) {
  const calls = [];
  let templateIndex = 0;
  const fetchImpl = async (url, options) => {
    calls.push(url);
    assert.equal(options.method, 'GET');
    assert.equal(options.body, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    const templateLookup = url.startsWith(templateEndpoint + '?');
    const graph = url === metaEndpoint || templateLookup;
    assert.equal(options.redirect, graph ? 'error' : 'manual');
    assert.deepEqual(options.headers, graph ? {
      authorization: 'Bearer ' + env.BUDDY_PROGRESS_WHATSAPP_PREFLIGHT_META_ACCESS_TOKEN, accept: 'application/json',
    } : { apikey: env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_API_KEY, accept: 'application/json' });
    const payload = templateLookup ? templatePages[templateIndex++] : graph ? meta : calls.length === 1 ? instances : templates;
    if (payload instanceof Error) throw payload;
    return payload instanceof Response ? payload : Response.json(payload);
  };
  return { calls, fetchImpl };
}

test('matches the open Cloud instance, approved template and Meta display number while the pilot is off', async () => {
  const { calls, fetchImpl } = fixture();
  const result = await runWhatsAppPreflight({ env, fetchImpl });
  assert.deepEqual(result, { ready: true, config: 'conferido', pilotAccounts: 1, instance: 'conferido',
    template: 'conferido', metaNumber: 'conferido' });
  assert.deepEqual(calls, ['https://evolution.example/instance/fetchInstances?instanceName=budboost-fake',
    'https://evolution.example/template/find/budboost-fake', metaEndpoint]);
  const report = JSON.stringify(result);
  for (const value of [env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_API_KEY, env.BUDDY_PROGRESS_WHATSAPP_META_APP_SECRET,
    env.BUDDY_PROGRESS_WHATSAPP_META_VERIFY_TOKEN, 'fixture_account', instance.token, env.BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER,
    env.BUDDY_PROGRESS_WHATSAPP_PREFLIGHT_META_ACCESS_TOKEN, metaNumber.display_phone_number, metaNumber.id, instance.businessId]) {
    assert.ok(!report.includes(value));
  }
});

test('never connects with an absent list or invalid local configuration', async () => {
  for (const options of [
    { BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS: undefined },
    { BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS: '' },
    { BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS: 'account,' },
    { BUDDY_PROGRESS_WHATSAPP_EVOLUTION_ORIGIN: 'https://evolution.example/unexpected' },
    { ORIGIN: 'http://budboost.example' },
    { BUDDY_PROGRESS_WHATSAPP_META_VERIFY_TOKEN: env.BUDDY_PROGRESS_WHATSAPP_META_APP_SECRET },
  ]) {
    const { calls, fetchImpl } = fixture();
    const result = await runWhatsAppPreflight({ env: { ...env, ...options }, fetchImpl });
    assert.equal(result.ready, false);
    assert.equal(result.config, 'incompleta-ou-invalida');
    assert.deepEqual(calls, []);
  }
});

test('stops before reading templates for ambiguous instances, the wrong Cloud identifiers or another integration', async () => {
  for (const [instances, expected] of [
    [[], 'nao-localizada'],
    [[instance, instance], 'instancia-divergente'],
    [[{ ...instance, integration: 'WHATSAPP-BAILEYS' }], 'instancia-fora-da-cloud'],
    [[{ ...instance, number: '654322' }], 'ids-da-meta-divergentes'],
    [[{ ...instance, businessId: '123457' }], 'ids-da-meta-divergentes'],
    [[{ ...instance, connectionStatus: 'close' }], 'instancia-fechada'],
    [[{ ...instance, connectionStatus: 'connecting' }], 'instancia-conectando'],
    [[{ ...instance, connectionStatus: undefined }], 'estado-da-instancia-desconhecido'],
    [[{ ...instance, connectionStatus: 'OPEN' }], 'estado-da-instancia-desconhecido'],
  ]) {
    const { calls, fetchImpl } = fixture({ instances });
    const result = await runWhatsAppPreflight({ env, fetchImpl });
    assert.equal(result.ready, false);
    assert.equal(result.instance, expected);
    assert.equal(result.template, 'nao-verificado');
    assert.equal(calls.length, 1);
  }
});

test('keeps the Evolution checks available without treating a missing or invalid Meta token as ready', async () => {
  for (const [token, expected] of [[undefined, 'token-ausente'], ['incorrect\nheader', 'token-invalido']]) {
    const { calls, fetchImpl } = fixture();
    const result = await runWhatsAppPreflight({ env: { ...env, BUDDY_PROGRESS_WHATSAPP_PREFLIGHT_META_ACCESS_TOKEN: token }, fetchImpl });
    assert.equal(result.ready, false);
    assert.equal(result.instance, 'conferido');
    assert.equal(result.template, 'conferido');
    assert.equal(result.metaNumber, expected);
    assert.equal(calls.length, 2);
  }
});

test('requires the exact Meta ID and accepts only its matching international display number', async () => {
  for (const [payload, expected] of [
    [{ ...metaNumber, id: '654322' }, 'id-da-meta-divergente'],
    [{ ...metaNumber, id: 654321 }, 'resposta-invalida'],
    [{ ...metaNumber, display_phone_number: '+1 (202) 555-0199' }, 'numero-da-meta-divergente'],
    [{ ...metaNumber, display_phone_number: '1\u00a0202-555-0100' }, 'conferido'],
    [{ ...metaNumber, display_phone_number: '+1(202)5550100' }, 'conferido'],
    [{ ...metaNumber, display_phone_number: 'Call +1 (202) 555-0100' }, 'resposta-invalida'],
    [{ ...metaNumber, display_phone_number: '+1 (202) 555-0100 ext 12' }, 'resposta-invalida'],
    [{ ...metaNumber, display_phone_number: '+1 (202)) 555--0100' }, 'resposta-invalida'],
  ]) {
    const { calls, fetchImpl } = fixture({ meta: payload });
    const result = await runWhatsAppPreflight({ env, fetchImpl });
    assert.equal(result.metaNumber, expected);
    assert.equal(result.ready, expected === 'conferido');
    assert.equal(calls.at(-1), metaEndpoint);
  }
});

test('bounds the Meta read and refuses redirects without exposing provider responses or following their location', async t => {
  const timeout = AbortSignal.timeout;
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    timeouts.push(ms);
    return timeout(ms);
  });
  for (const [meta, expected] of [
    [Response.redirect('https://not-meta.example'), 'redirecionamento-recusado'],
    [new TypeError('redirect to not-meta.example'), 'consulta-indisponivel'],
    [Response.json({ error: 'private-meta-error' }, { status: 401 }), 'acesso-recusado'],
    [Response.json({ error: 'private-meta-error' }, { status: 429 }), 'limite-do-provedor'],
    [new Response('x'.repeat(8 * 1024 + 1)), 'resposta-invalida'],
  ]) {
    const { calls, fetchImpl } = fixture({ meta });
    const result = await runWhatsAppPreflight({ env, fetchImpl });
    assert.equal(result.ready, false);
    assert.equal(result.instance, 'conferido');
    assert.equal(result.template, 'conferido');
    assert.equal(result.metaNumber, expected);
    assert.equal(calls.length, 3);
    assert.equal(calls.at(-1), metaEndpoint);
    assert.doesNotMatch(JSON.stringify(result), /private-meta-error|not-meta\.example/);
    assert.deepEqual(timeouts.splice(0), [10_000, 10_000, 10_000]);
  }
});

test('requires an approved template with a static Central link and no runtime parameters', async () => {
  for (const [change, expected] of [
    [{ language: 'en_US' }, 'modelo-nao-localizado'],
    [{ status: 'PENDING' }, 'modelo-sem-aprovacao'],
    [{ components: [{ type: 'BODY', text: `Oi {{1}}. Abra ${central}` }] }, 'modelo-exige-parametros'],
    [{ components: [{ type: 'HEADER', format: 'IMAGE' }, ...template.components] }, 'modelo-exige-parametros'],
    [{ components: [{ type: 'BODY', text: 'Abra https://elsewhere.example/#/central' }] }, 'link-da-central-ausente'],
    [{ components: [{ type: 'BODY', text: `Abra ${central}.` }] }, 'conferido'],
  ]) {
    const { fetchImpl } = fixture({ templates: [{ ...template, ...change }], templatePages: [{ data: [] }] });
    const result = await runWhatsAppPreflight({ env, fetchImpl });
    assert.equal(result.template, expected);
    assert.equal(result.ready, expected === 'conferido');
  }
});

test('looks up the named template on Meta when the Evolution page omits it', async () => {
  const { calls, fetchImpl } = fixture({ templates: [{ ...template, name: 'another_template' }], templatePages: [
    { data: [{ ...template, language: 'en_US' }], paging: { next: 'https://unrelated.example/page', cursors: { after: 'page_2' } } },
    { data: [template] },
  ] });
  const report = await runWhatsAppPreflight({ env, fetchImpl });
  assert.equal(report.ready, true);
  assert.equal(report.template, 'conferido');
  const lookups = calls.slice(2, -1).map(value => new URL(value));
  assert.equal(lookups.length, 2);
  for (const lookup of lookups) {
    assert.equal(lookup.origin + lookup.pathname, templateEndpoint);
    assert.equal(lookup.searchParams.get('name'), template.name);
    assert.equal(lookup.searchParams.get('fields'), 'name,language,status,components');
  }
  assert.equal(lookups[0].searchParams.has('after'), false);
  assert.equal(lookups[1].searchParams.get('after'), 'page_2');
  assert.equal(calls.at(-1), metaEndpoint);
});

test('keeps template approval pending when Meta returns duplicates or cannot finish pagination', async () => {
  const next = { next: 'https://unrelated.example/page', cursors: { after: 'page_2' } };
  for (const [templatePages, expected] of [
    [[{ data: [template], paging: next }, { data: [template] }], 'modelo-ambiguo'],
    [[{ data: [template], paging: next }, { data: [], paging: next }], 'busca-de-modelo-incompleta'],
    [[{ data: [template], paging: { next: next.next } }], 'busca-de-modelo-incompleta'],
    [[Response.json({ error: 'private-template-error' }, { status: 403 })], 'acesso-recusado'],
  ]) {
    const { calls, fetchImpl } = fixture({ templates: [], templatePages });
    const report = await runWhatsAppPreflight({ env, fetchImpl });
    assert.equal(report.ready, false);
    assert.equal(report.template, expected);
    assert.equal(report.metaNumber, 'nao-verificado');
    assert.ok(calls.slice(2).every(url => url.startsWith(templateEndpoint + '?')));
    assert.doesNotMatch(JSON.stringify(report), /unrelated\.example|private-template-error/);
  }
});

test('requires a valid Meta token before looking outside the Evolution template page', async () => {
  for (const token of [undefined, 'invalid\nmeta-token']) {
    const { calls, fetchImpl } = fixture({ templates: [] });
    const report = await runWhatsAppPreflight({ env: { ...env, BUDDY_PROGRESS_WHATSAPP_PREFLIGHT_META_ACCESS_TOKEN: token }, fetchImpl });
    assert.equal(report.ready, false);
    assert.equal(report.template, 'modelo-nao-localizado');
    assert.equal(calls.length, 2);
  }
});

test('bounds the fallback lookup and cannot confirm a match while more pages remain', async () => {
  const templatePages = Array.from({ length: 5 }, (_, index) => ({ data: index === 0 ? [template] : [],
    paging: { next: 'https://unrelated.example/page', cursors: { after: 'cursor_' + index } } }));
  const { calls, fetchImpl } = fixture({ templates: [], templatePages });
  const report = await runWhatsAppPreflight({ env, fetchImpl });
  assert.equal(report.ready, false);
  assert.equal(report.template, 'busca-de-modelo-incompleta');
  assert.equal(calls.filter(url => url.startsWith(templateEndpoint + '?')).length, 4);
});

test('accepts the Central link under the configured site path', async () => {
  const path = '/academia';
  const { fetchImpl } = fixture({ templates: [{ ...template, components: [
    { type: 'BODY', text: `Abra ${env.ORIGIN}${path}/#/central` },
  ] }] });
  const result = await runWhatsAppPreflight({ env: { ...env, BASE_PATH: path }, fetchImpl });
  assert.equal(result.ready, true);
});

test('refuses redirects and unusable responses without exposing provider details', async () => {
  for (const [instances, expected] of [
    [Response.redirect('https://elsewhere.example'), 'redirecionamento-recusado'],
    [Response.json({ error: 'private-provider-error' }, { status: 401 }), 'acesso-recusado'],
    [Response.json({ error: 'private-provider-error' }), 'resposta-invalida'],
    [new Response('x'.repeat(256 * 1024 + 1)), 'resposta-invalida'],
  ]) {
    const { calls, fetchImpl } = fixture({ instances });
    const result = await runWhatsAppPreflight({ env, fetchImpl });
    assert.equal(result.ready, false);
    assert.equal(result.instance, expected);
    assert.ok(!JSON.stringify(result).includes('private-provider-error'));
    assert.equal(calls.length, 1);
  }
});
