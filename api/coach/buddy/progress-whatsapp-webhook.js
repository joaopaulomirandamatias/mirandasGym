import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const META_ID = /^\d{5,32}$/;
const SECRET = /^[A-Za-z0-9_-]{32,128}$/;
const PHONE = /^[1-9]\d{6,14}$/;
const MESSAGE_ID = /^wamid\.[A-Za-z0-9+/_-]{1,500}={0,2}$/;
const SIGNATURE = /^sha256=([a-fA-F0-9]{64})$/;
const VERIFY_COMMAND = /^BUDBOOST[ \t]+([A-Za-z0-9_-]{22})$/i;
const DELIVERY_STATUS = new Set(['sent', 'delivered', 'read', 'failed']);

const sha256 = value => createHash('sha256').update(value).digest();
const list = value => Array.isArray(value) ? value : [];
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const e164 = value => matches(PHONE, value) ? '+' + value : null;

export const whatsappWebhookOptions = env => ({
  wabaId: env.BUDDY_PROGRESS_WHATSAPP_META_WABA_ID,
  numberId: env.BUDDY_PROGRESS_WHATSAPP_META_NUMBER_ID,
  appSecret: env.BUDDY_PROGRESS_WHATSAPP_META_APP_SECRET,
  verifyToken: env.BUDDY_PROGRESS_WHATSAPP_META_VERIFY_TOKEN,
});

export function buddyWhatsAppWebhookConfig({ wabaId, numberId, appSecret, verifyToken } = {}) {
  if (!matches(META_ID, wabaId) || !matches(META_ID, numberId) ||
      !matches(SECRET, appSecret) || !matches(SECRET, verifyToken) || appSecret === verifyToken) {
    throw new TypeError('Invalid Buddy WhatsApp callback configuration.');
  }
  return { wabaId, numberId, appSecret, verifyTokenDigest: sha256(verifyToken) };
}

function whatsappTime(value, now) {
  if (!matches(/^[1-9]\d{9,10}$/, value)) return null;
  const at = Number(value) * 1000;
  return at <= now + 60_000 ? at : null;
}

// The Cloud callback is authenticated by Meta, independently of the Evolution sender.
// Read the authenticated number in the original payload before taking any action.
function processEvent(payload, config, contacts, delivery, now) {
  if (payload?.object !== 'whatsapp_business_account') return;
  const commands = [];
  const receipts = [];
  for (const entry of list(payload.entry)) {
    if (entry?.id !== config.wabaId) continue;
    for (const change of list(entry.changes)) {
      const value = change?.value;
      if (change?.field !== 'messages' || value?.metadata?.phone_number_id !== config.numberId) continue;
      for (const message of list(value.messages)) {
        const from = e164(message?.from);
        const at = whatsappTime(message?.timestamp, now);
        const text = message?.type === 'text' ? message.text?.body : null;
        if (!from || at === null || !matches(MESSAGE_ID, message?.id) || typeof text !== 'string' || text.length > 128) continue;
        const command = text.trim();
        const code = VERIFY_COMMAND.exec(command)?.[1];
        if (code) commands.push({ kind: 'verify', from, at, code });
        else if (/^SAIR$/i.test(command)) commands.push({ kind: 'leave', from, at });
      }
      for (const receipt of list(value.statuses)) {
        const from = e164(receipt?.recipient_id);
        if (!from || !matches(MESSAGE_ID, receipt?.id) || !DELIVERY_STATUS.has(receipt?.status)) continue;
        receipts.push({ messageId: receipt.id, status: receipt.status, from });
      }
    }
  }
  // An opt-out takes precedence over verification in the same signed second.
  commands.sort((a, b) => a.at - b.at || Number(a.kind === 'leave') - Number(b.kind === 'leave'));
  for (const command of commands) {
    if (command.kind === 'leave') contacts.optOut(command.from, { at: command.at });
    else contacts.acceptVerification({ from: command.from, code: command.code, at: command.at });
  }
  for (const receipt of receipts) delivery.onStatus(receipt);
}

export function createBuddyProgressWhatsAppWebhook({
  config, json, readBody, contacts, delivery, now = Date.now, onError = () => {},
}) {
  const error = (res, status, code) => json(res, status, { error: code, code });

  return {
    'GET /api/buddy/progress/whatsapp/webhook': (req, res) => {
      if (!config) return error(res, 404, 'buddy-progress-whatsapp-unavailable');
      const query = new URL(req.url, 'http://localhost').searchParams;
      const token = query.get('hub.verify_token');
      const challenge = query.get('hub.challenge');
      if (query.get('hub.mode') !== 'subscribe' || !matches(SECRET, token) ||
          !timingSafeEqual(sha256(token), config.verifyTokenDigest) || !matches(/^\d{1,64}$/, challenge)) {
        return error(res, 403, 'whatsapp-verification-refused');
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(challenge);
    },

    'POST /api/buddy/progress/whatsapp/webhook': async (req, res) => {
      if (!config) return error(res, 404, 'buddy-progress-whatsapp-unavailable');
      const header = req.headers['x-hub-signature-256'];
      const signature = typeof header === 'string' && SIGNATURE.exec(header)?.[1];
      if (!signature) return error(res, 401, 'whatsapp-signature-refused');
      if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
        return error(res, 415, 'whatsapp-encoding-refused');
      }
      const raw = await readBody(req, { bytes: true });
      const expected = createHmac('sha256', config.appSecret).update(raw).digest();
      if (!timingSafeEqual(Buffer.from(signature, 'hex'), expected)) return error(res, 401, 'whatsapp-signature-refused');

      let data;
      try { data = JSON.parse(raw.toString('utf8')); }
      catch { return error(res, 400, 'whatsapp-payload-invalid'); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return error(res, 400, 'whatsapp-payload-invalid');
      try { processEvent(data, config, contacts, delivery, now()); }
      catch {
        onError();
        return error(res, 503, 'buddy-progress-whatsapp-unavailable');
      }
      return json(res, 200, { ok: true });
    },
  };
}
