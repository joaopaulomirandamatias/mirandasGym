import { createHmac } from 'node:crypto';
import { createBuddyProgressWhatsAppContacts } from './progress-whatsapp-contacts.js';
import { createBuddyProgressWhatsAppDelivery } from './progress-whatsapp-delivery.js';
import { createProgressWhatsAppTransport, validWhatsAppRecipient, whatsappTransportOptions } from './progress-whatsapp-transport.js';
import { buddyWhatsAppWebhookConfig, createBuddyProgressWhatsAppWebhook, whatsappWebhookOptions } from './progress-whatsapp-webhook.js';
import { progressPilotAccounts } from './progress-pilot-accounts.js';

export function createBuddyProgressWhatsApp({
  env = process.env, dataDir, secret, origin, json, readBody, readSession, userById,
  readState, readSummary, allowMonth, onError = () => {}, onDelivery, onOptOut,
}) {
  const requested = /^(1|true|yes|on)$/i.test(env.BUDDY_PROGRESS_WHATSAPP || '');
  const businessNumber = env.BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER;
  const config = whatsappWebhookOptions(env);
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
      if (!pilotAccounts?.size || !webhookConfig || !validWhatsAppRecipient(businessNumber) || site?.protocol !== 'https:' ||
          site.username || site.password || site.search || site.hash) throw new Error('WhatsApp configuration incomplete');
      transport = createProgressWhatsAppTransport(whatsappTransportOptions(env));
    } catch { onError('configuration'); }
  }

  const enabled = () => !!transport;
  const available = uid => enabled() && !!uid && pilotAccounts.has(uid);
  const digestKey = createHmac('sha256', secret).update('budboost-progress-whatsapp-v1').digest();
  const receiptScope = webhookConfig && createHmac('sha256', digestKey)
    .update(JSON.stringify(['receipt-scope', webhookConfig.wabaId, webhookConfig.numberId])).digest('hex');
  const senderIdentity = receiptScope && validWhatsAppRecipient(businessNumber) ? createHmac('sha256', digestKey)
    .update(JSON.stringify(['sender-identity', receiptScope, businessNumber])).digest('hex') : null;
  const contacts = createBuddyProgressWhatsAppContacts({
    dataDir, json, readBody, readSession, userById, digestKey, enabled: available, onError, onOptOut,
    senderIdentity, businessNumber: validWhatsAppRecipient(businessNumber) ? businessNumber : '+12025550100',
    onChange: (uid, options) => delivery.invalidate(uid, options),
  });
  const delivery = createBuddyProgressWhatsAppDelivery({
    dataDir, digestKey, userIds: () => pilotAccounts, readState, readSummary, enabled, allowMonth, onError, onDelivery,
    receiptScope, destinationFor: contacts.destinationFor,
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
      let failed = false;
      try { contacts.removeUser(uid); } catch { failed = true; onError('contact-removal'); }
      try { delivery.removeUser(uid); } catch { failed = true; onError('delivery-removal'); }
      if (failed) return false;
    },
  };
}
