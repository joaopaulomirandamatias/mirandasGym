import { Resolver } from 'node:dns/promises';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { domainToASCII, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createProgressEmailTransport, progressEmailSenderDomain } from './progress-email-transport.js';
import { createBuddyProgressEmailWebhook } from './progress-email-webhook.js';
import { progressPilotAccounts } from './progress-pilot-accounts.js';

const RESEND = 'https://api.resend.com/domains/';
const DOMAIN_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DNS_LABEL = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/;
const RECORD_LABEL = /^[_a-z\d](?:[_a-z\d-]{0,61}[_a-z\d])?$/;
const MAX_BYTES = 64 * 1024;
const MAX_RECORDS = 24;
const FORMAT_OK = 'formato-valido';
const INVALID = 'ausente-ou-invalido';
const ABSENT = 'ausente';
const UNKNOWN = 'nao-consultado';
const VERIFICATION = new Set(['not_started', 'pending', 'verified', 'failed', 'temporary_failure', 'partially_verified']);
const LOOKUP = { TXT: 'resolveTxt', MX: 'resolveMx', CNAME: 'resolveCname' };

function domainName(value) {
  if (typeof value !== 'string' || !value.trim() || /[\s@:?#/%\\]/.test(value)) return null;
  const name = domainToASCII(value).toLowerCase().replace(/\.$/, '');
  const labels = name.split('.');
  return name.length <= 253 && labels.length > 1 && labels.every(label => DNS_LABEL.test(label)) ? name : null;
}

const inDomain = (name, domain) => name === domain || name.endsWith(`.${domain}`);

function dnsOwner(value, domain, zone) {
  if (typeof value !== 'string' || !value.length) return null;
  const name = value === '@' ? zone : value.toLowerCase().replace(/\.$/, '');
  const owner = value === '@' || value.endsWith('.') || inDomain(name, domain) ? name : `${name}.${zone}`;
  return inDomain(owner, domain) && owner.length <= 253 && owner.split('.').every(label => RECORD_LABEL.test(label)) ? owner : null;
}

function localStatus(env) {
  const origin = URL.parse((env.ORIGIN || 'http://localhost:8080').replace(/\/+$/, '') + String(env.BASE_PATH || '').replace(/\/+$/, ''));
  const https = origin?.protocol === 'https:' && !origin.username && !origin.password && !origin.search && !origin.hash;
  let pilotAccounts = INVALID;
  let accountCount = null;
  try {
    const accounts = progressPilotAccounts(env.BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS);
    pilotAccounts = accounts ? 'restrito' : 'geral';
    accountCount = accounts?.size ?? null;
  } catch { /* Keep account IDs and parser details out of the report. */ }
  let transport = INVALID;
  let webhook = env.BUDDY_PROGRESS_EMAIL_RESEND_WEBHOOK_SECRET ? INVALID : ABSENT;
  try {
    createProgressEmailTransport({ apiKey: env.RESEND_API_KEY, from: env.BUDDY_PROGRESS_EMAIL_FROM });
    transport = FORMAT_OK;
  } catch { /* Constructing the sender performs no network request. */ }
  if (webhook !== ABSENT) {
    const noop = () => {};
    try {
      createBuddyProgressEmailWebhook({ secret: env.BUDDY_PROGRESS_EMAIL_RESEND_WEBHOOK_SECRET,
        readBody: noop, json: noop, onStatus: noop });
      webhook = FORMAT_OK;
    } catch { /* Check the local signature configuration only. */ }
  }
  const pilotEnabled = /^(1|true|yes|on)$/i.test(env.BUDDY_PROGRESS_EMAIL || '');
  return { pilotEnabled, pilotAccounts, accountCount, origin: https ? FORMAT_OK : INVALID, transport, webhook,
    outgoingConfigured: pilotEnabled && !!https && transport === FORMAT_OK && pilotAccounts !== INVALID };
}

async function providerJson(response) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) return null;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } catch { return null; }
  finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function providerDomain(id, domain, apiKey, fetchImpl) {
  if (typeof apiKey !== 'string' || !/^[!-~]{1,512}$/.test(apiKey)) return { status: 'credencial-ausente-ou-invalida' };
  try {
    const response = await fetchImpl(RESEND + id, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' } });
    if (response.redirected || !response.ok || Number(response.headers.get('content-length')) > MAX_BYTES) {
      void response.body?.cancel().catch(() => {});
      if (response.redirected || (response.status >= 300 && response.status < 400)) return { status: 'redirecionamento-recusado' };
      if (response.status === 401 || response.status === 403) return { status: 'acesso-recusado' };
      if (response.status === 404) return { status: 'nao-localizado' };
      if (response.status === 429) return { status: 'limite-do-provedor' };
      return { status: response.ok ? 'resposta-invalida' : 'consulta-indisponivel' };
    }
    const data = await providerJson(response);
    if (!data || data.object !== 'domain' || typeof data.id !== 'string' || typeof data.name !== 'string') return { status: 'resposta-invalida' };
    if (data.id.toLowerCase() !== id.toLowerCase() || domainName(data.name) !== domain) return { status: 'dominio-divergente' };
    const verification = VERIFICATION.has(data.status) ? data.status : 'desconhecido';
    const sending = ['enabled', 'disabled'].includes(data.capabilities?.sending) ? data.capabilities.sending : 'desconhecido';
    return { status: 'consultado', verification, sending, verifiedForSending: verification === 'verified' && sending === 'enabled',
      records: data.records };
  } catch { return { status: 'consulta-indisponivel' }; }
}

function exactRecords(rows, domain, zone) {
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_RECORDS) return null;
  const checks = [];
  for (const row of rows) {
    if (!row || !['DKIM', 'SPF'].includes(row.record)) continue;
    const { record, type, priority } = row;
    const owner = dnsOwner(row.name, domain, zone);
    const rawValue = row.value;
    if (!Object.hasOwn(LOOKUP, type) || !owner || typeof rawValue !== 'string' || !rawValue.length || rawValue.length > 2048) return null;
    const value = type === 'TXT' ? rawValue.replace(/^"([^\r\n]*)"$/, '$1') : domainName(rawValue);
    if (!value || (type === 'MX' && (!Number.isInteger(priority) || priority < 0 || priority > 65535))) return null;
    const matches = type === 'TXT' ? answers => answers.some(chunks => chunks.join('') === value)
      : type === 'MX' ? answers => answers.some(answer => domainName(answer.exchange) === value && answer.priority === priority)
      : answers => answers.some(answer => domainName(answer) === value);
    checks.push({ record, type, owner, matches });
  }
  return checks.length ? checks : null;
}

function defaultRecords(domain) {
  return [
    { record: 'DKIM', type: 'TXT', owner: `resend._domainkey.${domain}`,
      matches: answers => answers.some(chunks => /(?:^|;)\s*p\s*=\s*[a-z\d+/]{43,}={0,2}(?:\s*;|\s*$)/i.test(chunks.join(''))) },
    { record: 'SPF', type: 'TXT', owner: `send.${domain}`, matches: answers => answers.some(chunks =>
      /^v=spf1\b/i.test(chunks.join('')) && /(?:^|\s)include:amazonses\.com(?:\s|$)/i.test(chunks.join(''))) },
    { record: 'SPF', type: 'MX', owner: `send.${domain}`, matches: answers => answers.some(answer =>
      answer.priority === 10 && /^feedback-smtp\.[a-z\d-]+\.amazonses\.com$/.test(domainName(answer.exchange))) },
  ];
}

async function dnsCheck(checks, resolver) {
  const tasks = new Map();
  return Promise.all(checks.map(async ({ record, type, owner, matches }) => {
    const key = `${type} ${owner}`;
    let status = 'consulta-indisponivel';
    try {
      if (!tasks.has(key)) tasks.set(key, resolver[LOOKUP[type]](`${owner}.`));
      const answers = await tasks.get(key);
      status = !answers.length ? ABSENT : matches(answers) ? 'encontrado' : 'divergente';
    } catch (error) {
      if (['ENODATA', 'ENOTFOUND'].includes(error?.code)) status = ABSENT;
    }
    return { record, type, owner, status };
  }));
}

/** Compare public DNS and, only when requested, read the exact Resend domain. */
export async function runProgressEmailPreflight({ env = process.env, domain, domainId, dnsZone, expectedDns,
  fetchImpl = globalThis.fetch, resolver = new Resolver({ timeout: 2500, tries: 1 }) } = {}) {
  if ((domain !== undefined && !domainName(domain)) ||
      (dnsZone !== undefined && !domainName(dnsZone)) ||
      (domainId !== undefined && (typeof domainId !== 'string' || !DOMAIN_ID.test(domainId))) ||
      (domainId !== undefined && expectedDns !== undefined)) throw new TypeError('Opções inválidas.');
  const sender = env.BUDDY_PROGRESS_EMAIL_FROM;
  const senderDomain = domainName(progressEmailSenderDomain(sender));
  const candidate = domainName(domain);
  const report = { local: localStatus(env), senderDomain, domain: candidate || senderDomain,
    dns: { source: UNKNOWN, records: [] }, resend: { status: UNKNOWN, verifiedForSending: false } };
  const zone = domainName(dnsZone) || report.domain;
  if (dnsZone !== undefined) {
    if (!report.domain || !inDomain(report.domain, zone)) throw new TypeError('Zona DNS incompatível com o remetente.');
    report.dns.zone = zone;
  }
  if ((sender && !senderDomain) || (candidate && senderDomain && candidate !== senderDomain)) {
    report.dns.source = senderDomain ? 'dominio-do-remetente-divergente' : 'remetente-invalido';
    return report;
  }
  if (!report.domain) return report;
  if (report.domain === 'resend.dev') {
    report.dns.source = 'dominio-de-teste-do-provedor';
    return report;
  }

  let checks;
  if (expectedDns !== undefined) {
    report.dns.source = 'registros-informados';
    if (domainName(expectedDns?.name) !== report.domain || !(checks = exactRecords(expectedDns?.records, report.domain, zone))) {
      report.dns.source = 'registros-informados-invalidos';
      return report;
    }
  }
  if (domainId !== undefined) {
    const { records, ...result } = await providerDomain(domainId, report.domain, env.RESEND_API_KEY, fetchImpl);
    report.resend = { ...report.resend, ...result };
    if (result.status === 'consultado' && (checks = exactRecords(records, report.domain, zone))) report.dns.source = 'registros-do-resend';
  }
  if (!checks) {
    report.dns.source = 'sondagem-padrao';
    checks = defaultRecords(report.domain);
  }
  report.dns.records = await dnsCheck(checks, resolver);
  return report;
}

function readExpectedDns(file) {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.size > MAX_BYTES) throw new TypeError('Arquivo inválido.');
    const content = Buffer.alloc(MAX_BYTES + 1);
    const bytes = readSync(descriptor, content, 0, content.length, 0);
    if (bytes > MAX_BYTES) throw new TypeError('Arquivo inválido.');
    return JSON.parse(content.toString('utf8', 0, bytes));
  } finally { closeSync(descriptor); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { domain: { type: 'string' }, 'domain-id': { type: 'string' },
      'dns-zone': { type: 'string' }, 'dns-records': { type: 'string' } } });
    const report = await runProgressEmailPreflight({ domain: values.domain, domainId: values['domain-id'], dnsZone: values['dns-zone'],
      expectedDns: values['dns-records'] === undefined ? undefined : readExpectedDns(values['dns-records']) });
    console.log(JSON.stringify(report, null, 2));
  } catch {
    console.error('Uso: node api/coach/buddy/progress-email-preflight.js [--domain <domínio>] [--dns-zone <zona>] [--domain-id <ID Resend> | --dns-records <arquivo JSON>]');
    process.exitCode = 2;
  }
}
