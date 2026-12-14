import { pathToFileURL } from 'node:url';
import { progressPilotAccounts } from './progress-pilot-accounts.js';
import { readWhatsAppProviderJson, validWhatsAppRecipient, whatsappEvolutionConfig, whatsappTransportOptions } from './progress-whatsapp-transport.js';
import { buddyWhatsAppWebhookConfig, whatsappWebhookOptions } from './progress-whatsapp-webhook.js';

const PROVIDER_LIST_RESPONSE_LIMIT = 256 * 1024;
const META_RESPONSE_LIMIT = 8 * 1024;
const META_GRAPH = 'https://graph.facebook.com/v25.0/';
const META_TOKEN = /^[A-Za-z0-9._-]{1,4096}$/;
const MAX_META_TEMPLATE_PAGES = 4;
const META_PHONE_CHARS = /^[+0-9 ()\u00a0-]{1,64}$/u;
const META_PHONE_DISPLAY = /^\+?\d+(?:[ -]\d+)*(?: ?\(\d{1,5}\) ?\d+(?:[ -]\d+)*)?$/;
const VERIFIED = 'conferido';

async function getProviderJson(url, { headers, redirect, limit }, fetchImpl) {
  try {
    const response = await fetchImpl(url.href, {
      method: 'GET', redirect, signal: AbortSignal.timeout(10_000),
      headers: { ...headers, accept: 'application/json' },
    });
    if (response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.redirected || (response.status >= 300 && response.status < 400)) return { status: 'redirecionamento-recusado' };
      if (response.status === 401 || response.status === 403) return { status: 'acesso-recusado' };
      if (response.status === 404) return { status: 'nao-localizado' };
      if (response.status === 429) return { status: 'limite-do-provedor' };
      return { status: 'consulta-indisponivel' };
    }
    return { data: await readWhatsAppProviderJson(response, limit) };
  } catch {
    return { status: 'consulta-indisponivel' };
  }
}

function instanceStatus(records, instance, webhook) {
  if (!Array.isArray(records)) return 'resposta-invalida';
  if (!records.length) return 'nao-localizada';
  if (records.length !== 1 || records[0]?.name !== instance) return 'instancia-divergente';
  const [entry] = records;
  if (entry.integration !== 'WHATSAPP-BUSINESS') return 'instancia-fora-da-cloud';
  if (entry.businessId !== webhook.wabaId || entry.number !== webhook.numberId) return 'ids-da-meta-divergentes';
  if (entry.connectionStatus === 'open') return VERIFIED;
  if (entry.connectionStatus === 'close') return 'instancia-fechada';
  if (entry.connectionStatus === 'connecting') return 'instancia-conectando';
  return 'estado-da-instancia-desconhecido';
}

const matchesTemplate = (entry, { templateName, language }) => entry?.name === templateName && entry?.language === language;

function templateStatus(records, evolution, central) {
  if (!Array.isArray(records)) return 'resposta-invalida';
  const candidates = records.filter(entry => matchesTemplate(entry, evolution));
  if (candidates.length !== 1) return candidates.length ? 'modelo-ambiguo' : 'modelo-nao-localizado';
  const [template] = candidates;
  if (template.status !== 'APPROVED') return 'modelo-sem-aprovacao';
  if (!Array.isArray(template.components)) return 'resposta-invalida';

  const links = [];
  for (const component of template.components) {
    if (!component || (component.type === 'HEADER' && component.format !== 'TEXT')) return 'modelo-exige-parametros';
    if (typeof component.text === 'string') {
      if (/\{\{/.test(component.text)) return 'modelo-exige-parametros';
      links.push(...(component.text.match(/https:\/\/[^\s<>]+/g) ?? []).map(url => url.replace(/[.,!?)]$/, '')));
    }
    for (const button of Array.isArray(component.buttons) ? component.buttons : []) {
      if (!['URL', 'QUICK_REPLY', 'PHONE_NUMBER'].includes(button?.type)) return 'modelo-exige-parametros';
      if (button.type !== 'URL') continue;
      if (typeof button.url !== 'string' || /\{\{/.test(button.url)) return 'modelo-exige-parametros';
      links.push(button.url);
    }
  }
  return links.some(value => URL.parse(value)?.href === central.href) ? VERIFIED : 'link-da-central-ausente';
}

async function checkMetaTemplate({ token, wabaId, evolution, central }, fetchImpl) {
  const url = new URL(`${wabaId}/message_templates`, META_GRAPH);
  url.search = new URLSearchParams({ name: evolution.templateName, fields: 'name,language,status,components', limit: '100' });
  const options = { headers: { authorization: `Bearer ${token}` }, redirect: 'error', limit: PROVIDER_LIST_RESPONSE_LIMIT };
  const matches = [];
  const cursors = new Set();
  for (let page = 0; page < MAX_META_TEMPLATE_PAGES; page++) {
    const { status, data } = await getProviderJson(url, options, fetchImpl);
    if (status) return status;
    if (!Array.isArray(data?.data)) return 'resposta-invalida';
    matches.push(...data.data.filter(entry => matchesTemplate(entry, evolution)));
    if (matches.length > 1) return 'modelo-ambiguo';
    if (data.paging?.next == null) return templateStatus(matches, evolution, central);

    // Keep requests on the configured Graph endpoint. The next URL can contain credentials.
    const cursor = data.paging.cursors?.after;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 4096 || cursors.has(cursor)) break;
    cursors.add(cursor);
    url.searchParams.set('after', cursor);
  }
  return 'busca-de-modelo-incompleta';
}

async function checkMetaNumber({ token, numberId, businessNumber }, fetchImpl) {
  if (!token) return 'token-ausente';
  if (typeof token !== 'string' || !META_TOKEN.test(token)) return 'token-invalido';

  const url = new URL(numberId, META_GRAPH);
  url.searchParams.set('fields', 'id,display_phone_number');
  const result = await getProviderJson(url, {
    headers: { authorization: `Bearer ${token}` }, redirect: 'error', limit: META_RESPONSE_LIMIT,
  }, fetchImpl);
  if (result.status) return result.status;
  const { data } = result;
  if (!data || typeof data.id !== 'string' || typeof data.display_phone_number !== 'string' ||
      !META_PHONE_CHARS.test(data.display_phone_number)) return 'resposta-invalida';
  if (data.id !== numberId) return 'id-da-meta-divergente';

  const display = data.display_phone_number.replace(/[ \u00a0]+/gu, ' ').trim().replace(/ ?- ?/g, '-');
  if (!META_PHONE_DISPLAY.test(display)) return 'resposta-invalida';
  const compact = display.replace(/[ ()-]/g, '');
  const e164 = compact.startsWith('+') ? compact : '+' + compact;
  if (!validWhatsAppRecipient(e164)) return 'resposta-invalida';
  return e164 === businessNumber ? VERIFIED : 'numero-da-meta-divergente';
}

export async function runWhatsAppPreflight({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const report = { ready: false, config: 'incompleta-ou-invalida', pilotAccounts: 0, instance: 'nao-verificada',
    template: 'nao-verificado', metaNumber: 'nao-verificado' };
  let evolution, webhook, site;
  try {
    report.pilotAccounts = progressPilotAccounts(env.BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS)?.size ?? 0;
    webhook = buddyWhatsAppWebhookConfig(whatsappWebhookOptions(env));
    evolution = whatsappEvolutionConfig(whatsappTransportOptions(env));
    site = URL.parse(env.ORIGIN);
    if (!report.pilotAccounts || !validWhatsAppRecipient(env.BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER) ||
        site?.protocol !== 'https:' || site.username || site.password || site.search || site.hash) return report;
  } catch { return report; }

  report.config = VERIFIED;
  const evolutionRequest = { headers: { apikey: evolution.apiKey }, redirect: 'manual', limit: PROVIDER_LIST_RESPONSE_LIMIT };
  const query = new URLSearchParams({ instanceName: evolution.instance });
  const instances = await getProviderJson(new URL(`/instance/fetchInstances?${query}`, evolution.base), evolutionRequest, fetchImpl);
  report.instance = instances.status ?? instanceStatus(instances.data, evolution.instance, webhook);
  if (report.instance !== VERIFIED) return report;

  const templates = await getProviderJson(new URL(`/template/find/${evolution.instance}`, evolution.base), evolutionRequest, fetchImpl);
  site.pathname = `${site.pathname.replace(/\/+$/, '')}${(env.BASE_PATH || '').replace(/\/+$/, '')}/`;
  site.hash = '/central';
  report.template = templates.status ?? templateStatus(templates.data, evolution, site);
  const token = env.BUDDY_PROGRESS_WHATSAPP_PREFLIGHT_META_ACCESS_TOKEN;
  if (report.template === 'modelo-nao-localizado' && typeof token === 'string' && META_TOKEN.test(token)) {
    report.template = await checkMetaTemplate({ token, wabaId: webhook.wabaId, evolution, central: site }, fetchImpl);
  }
  if (report.template !== VERIFIED) return report;

  report.metaNumber = await checkMetaNumber({
    token,
    numberId: webhook.numberId,
    businessNumber: env.BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER,
  }, fetchImpl);
  report.ready = report.metaNumber === VERIFIED;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runWhatsAppPreflight();
  console.log(JSON.stringify(report));
  if (!report.ready) process.exitCode = 1;
}
