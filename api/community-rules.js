import { consentHash } from './consent.js';

const VERSION = 1;
const TEXT = [
  'Respeite os outros participantes. Assédio, ameaças, discriminação, conteúdo sexual e spam são proibidos.',
  'Publique somente material que você tem direito de compartilhar. Não publique dados pessoais ou imagens de outras pessoas sem autorização.',
  'Use a opção de denunciar conteúdo impróprio e de bloquear participantes nos Desafios. O BudBoost pode retirar conteúdo e restringir publicações ou contas que violem estas regras.',
].join('\n\n');
const RULES = Object.freeze({ v: VERSION, hash: consentHash('community-rules', VERSION, TEXT), text: TEXT });

function acceptedAt(user) {
  const receipt = user.communityRules;
  return receipt?.v === RULES.v && receipt.hash === RULES.hash && Number.isSafeInteger(receipt.acceptedAt) && receipt.acceptedAt >= 0
    ? receipt.acceptedAt : null;
}

function status(user) {
  const at = acceptedAt(user);
  return { accepted: at !== null, rules: RULES, ...(at === null ? {} : { acceptedAt: at }) };
}

export function createCommunityRules({ json, readSession, readBody, saveDb, now = Date.now }) {
  const signedOut = res => json(res, 401, { code: 'not-signed-in', error: 'Entre na sua conta para consultar as regras de publicação.' });

  function requireAccepted(user, res) {
    if (acceptedAt(user) !== null) return true;
    json(res, 403, { code: 'community-rules-required',
      error: 'Abra Desafios no site do BudBoost e aceite as regras de publicação antes de publicar.', rules: RULES });
    return false;
  }

  async function get(req, res) {
    const user = readSession(req);
    if (!user) return signedOut(res);
    return json(res, 200, status(user));
  }

  async function accept(req, res) {
    const initialUser = readSession(req);
    if (!initialUser) return signedOut(res);
    const body = await readBody(req, { limit: 1024 });
    const user = readSession(req);
    if (!user || user.id !== initialUser.id) return signedOut(res);
    if (body?.accepted !== true || !Number.isSafeInteger(body.v) || typeof body.hash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(body.hash) || Object.keys(body).length !== 3) {
      return json(res, 400, { code: 'community-rules-invalid', error: 'Confirme o aceite das regras de publicação exibidas.' });
    }
    if (body.v !== RULES.v || body.hash !== RULES.hash) {
      return json(res, 409, { code: 'community-rules-changed', error: 'As regras de publicação mudaram. Leia a versão atual antes de aceitar.', rules: RULES });
    }
    if (acceptedAt(user) === null) {
      const previous = user.communityRules;
      user.communityRules = { v: RULES.v, hash: RULES.hash, acceptedAt: now() };
      try { saveDb(); }
      catch (error) {
        if (previous === undefined) delete user.communityRules;
        else user.communityRules = previous;
        throw error;
      }
    }
    return json(res, 200, status(user));
  }

  return { requireAccepted, get, accept };
}
