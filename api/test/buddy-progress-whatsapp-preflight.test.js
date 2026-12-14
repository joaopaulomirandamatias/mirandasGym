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
  BUDDY_PROGRESS_WHATSAPP_TEMPLATE: 'budboost_resumo',
};
const instance = { name: 'budboost-fake', integration: 'WHATSAPP-BUSINESS', number: '654321', businessId: '123456', token: 'private-instance-value' };
const template = { name: 'budboost_resumo', language: 'pt_BR', status: 'APPROVED', components: [
  { type: 'BODY', text: 'Seu resumo está pronto.' },
  { type: 'BUTTONS', buttons: [{ type: 'URL', url: central, text: 'Abrir no BudBoost' }] },
] };

function fixture({ instances = [instance], templates = [template] } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(url);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.apikey, env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_API_KEY);
    assert.equal(options.body, undefined);
    const payload = calls.length === 1 ? instances : templates;
    return payload instanceof Response ? payload : Response.json(payload);
  };
  return { calls, fetchImpl };
}

test('matches the exact Cloud instance and approved Portuguese template while the pilot is off', async () => {
  const { calls, fetchImpl } = fixture();
  const result = await runWhatsAppPreflight({ env, fetchImpl });
  assert.deepEqual(result, { ready: true, config: 'conferido', pilotAccounts: 1, instance: 'conferido', template: 'conferido' });
  assert.deepEqual(calls, ['https://evolution.example/instance/fetchInstances?instanceName=budboost-fake',
    'https://evolution.example/template/find/budboost-fake']);
  const report = JSON.stringify(result);
  for (const value of [env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_API_KEY, env.BUDDY_PROGRESS_WHATSAPP_META_APP_SECRET,
    env.BUDDY_PROGRESS_WHATSAPP_META_VERIFY_TOKEN, 'fixture_account', instance.token, env.BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER]) {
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
  ]) {
    const { calls, fetchImpl } = fixture({ instances });
    const result = await runWhatsAppPreflight({ env, fetchImpl });
    assert.equal(result.ready, false);
    assert.equal(result.instance, expected);
    assert.equal(result.template, 'nao-verificado');
    assert.equal(calls.length, 1);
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
    const { fetchImpl } = fixture({ templates: [{ ...template, ...change }] });
    const result = await runWhatsAppPreflight({ env, fetchImpl });
    assert.equal(result.template, expected);
    assert.equal(result.ready, expected === 'conferido');
  }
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
