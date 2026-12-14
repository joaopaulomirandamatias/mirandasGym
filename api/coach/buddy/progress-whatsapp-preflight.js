import { pathToFileURL } from 'node:url';
import { progressPilotAccounts } from './progress-pilot-accounts.js';
import { readWhatsAppProviderJson, validWhatsAppRecipient, whatsappEvolutionConfig, whatsappTransportOptions } from './progress-whatsapp-transport.js';
import { buddyWhatsAppWebhookConfig, whatsappWebhookOptions } from './progress-whatsapp-webhook.js';

const RESPONSE_LIMIT = 256 * 1024;
const VERIFIED = 'conferido';

async function getFromEvolution(config, path, fetchImpl) {
  try {
    const response = await fetchImpl(new URL(path, config.base).href, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000),
      headers: { apikey: config.apiKey, accept: 'application/json' },
    });
    if (response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.redirected || (response.status >= 300 && response.status < 400)) return { status: 'redirecionamento-recusado' };
      if (response.status === 401 || response.status === 403) return { status: 'acesso-recusado' };
      if (response.status === 404) return { status: 'nao-localizado' };
      if (response.status === 429) return { status: 'limite-do-provedor' };
      return { status: 'consulta-indisponivel' };
    }
    const data = await readWhatsAppProviderJson(response, RESPONSE_LIMIT);
    return Array.isArray(data) ? { data } : { status: 'resposta-invalida' };
  } catch {
    return { status: 'consulta-indisponivel' };
  }
}

function instanceStatus(records, instance, webhook) {
  if (!records.length) return 'nao-localizada';
  if (records.length !== 1 || records[0]?.name !== instance) return 'instancia-divergente';
  const [entry] = records;
  if (entry.integration !== 'WHATSAPP-BUSINESS') return 'instancia-fora-da-cloud';
  return entry.businessId === webhook.wabaId && entry.number === webhook.numberId ? VERIFIED : 'ids-da-meta-divergentes';
}

function templateStatus(records, { templateName, language }, central) {
  const candidates = records.filter(entry => entry?.name === templateName && entry?.language === language);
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

export async function runWhatsAppPreflight({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const report = { ready: false, config: 'incompleta-ou-invalida', pilotAccounts: 0, instance: 'nao-verificada', template: 'nao-verificado' };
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
  const query = new URLSearchParams({ instanceName: evolution.instance });
  const instances = await getFromEvolution(evolution, `/instance/fetchInstances?${query}`, fetchImpl);
  report.instance = instances.status ?? instanceStatus(instances.data, evolution.instance, webhook);
  if (report.instance !== VERIFIED) return report;

  const templates = await getFromEvolution(evolution, `/template/find/${evolution.instance}`, fetchImpl);
  site.pathname = `${site.pathname.replace(/\/+$/, '')}${(env.BASE_PATH || '').replace(/\/+$/, '')}/`;
  site.hash = '/central';
  report.template = templates.status ?? templateStatus(templates.data, evolution, site);
  report.ready = report.template === VERIFIED;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runWhatsAppPreflight();
  console.log(JSON.stringify(report));
  if (!report.ready) process.exitCode = 1;
}
