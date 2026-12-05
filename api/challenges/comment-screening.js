const email = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,24}(?![a-z0-9-])/u;
const phoneWithAreaCode = /(?<![\p{L}\p{N}])(?:\+55[ .-]*)?(?:\([1-9]\d\)|[1-9]\d[ .-]+)[ .-]*(?:9[ .-]?\d{4}|[2-5]\d{3})[ .-]?\d{4}(?![\p{L}\p{N}])/u;
const compactInternationalPhone = /(?<![\p{L}\p{N}])\+55[1-9]\d(?:9\d{8}|[2-5]\d{7})(?![\p{L}\p{N}])/u;
const labeledLocalPhone = /\b(?:whatsapp|zap|telefone|celular)\s*[:=]\s*(?:9\d{4}|[2-5]\d{3})[ .-]?\d{4}(?![\p{L}\p{N}])/u;
const formattedCpf = /(?<!\d)\d{3}\.\d{3}\.\d{3}-\d{2}(?!\d)/gu;
const labeledCpf = /\bcpf\s*[:=]?\s*\d{11}(?!\d)/gu;

const abuse = [
  /\b(?:vou te matar|vou matar voce)\b(?!\s+de\s+(?:rir|susto)\b)/u,
  /\b(?:vou te espancar|vou quebrar sua cara|vou dar um tiro em voce)\b/u,
  /\b(?:voce|tu)\s+(?:e|eh|es)\s+(?:(?:um|uma)\s+)?(?:idiota|imbecil|lixo|inutil)\b/u,
  /(?:^|[.!?]\s*)vai tomar no cu\b/u,
];

const explicit = [
  /(?:^|[.!?]\s*)(?:eu\s+)?(?:me\s+)?(?:manda|mande|envie|mando|envio|vendo)\s+(?:(?:um|uma|seus|suas|meus|minhas)\s+)?(?:nudes?|fotos? pelad[oa]s?|videos? pornograficos?)\b/u,
  /(?:^|[.!?]\s*)(?:eu\s+)?(?:vendo|compre)\s+conteudo\s+(?:pornografico|sexual explicito)\b/u,
  /(?:^|[.!?]\s*)(?:eu\s+)?(?:quero|vou)\s+transar\s+com\s+voce\b/u,
];

const solicitations = [
  /(?:^|[.!?]\s*)(?:faca|envie|mande)\s+(?:um\s+)?pix\s+e\s+(?:receba|ganhe)\s+o\s+dobro\b/u,
  /(?:^|[.!?]\s*)(?:eu\s+)?(?:dobro seu pix|ganhe dinheiro (?:facil|rapido) sem trabalhar)\b/u,
  /(?:^|[.!?]\s*)(?:compre|vendo)\s+(?:seguidores|curtidas)\s+(?:agora|baratos?|por|reais|no atacado)\b/u,
  /(?:^|[.!?]\s*)invista\s+(?:agora\s+)?(?:com|e tenha)\s+(?:lucro|retorno)\s+garantido\b/u,
];

function validCpf(digits) {
  if (/^(\d)\1{10}$/u.test(digits)) return false;
  for (const size of [9, 10]) {
    let sum = 0;
    for (let index = 0; index < size; index++) sum += Number(digits[index]) * (size + 1 - index);
    if ((sum * 10 % 11) % 10 !== Number(digits[size])) return false;
  }
  return true;
}

function hasContactData(value) {
  if ([email, phoneWithAreaCode, compactInternationalPhone, labeledLocalPhone].some(pattern => pattern.test(value))) return true;
  for (const pattern of [formattedCpf, labeledCpf]) {
    for (const [candidate] of value.matchAll(pattern)) {
      if (validCpf(candidate.replace(/\D/gu, ''))) return true;
    }
  }
  return false;
}

function repeatsLink(value) {
  const counts = new Map();
  for (const [match] of value.matchAll(/\bhttps?:\/\/[^\s<>"()[\]]+/gu)) {
    const link = match.replace(/[.,!?:;]+$/u, '');
    const count = (counts.get(link) ?? 0) + 1;
    if (count === 3) return true;
    counts.set(link, count);
  }
  return false;
}

/** Returns a signal for review. The original text is untouched. */
export function screenComment(text) {
  if (typeof text !== 'string' || !text) return null;
  const value = text.normalize('NFKD')
    .replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, '')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim();
  if (hasContactData(value)) return 'privacy';
  if (abuse.some(pattern => pattern.test(value))) return 'abuse';
  if (explicit.some(pattern => pattern.test(value))) return 'explicit';
  if (solicitations.some(pattern => pattern.test(value)) || repeatsLink(value)) return 'spam';
  return null;
}
