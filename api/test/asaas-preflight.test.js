import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asaasBillingWebhookEvents, createAsaasSandbox } from '../billing/asaas.js';
import { runAsaasPreflight } from '../billing/asaas-preflight.js';

const origin = 'https://homologacao.fixture.example';
const webhook = `${origin}/api/billing/asaas/webhook`;
const issuer = '4a0be632-1a94-478e-8c12-ddb6b1019475';
const receiver = 'b52e659a-6a71-420b-9685-246acc211cf8';
const customer = 'cus_fixture';
const offer = { id: 'followup', label: 'Acompanhamento', amountCents: 900, learnerId: 'learner_fixture',
  trainerId: 'trainer_fixture', customerId: customer, walletId: receiver, percentualValue: 15 };
const groupPlan = { id: 'grupo', label: 'Grupo', kind: 'group', credits: 20, amountCents: 900 };
const individualPlan = { id: 'individual', label: 'Individual', kind: 'individual', credits: 20, amountCents: 900 };
const credentials = { ASAAS_SANDBOX_API_KEY: '$aact_hmlg_fixture', ASAAS_SANDBOX_WEBHOOK_TOKEN: 'synthetic-webhook-secret-for-testing' };
const env = { ...credentials,
  ASAAS_PERSONAL_SANDBOX_ACCOUNTS: 'trainer_fixture',
  ASAAS_PERSONAL_SANDBOX_PLANS: JSON.stringify([{ id: 'seats', label: 'Pacote', seats: 3, amountCents: 900 }]),
  ASAAS_BUDDY_TOPUPS_SANDBOX_ACCOUNTS: 'learner_fixture',
  ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([{ id: 'credits', label: 'Recarga', credits: 20, amountCents: 900 }]),
  ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: 'learner_fixture',
  ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([groupPlan, individualPlan]),
  ASAAS_PERSONAL_SPLIT_SANDBOX_ISSUER_WALLET_ID: issuer,
  ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify([offer])
};

const allEvents = asaasBillingWebhookEvents({ recurring: true, split: true });
const registration = (events, overrides) => ({ url: webhook, enabled: true, interrupted: false, apiVersion: 3, hasAuthToken: true, id: 'private-registration',
  email: 'private@example.invalid', authToken: 'private-provider-token', events, ...overrides });

const customerResponse = (id, extra) => Response.json({ id, name: 'private-customer-name', cpfCnpj: 'private-customer-document', ...extra });
const sandboxFixture = (rows, loadCustomer = customerResponse) => (input, options) => {
  const url = new URL(input);
  assert.equal(url.origin, 'https://api-sandbox.asaas.com');
  assert.equal(options.method, 'GET');
  assert.equal(options.body, undefined);
  if (url.pathname === '/v3/webhooks') return Response.json({ data: rows, hasMore: false });
  if (url.pathname === '/v3/wallets/') return Response.json({ data: [{ id: issuer }] });
  assert.ok(url.pathname.startsWith('/v3/customers/'));
  return loadCustomer(url.pathname.split('/').at(-1));
};

test('preflight uses isolated read-only Sandbox requests, checks all four catalogs and never emits provider data', async () => {
  const requests = [];
  const result = await runAsaasPreflight({ origin, pilots: ['A1', 'A2', 'A3', 'A4'], env,
    fetchImpl: async (input, options) => {
      const url = new URL(input);
      requests.push(url.pathname + url.search);
      assert.equal(url.origin, 'https://api-sandbox.asaas.com');
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.body, undefined);
      assert.ok(options.headers.access_token === credentials.ASAAS_SANDBOX_API_KEY);
      if (url.pathname === '/v3/wallets/') return Response.json({ data: [{ id: issuer.toUpperCase() }] });
      if (url.pathname === `/v3/customers/${customer}`) return customerResponse(customer);
      if (url.searchParams.get('offset') === '0') return Response.json({ data: [registration(allEvents.slice(0, 10)),
        registration(allEvents, { url: `${origin}/other` })], hasMore: true });
      return Response.json({ data: [registration(allEvents.slice(10))], hasMore: false });
    }
  });
  assert.deepEqual(requests, ['/v3/webhooks?offset=0&limit=100', '/v3/webhooks?offset=2&limit=100', '/v3/wallets/', `/v3/customers/${customer}`]);
  assert.equal(result.ready, true);
  assert.equal(result.pilots.A4.issuerWallet, 'conferido');
  assert.equal(result.pilots.A4.recipientWallets, 'conferido');
  assert.deepEqual(result.pilots.A4.customers, { status: 'conferido', total: 1, confirmed: 1, missing: 0, deleted: 0, unverified: 0 });
  for (const forbidden of [webhook, issuer, receiver, customer, 'private-customer-name', 'private-customer-document',
    'trainer_fixture', 'private-provider-token', 'private@example.invalid',
    credentials.ASAAS_SANDBOX_API_KEY, credentials.ASAAS_SANDBOX_WEBHOOK_TOKEN]) assert.ok(!JSON.stringify(result).includes(forbidden));
  assert.ok(!Object.keys(env).some(key => key.endsWith('_SANDBOX')));
});

test('reports missing events individually and distinguishes queue, endpoint, and merchant wallet problems', async () => {
  const events = allEvents.filter(event => event !== 'SUBSCRIPTION_CREATED');
  let rows = [registration(events)];
  const fetchImpl = input => new URL(input).pathname === '/v3/wallets/'
    ? Response.json({ data: [{ id: receiver }] }) : Response.json({ data: rows, hasMore: false });
  let result = await runAsaasPreflight({ origin, pilots: ['A2', 'A3', 'A4'], env, fetchImpl });
  assert.equal(result.ready, false);
  assert.equal(result.pilots.A2.webhook, 'conferido');
  assert.deepEqual(result.pilots.A3.missingEvents, ['SUBSCRIPTION_CREATED']);
  assert.equal(result.pilots.A4.issuerWallet, 'carteira-emissora-divergente');
  assert.equal(result.pilots.A4.recipientWallets, 'nao-verificadas');
  assert.deepEqual(result.pilots.A4.customers, { status: 'nao-verificado', total: 1, confirmed: 0, missing: 0, deleted: 0, unverified: 1 });
  for (const [record, expected] of [[{ url: `${webhook}/` }, 'url-ausente'], [{ enabled: false }, 'webhook-desativado'],
    [{ interrupted: true }, 'fila-interrompida'], [{ interrupted: undefined }, 'estado-nao-confirmado']]) {
    rows = [registration(events, record)];
    result = await runAsaasPreflight({ origin, pilots: ['A3'], env, fetchImpl });
    assert.equal(result.pilots.A3.webhook, expected);
  }
});

test('A4 rejects any recipient wallet owned by the issuer even with a valid webhook and customers', async () => {
  const ownedRecipient = '946daa59-751c-4535-a848-00d9ac5b89c9';
  const offers = [offer, { ...offer, id: 'other-offer', learnerId: 'other-learner', trainerId: 'other-trainer',
    walletId: ownedRecipient, customerId: 'cus_other' }];
  const checks = [];
  const fetchImpl = (url, options) => {
    assert.equal(options.method, 'GET');
    const endpoint = new URL(url).pathname;
    checks.push(endpoint);
    if (endpoint === '/v3/wallets/') return Response.json({ data: [{ id: issuer }, { id: ownedRecipient.toUpperCase() }] });
    return sandboxFixture([registration(allEvents)])(url, options);
  };
  const result = await runAsaasPreflight({ origin, pilots: ['A4'], env: {
    ...env, ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify(offers),
  }, fetchImpl });

  assert.equal(result.ready, false);
  assert.deepEqual(checks, ['/v3/webhooks', '/v3/wallets/', `/v3/customers/${customer}`, '/v3/customers/cus_other']);
  assert.equal(result.pilots.A4.catalog, 'valido');
  assert.equal(result.pilots.A4.webhook, 'conferido');
  assert.equal(result.pilots.A4.issuerWallet, 'conferido');
  assert.equal(result.pilots.A4.recipientWallets, 'carteira-recebedora-na-conta-emissora');
  assert.equal(result.pilots.A4.customers.status, 'conferido');
  assert.ok(!JSON.stringify(result).includes(ownedRecipient));
});

test('the catalog preflight distinguishes individual packs from both shared destinations', async () => {
  const options = { origin, pilots: ['A2', 'A6'], fetchImpl: sandboxFixture([registration(allEvents)]) };
  const individualOnly = await runAsaasPreflight({ ...options, env });
  assert.equal(individualOnly.pilots.A2.catalog, 'valido');
  assert.deepEqual(individualOnly.pilots.A6, { catalog: 'destinos-ausentes', missingSources: ['group', 'trainer'], webhook: 'conferido' });
  assert.equal(individualOnly.ready, false);

  const packs = [{ id: 'shared', label: 'Recarga de teste', credits: 20, amountCents: 900, sources: ['group', 'trainer'] }];
  const sharedOnly = await runAsaasPreflight({ ...options, env: { ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify(packs) } });
  assert.deepEqual(sharedOnly.pilots.A2.missingSources, ['individual']);
  assert.equal(sharedOnly.pilots.A6.catalog, 'valido');
  assert.equal(sharedOnly.ready, false);

  const allPacks = [...JSON.parse(env.ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS), ...packs];
  const complete = await runAsaasPreflight({ ...options, env: { ...env, ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify(allPacks) } });
  assert.equal(complete.ready, true);
});

const essentialPlan = { id: 'essencial', label: 'Essencial de teste', kind: 'individual', credits: 0, amountCents: 990 };

test('catalog validation works before Sandbox credentials or flags are configured for every pilot', async () => {
  const candidate = {
    ...env, ASAAS_SANDBOX_API_KEY: undefined, ASAAS_SANDBOX_WEBHOOK_TOKEN: undefined,
    ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: JSON.stringify([
      ...JSON.parse(env.ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS),
      { id: 'shared', label: 'Recarga compartilhada', credits: 20, amountCents: 900, sources: ['group', 'trainer'] },
    ]),
    ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([individualPlan, groupPlan, essentialPlan]),
    BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: 'learner_fixture',
  };
  let requests = 0;
  const options = { origin, pilots: ['A1', 'A2', 'A3', 'A4', 'A6', 'ESSENCIAL'], fetchImpl() {
    requests++;
    throw new Error('The credential gate must prevent this request');
  } };
  const local = await runAsaasPreflight({ ...options, env: candidate });
  assert.equal(local.ready, false);
  assert.deepEqual(local.credentials, { apiKey: 'ausente', webhookToken: 'ausente' });
  for (const entry of Object.values(local.pilots)) {
    assert.equal(entry.catalog, 'valido');
    assert.equal(entry.webhook, 'nao-verificado');
  }
  assert.deepEqual(local.pilots.ESSENCIAL.appAccess, { status: 'conferido', sharedAccounts: 1 });

  const incomplete = await runAsaasPreflight({ ...options, env: {
    ...candidate,
    ASAAS_PERSONAL_SANDBOX_PLANS: 'not-json',
    ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS: env.ASAAS_BUDDY_TOPUPS_SANDBOX_PACKS,
    ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([individualPlan]),
  } });
  assert.equal(incomplete.pilots.A1.catalog, 'ausente-ou-invalido');
  assert.equal(incomplete.pilots.A2.catalog, 'valido');
  assert.deepEqual(incomplete.pilots.A3.missingKinds, ['group']);
  assert.deepEqual(incomplete.pilots.A6.missingSources, ['group', 'trainer']);
  assert.equal(incomplete.pilots.ESSENCIAL.catalog, 'plano-essencial-sem-creditos-ausente');
  assert.equal(incomplete.ready, false);
  assert.equal(requests, 0);
  for (const privateValue of [issuer, receiver, customer, 'learner_fixture', 'trainer_fixture']) {
    assert.ok(!JSON.stringify(local).includes(privateValue));
  }
});

test('the full A3 check requires both individual and group subscriptions', async () => {
  const options = { origin, pilots: ['A3'], fetchImpl: sandboxFixture([registration(allEvents)]) };
  for (const [configured, missing] of [[groupPlan, 'individual'], [individualPlan, 'group']]) {
    const result = await runAsaasPreflight({ ...options, env: {
      ...env, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([configured]),
    } });
    assert.equal(result.ready, false);
    assert.deepEqual(result.pilots.A3, { catalog: 'modalidades-ausentes', missingKinds: [missing], webhook: 'conferido' });
  }
  const complete = await runAsaasPreflight({ ...options, env });
  assert.equal(complete.ready, true);
  assert.deepEqual(complete.pilots.A3, { catalog: 'valido', webhook: 'conferido' });
});

test('the Grátis → Essencial check needs a zero-credit individual plan and no group plan', async () => {
  const options = { origin, pilots: ['ESSENCIAL'], fetchImpl: sandboxFixture([registration(allEvents)]) };
  const configured = { ...env, BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: 'learner_fixture' };
  const plans = [
    groupPlan,
    { ...essentialPlan, kind: 'group', credits: 10 },
    { ...essentialPlan, credits: 60 },
  ];
  for (const plan of plans) {
    const result = await runAsaasPreflight({ ...options, env: {
      ...configured, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([plan]),
    } });
    assert.equal(result.ready, false);
    assert.equal(result.pilots.ESSENCIAL.catalog, 'plano-essencial-sem-creditos-ausente');
  }

  const result = await runAsaasPreflight({ ...options, env: {
    ...configured, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([essentialPlan]),
  } });
  assert.equal(result.ready, true);
  assert.deepEqual(result.pilots.ESSENCIAL, {
    catalog: 'valido', webhook: 'conferido', appAccess: { status: 'conferido', sharedAccounts: 1 },
  });
  assert.ok(!JSON.stringify(result).includes('learner_fixture'));
});

test('the Essencial account must be in two valid explicit lists', async () => {
  const options = { origin, pilots: ['ESSENCIAL'], fetchImpl: sandboxFixture([registration(allEvents)]) };
  const configured = { ...env, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_PLANS: JSON.stringify([essentialPlan]) };
  const cases = [
    [undefined, 'learner_fixture', 'lista-ausente-ou-invalida'],
    ['*', 'learner_fixture', 'lista-ausente-ou-invalida'],
    ['learner_fixture,', 'learner_fixture', 'lista-ausente-ou-invalida'],
    ['learner_fixture', '', 'assinaturas-nao-verificadas'],
    ['learner_fixture', '*', 'assinaturas-nao-verificadas'],
    ['other_fixture', 'learner_fixture', 'sem-conta-em-comum'],
  ];
  for (const [accessList, subscriptionList, status] of cases) {
    const result = await runAsaasPreflight({ ...options, env: {
      ...configured, BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: accessList, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: subscriptionList,
    } });
    assert.equal(result.ready, false);
    assert.deepEqual(result.pilots.ESSENCIAL.appAccess, { status, sharedAccounts: 0 });
  }

  const result = await runAsaasPreflight({ ...options, env: {
    ...configured, ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS: 'learner_fixture,learner_fixture,another_fixture',
    BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS: 'learner_fixture,other_fixture',
  } });
  assert.equal(result.ready, true);
  assert.equal(result.pilots.ESSENCIAL.appAccess.sharedAccounts, 1);
});

test('all pilots require a v3 registration with evidence of a configured token', async () => {
  const cases = [
    [[registration(allEvents, { hasAuthToken: false })], 'token-ausente'],
    [[registration(allEvents, { apiVersion: 2 })], 'versao-incompativel'],
    [[registration(allEvents, { hasAuthToken: undefined })], 'metadados-nao-confirmados'],
    [[registration(allEvents, { apiVersion: undefined })], 'metadados-nao-confirmados'],
    [[registration(allEvents, { apiVersion: '3', hasAuthToken: 'true' })], 'metadados-nao-confirmados'],
    [[registration(allEvents, { hasAuthToken: false }), registration(allEvents, { apiVersion: 2 })], 'token-ausente'],
  ];
  for (const [rows, expected] of cases) {
    const result = await runAsaasPreflight({ origin, pilots: ['A1', 'A2', 'A3', 'A4'], env, fetchImpl: sandboxFixture(rows) });
    assert.equal(result.ready, false);
    assert.equal(result.pilots.A4.issuerWallet, 'conferido');
    for (const entry of Object.values(result.pilots)) assert.equal(entry.webhook, expected);
  }
});

test('only events from eligible webhook registrations at the exact endpoint contribute to readiness', async () => {
  const missing = 'SUBSCRIPTION_CREATED';
  const rows = [
    registration(allEvents.filter(event => event !== missing)),
    registration([missing], { hasAuthToken: false }),
    registration([missing], { hasAuthToken: undefined }),
    registration([missing], { apiVersion: 2 }),
    registration([missing], { interrupted: true }),
    registration([missing], { enabled: false }),
    registration([missing], { url: `${origin}/another-endpoint` }),
  ];
  const options = { origin, pilots: ['A2', 'A3'], env, fetchImpl: () => Response.json({ data: rows, hasMore: false }) };
  const partial = await runAsaasPreflight(options);
  assert.equal(partial.ready, false);
  assert.equal(partial.pilots.A2.webhook, 'conferido');
  assert.equal(partial.pilots.A3.webhook, 'eventos-ausentes');
  assert.deepEqual(partial.pilots.A3.missingEvents, [missing]);

  rows.push(registration([missing]));
  assert.equal((await runAsaasPreflight(options)).ready, true);
});

test('only the split pilot requires subscription split disablement notices', async () => {
  const disabled = 'SUBSCRIPTION_SPLIT_DISABLED';
  const rows = [registration(allEvents.filter(event => event !== disabled))];
  const result = await runAsaasPreflight({ origin, pilots: ['A1', 'A2', 'A3', 'A4'], env, fetchImpl: sandboxFixture(rows) });
  assert.equal(result.ready, false);
  assert.deepEqual(result.pilots.A4.missingEvents, [disabled]);
  for (const name of ['A1', 'A2', 'A3']) assert.equal(result.pilots[name].webhook, 'conferido');
});

test('only distinct customers are looked up sequentially and missing or deleted records block A4', async () => {
  const missing = { ...offer, id: 'missing', learnerId: 'learner_missing', customerId: 'cus_missing' };
  const deleted = { ...offer, id: 'deleted', learnerId: 'learner_deleted', customerId: 'cus_deleted' };
  const requested = [];
  let inFlight = 0;
  let peak = 0;
  const fetchImpl = sandboxFixture([registration(allEvents)], async id => {
    requested.push(id);
    peak = Math.max(peak, ++inFlight);
    await new Promise(resolve => setImmediate(resolve));
    inFlight--;
    if (id === missing.customerId) return new Response(null, { status: 404 });
    return customerResponse(id, { deleted: id === deleted.customerId });
  });
  const result = await runAsaasPreflight({ origin, pilots: ['A4'], fetchImpl, env: { ...env,
    ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify([offer, { ...offer, id: 'same-customer' }, missing, deleted]) } });
  assert.deepEqual(requested, [customer, missing.customerId, deleted.customerId]);
  assert.equal(peak, 1);
  assert.equal(result.ready, false);
  assert.deepEqual(result.pilots.A4.customers, { status: 'cadastros-indisponiveis', total: 3, confirmed: 1, missing: 1, deleted: 1, unverified: 0 });
});

test('a mismatched customer or transient lookup leaves the remaining records unverified and is retryable', async () => {
  const offers = [offer,
    { ...offer, id: 'second', learnerId: 'learner_second', customerId: 'cus_second' },
    { ...offer, id: 'third', learnerId: 'learner_third', customerId: 'cus_third' }];
  const failures = [
    ['resposta-inesperada', () => customerResponse('cus_someone_else')],
    ['resposta-inesperada', id => customerResponse(id, { deleted: 'true' })],
    ['consulta-indisponivel', () => new Response(null, { status: 503 })],
    ['limite-do-provedor', () => new Response(null, { status: 429 })],
  ];
  const requestEnv = { ...env, ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: JSON.stringify(offers) };
  for (const [status, fail] of failures) {
    const requested = [];
    const fetchImpl = sandboxFixture([registration(allEvents)], id => {
      requested.push(id);
      return id === 'cus_second' ? fail(id) : customerResponse(id);
    });
    const result = await runAsaasPreflight({ origin, pilots: ['A4'], env: requestEnv, fetchImpl });
    assert.equal(result.ready, false);
    assert.deepEqual(requested, [customer, 'cus_second']);
    assert.deepEqual(result.pilots.A4.customers, { status, total: 3, confirmed: 1, missing: 0, deleted: 0, unverified: 2 });
  }
  const retried = await runAsaasPreflight({ origin, pilots: ['A4'], env: requestEnv, fetchImpl: sandboxFixture([registration(allEvents)]) });
  assert.equal(retried.ready, true);
  assert.equal(retried.pilots.A4.customers.confirmed, 3);
});

test('runs only the existing webhook check for A1–A3 or an invalid A4 catalog', async () => {
  const fetchImpl = (input, options) => {
    assert.equal(new URL(input).pathname, '/v3/webhooks');
    assert.equal(options.method, 'GET');
    return Response.json({ data: [registration(allEvents)], hasMore: false });
  };
  const otherPilots = await runAsaasPreflight({ origin, pilots: ['A1', 'A2', 'A3'], env, fetchImpl });
  assert.equal(otherPilots.ready, true);
  for (const pilot of Object.values(otherPilots.pilots)) assert.deepEqual(pilot, { catalog: 'valido', webhook: 'conferido' });
  const invalid = await runAsaasPreflight({ origin, pilots: ['A4'], fetchImpl, env: { ...env, ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS: '[]' } });
  assert.equal(invalid.ready, false);
  assert.deepEqual(invalid.pilots.A4, { catalog: 'ausente-ou-invalido', webhook: 'conferido',
    issuerWallet: 'nao-verificada', recipientWallets: 'nao-verificadas' });
});

test('pagination is bounded and reports failures without leaking the provider response', async () => {
  let requests = 0;
  let response = () => Response.json({ data: [registration(allEvents)], hasMore: true });
  const options = { origin, pilots: ['A1'], env, fetchImpl() { requests++; return response(); } };
  const result = await runAsaasPreflight(options);
  assert.equal(requests, 4);
  assert.equal(result.pilots.A1.webhook, 'paginacao-incompleta');
  response = () => Response.json({ data: [], hasMore: true });
  assert.equal((await runAsaasPreflight(options)).pilots.A1.webhook, 'resposta-inesperada');
  response = () => Response.json({ errors: [{ description: 'sensitive-fixture-response' }] }, { status: 401 });
  const denied = await runAsaasPreflight(options);
  assert.equal(denied.pilots.A1.webhook, 'chave-recusada');
  assert.ok(!JSON.stringify(denied).includes('sensitive-fixture-response'));
});

test('no provider request is made for malformed input, missing credentials or a production key', async () => {
  const fetchImpl = () => assert.fail('network must stay idle');
  const options = { origin, pilots: ['A1'], fetchImpl };
  const missing = await runAsaasPreflight({ ...options, env: {} });
  assert.equal(missing.ready, false);
  assert.equal(missing.credentials.apiKey, 'ausente');
  const production = await runAsaasPreflight({ ...options, env: { ...env, ASAAS_SANDBOX_API_KEY: '$aact_prod_fixture' } });
  assert.equal(production.credentials.apiKey, 'chave-de-producao');
  assert.equal(production.pilots.A1.catalog, 'valido');
  assert.equal(production.pilots.A1.webhook, 'nao-verificado');
  const invalidToken = await runAsaasPreflight({ ...options, env: { ...env, ASAAS_SANDBOX_WEBHOOK_TOKEN: 'a'.repeat(4097) } });
  assert.equal(invalidToken.credentials.webhookToken, 'formato-invalido');
  await assert.rejects(runAsaasPreflight({ ...options, origin: 'http://fixture.example', env }));
  await assert.rejects(runAsaasPreflight({ ...options, origin: 'https://name:pass@fixture.example', env }));
  await assert.rejects(runAsaasPreflight({ ...options, pilots: ['__proto__'], env }));
});

test('the adapter returns only webhook state, typed metadata and known billing events', async () => {
  const provider = createAsaasSandbox({ apiKey: credentials.ASAAS_SANDBOX_API_KEY,
    fetchImpl: () => Response.json({ data: [registration(['CHECKOUT_PAID', 'UNRELATED_EVENT']),
      registration([], { apiVersion: '3', hasAuthToken: 'private-metadata-value' })], hasMore: false }) });
  assert.deepEqual(await provider.webhookRegistrations(webhook), [
    { enabled: true, interrupted: false, apiVersion: 3, hasAuthToken: true, events: ['CHECKOUT_PAID'] },
    { enabled: true, interrupted: false, apiVersion: null, hasAuthToken: null, events: [] },
  ]);
});
