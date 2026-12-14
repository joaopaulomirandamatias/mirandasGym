import { createHmac } from 'node:crypto';
import { createBuddyProgressWhatsAppContacts } from './progress-whatsapp-contacts.js';
import { createBuddyProgressWhatsAppDelivery } from './progress-whatsapp-delivery.js';
import { createProgressWhatsAppTransport } from './progress-whatsapp-transport.js';
import { buddyWhatsAppWebhookConfig, createBuddyProgressWhatsAppWebhook } from './progress-whatsapp-webhook.js';
import { progressPilotAccounts } from './progress-pilot-accounts.js';

const PHONE = /^\+[1-9]\d{6,14}$/;

export function createBuddyProgressWhatsApp({
  env = process.env, dataDir, secret, origin, json, readBody, readSession, userById,
  userIds, readState, readSummary, allowMonth, onError = () => {}, onDelivery, onOptOut,
}) {
  const requested = /^(1|true|yes|on)$/i.test(env.BUDDY_PROGRESS_WHATSAPP || '');
  const businessNumber = env.BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER;
  const config = {
    wabaId: env.BUDDY_PROGRESS_WHATSAPP_META_WABA_ID,
    numberId: env.BUDDY_PROGRESS_WHATSAPP_META_NUMBER_ID,
    appSecret: env.BUDDY_PROGRESS_WHATSAPP_META_APP_SECRET,
    verifyToken: env.BUDDY_PROGRESS_WHATSAPP_META_VERIFY_TOKEN,
  };
  let webhookConfig;
  let transport;
  let pilotAccounts = null;
  // A verified Meta callback can still process SAIR during a pause in outgoing delivery.
  if (Object.values(config).some(Boolean)) {
    try { webhookConfig = buddyWhatsAppWebhookConfig(config); }
    catch { onError('configuration'); }
  }
  if (requested) {
    try {
      pilotAccounts = progressPilotAccounts(env.BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS);
      const site = URL.parse(origin);
      if (!webhookConfig || !PHONE.test(businessNumber || '') || site?.protocol !== 'https:' ||
          site.username || site.password || site.search || site.hash) throw new Error('WhatsApp configuration incomplete');
      transport = createProgressWhatsAppTransport({
        origin: env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_ORIGIN,
        instance: env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_INSTANCE,
        apiKey: env.BUDDY_PROGRESS_WHATSAPP_EVOLUTION_API_KEY,
        templateName: env.BUDDY_PROGRESS_WHATSAPP_TEMPLATE,
        language: env.BUDDY_PROGRESS_WHATSAPP_LANGUAGE || 'pt_BR',
      });
    } catch { onError('configuration'); }
  }

  const enabled = () => !!transport;
  const available = uid => enabled() && !!uid && (pilotAccounts === null || pilotAccounts.has(uid));
  const digestKey = createHmac('sha256', secret).update('budboost-progress-whatsapp-v1').digest();
  const contacts = createBuddyProgressWhatsAppContacts({
    dataDir, json, readBody, readSession, userById, digestKey, enabled: available, onError, onOptOut,
    businessNumber: PHONE.test(businessNumber || '') ? businessNumber : '+12025550100',
    onChange: uid => delivery.invalidate(uid),
  });
  const delivery = createBuddyProgressWhatsAppDelivery({
    dataDir, digestKey, userIds: () => pilotAccounts ?? userIds(), readState, readSummary, enabled, allowMonth, onError, onDelivery,
    destinationFor: contacts.destinationFor,
    deliver: (message, options) => transport(message, options),
  });
  const webhook = createBuddyProgressWhatsAppWebhook({
    config: webhookConfig, json, readBody, contacts, delivery, onError: () => onError('webhook'),
  });

  return {
    enabled,
    available,
    canRevoke: contacts.canRevoke,
    tick: delivery.tick,
    routes: { ...contacts.routes, ...webhook },
    removeUser(uid) {
      try { contacts.removeUser(uid); } catch { onError('contact-removal'); }
      try { delivery.removeUser(uid); } catch { onError('delivery-removal'); }
    },
  };
}
