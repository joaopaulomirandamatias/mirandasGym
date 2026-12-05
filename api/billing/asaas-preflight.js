import { pathToFileURL } from 'node:url';
import { AsaasError, asaasBillingWebhookEvents, createAsaasSandbox } from './asaas.js';
import { buddySubscriptionConfig } from './buddy-subscriptions-config.js';
import { personalBillingConfig } from './config.js';
import { personalSplitConfig } from './personal-split-config.js';
import { buddyTopupConfig } from './topups-config.js';

const PATH = '/api/billing/asaas/webhook';
const PASS = 'conferido';
const TOPUPS = { flag: 'ASAAS_BUDDY_TOPUPS_SANDBOX', read: buddyTopupConfig };
const PILOTS = {
  A1: { flag: 'ASAAS_PERSONAL_SANDBOX', read: personalBillingConfig, recurring: true },
  A2: { ...TOPUPS, sources: ['individual'] },
  A3: { flag: 'ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX', read: buddySubscriptionConfig, recurring: true },
  A4: { flag: 'ASAAS_PERSONAL_SPLIT_SANDBOX', read: personalSplitConfig, recurring: true, split: true },
  A6: { ...TOPUPS, sources: ['group', 'trainer'] },
};

function webhookConfig(rows) {
  if (!rows.length) return { status: 'url-ausente', events: new Set() };
  const active = rows.filter(row => row.enabled === true && row.interrupted === false);
  if (active.length) {
    const current = active.filter(row => row.apiVersion === 3);
    // Asaas reports whether a token is registered. Verifying its value requires a real delivery.
    const authenticated = current.filter(row => row.hasAuthToken === true);
    if (authenticated.length) return { status: PASS, events: new Set(authenticated.flatMap(row => row.events)) };
    if (current.length && current.every(row => row.hasAuthToken === false)) return { status: 'token-ausente', events: new Set() };
    if (active.every(row => row.apiVersion !== null && row.apiVersion !== 3)) return { status: 'versao-incompativel', events: new Set() };
    return { status: 'metadados-nao-confirmados', events: new Set() };
  }
  if (rows.some(row => row.interrupted === true && row.enabled === true)) return { status: 'fila-interrompida', events: new Set() };
  if (rows.every(row => row.enabled === false)) return { status: 'webhook-desativado', events: new Set() };
  return { status: 'estado-nao-confirmado', events: new Set() };
}

function providerStatus(error) {
  if (error instanceof AsaasError) {
    if (error.upstreamStatus === 401) return 'chave-recusada';
    if (error.upstreamStatus === 403) return 'acesso-negado';
    if (error.upstreamStatus === 429) return 'limite-do-provedor';
    if (error.code === 'asaas-webhook-list-incomplete') return 'paginacao-incompleta';
    if (error.code === 'asaas-invalid-response') return 'resposta-inesperada';
  }
  return 'consulta-indisponivel';
}

async function checkCustomers(provider, offers, issuerVerified) {
  // Config already caps the catalog. Query each distinct customer once, without fanning out requests.
  const ids = new Set(Array.from(offers.values(), offer => offer.customerId));
  const report = { status: 'nao-verificado', total: ids.size, confirmed: 0, missing: 0, deleted: 0, unverified: ids.size };
  if (!issuerVerified) return report;

  for (const id of ids) {
    try {
      const state = await provider.customerStatus(id);
      report[state]++;
      report.unverified--;
    } catch (error) {
      return { ...report, status: providerStatus(error) };
    }
  }
  return { ...report, status: report.missing || report.deleted ? 'cadastros-indisponiveis' : PASS };
}

/** Validate candidate catalogs and check the authenticated Sandbox configuration with GETs only. */
export async function runAsaasPreflight({ origin, pilots, env = process.env, fetchImpl } = {}) {
  const site = typeof origin === 'string' && URL.parse(origin);
  const chosen = Array.isArray(pilots) && [...new Set(pilots)];
  if (!site || site.protocol !== 'https:' || site.username || site.password || site.href !== `${site.origin}/` ||
      !chosen?.length || chosen.some(pilot => !Object.hasOwn(PILOTS, pilot))) throw new Error('Informe a origem HTTPS e os pilotos A1, A2, A3, A4 ou A6.');

  const apiKey = env.ASAAS_SANDBOX_API_KEY?.trim();
  const webhookToken = env.ASAAS_SANDBOX_WEBHOOK_TOKEN?.trim();
  const keyStatus = !apiKey ? 'ausente' : /^\$aact_prod_/i.test(apiKey) ? 'chave-de-producao' : /\s/.test(apiKey) ? 'formato-invalido' : 'presente';
  const tokenStatus = !webhookToken ? 'ausente' : /^[^\r\n]{32,4096}$/.test(webhookToken) ? 'presente' : 'formato-invalido';
  const report = { ready: false, credentials: { apiKey: keyStatus, webhookToken: tokenStatus }, pilots: {} };
  const configs = new Map();
  for (const name of chosen) {
    const pilot = PILOTS[name];
    try { configs.set(name, pilot.read({ ...env, [pilot.flag]: '1' }, site.origin)); }
    catch { /* The parser is shared with the server. Keep provider and catalog data out of the report. */ }
    const config = configs.get(name);
    const catalogSources = config && pilot.sources && new Set(config.catalog.flatMap(pack => pack.sources ?? ['individual']));
    const missingSources = catalogSources ? pilot.sources.filter(source => !catalogSources.has(source)) : [];
    report.pilots[name] = { catalog: !config ? 'ausente-ou-invalido' : missingSources.length ? 'destinos-ausentes' : 'valido',
      webhook: 'nao-verificado', ...(missingSources.length ? { missingSources } : {}) };
  }
  if (keyStatus !== 'presente' || tokenStatus !== 'presente') return report;

  const provider = createAsaasSandbox({ apiKey, webhookToken, fetchImpl });
  let hook;
  try { hook = webhookConfig(await provider.webhookRegistrations(new URL(PATH, site.origin).href)); }
  catch (error) { hook = { status: providerStatus(error), events: new Set() }; }
  for (const name of chosen) {
    const entry = report.pilots[name];
    entry.webhook = hook.status;
    if (hook.status === PASS) {
      const missing = asaasBillingWebhookEvents(PILOTS[name]).filter(event => !hook.events.has(event));
      if (missing.length) {
        entry.webhook = 'eventos-ausentes';
        entry.missingEvents = missing;
      }
    }
  }

  if (report.pilots.A4) {
    const offers = configs.get('A4')?.offers;
    const offer = offers?.values().next().value;
    let status = 'nao-verificada';
    if (offer && !['chave-recusada', 'acesso-negado', 'limite-do-provedor'].includes(hook.status)) {
      try { status = (await provider.walletIds()).includes(offer.issuerWalletId) ? PASS : 'carteira-emissora-divergente'; }
      catch (error) { status = providerStatus(error); }
    }
    report.pilots.A4.issuerWallet = status;
    if (offers) report.pilots.A4.customers = await checkCustomers(provider, offers, status === PASS);
  }
  report.ready = Object.values(report.pilots).every(entry => entry.catalog === 'valido' && entry.webhook === PASS &&
    (entry.issuerWallet === undefined || (entry.issuerWallet === PASS && entry.customers?.status === PASS)));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , origin, ...pilots] = process.argv;
  try {
    const result = await runAsaasPreflight({ origin, pilots });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 1;
  } catch {
    console.error('Uso: node api/billing/asaas-preflight.js <origem HTTPS> <A1|A2|A3|A4|A6> [...]');
    process.exitCode = 2;
  }
}
