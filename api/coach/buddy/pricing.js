const MAX_RATES = 128;
const MAX_CONFIG_LENGTH = 65_536;
const RATE_FIELDS = new Set([
  'version', 'validFrom', 'model', 'serviceTier', 'inputUsdMicrosPerMillion',
  'cachedInputUsdMicrosPerMillion', 'cacheWriteUsdMicrosPerMillion', 'outputUsdMicrosPerMillion'
]);

const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const rateKey = (model, serviceTier) => JSON.stringify([model, serviceTier]);
const invalidRates = () => new TypeError('Invalid Buddy cost tariff configuration');

function readRates(config) {
  if (config == null || (typeof config === 'string' && !config.trim())) return new Map();
  if (typeof config !== 'string' || config.length > MAX_CONFIG_LENGTH) throw invalidRates();
  let rows;
  try { rows = JSON.parse(config); }
  catch { throw invalidRates(); }
  if (!Array.isArray(rows) || rows.length > MAX_RATES) throw invalidRates();
  const rates = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).some(field => !RATE_FIELDS.has(field)) ||
        !identifier(row.version) || !identifier(row.model) || !identifier(row.serviceTier) || row.serviceTier === 'auto' ||
        !nonnegative(row.validFrom) || row.validFrom >= 8.64e15 ||
        !nonnegative(row.inputUsdMicrosPerMillion) || !nonnegative(row.cachedInputUsdMicrosPerMillion) ||
        (Object.hasOwn(row, 'cacheWriteUsdMicrosPerMillion') && !nonnegative(row.cacheWriteUsdMicrosPerMillion)) ||
        !nonnegative(row.outputUsdMicrosPerMillion)) throw invalidRates();
    const key = rateKey(row.model, row.serviceTier);
    const versions = rates.get(key) ?? [];
    if (versions.some(rate => rate.validFrom === row.validFrom || rate.version === row.version)) throw invalidRates();
    versions.push(row);
    rates.set(key, versions);
  }
  for (const versions of rates.values()) versions.sort((a, b) => b.validFrom - a.validFrom);
  return rates;
}

function splitTokens(usage, rate) {
  const { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens } = usage;
  if (!nonnegative(inputTokens) || !nonnegative(outputTokens) ||
      (cachedInputTokens != null && !nonnegative(cachedInputTokens)) ||
      (cacheWriteTokens != null && !nonnegative(cacheWriteTokens))) return null;
  const cached = cachedInputTokens ?? 0;
  const written = cacheWriteTokens ?? 0;
  if (cached > inputTokens - written) return null;
  const { inputUsdMicrosPerMillion: input, cachedInputUsdMicrosPerMillion: cache,
    cacheWriteUsdMicrosPerMillion: write = input } = rate;
  const ordinary = inputTokens - cached - written;
  // Missing subdivisions matter only when they could change the charge.
  if (ordinary > 0 && ((cachedInputTokens == null && input !== cache) || (cacheWriteTokens == null && input !== write))) return null;
  return { ordinary, cached, written, outputTokens, input, cache, write };
}

export function createBuddyPricing(config) {
  const rates = readRates(config);
  function quote(usage, dispatchedAt) {
    if (!identifier(usage?.model) || !identifier(usage?.serviceTier) || !nonnegative(dispatchedAt)) return null;
    const rate = rates.get(rateKey(usage.model, usage.serviceTier))?.find(row => row.validFrom <= dispatchedAt);
    if (!rate) return null;
    const split = splitTokens(usage, rate);
    if (!split) return null;
    const numerator = BigInt(split.ordinary) * BigInt(split.input) + BigInt(split.cached) * BigInt(split.cache) +
      BigInt(split.written) * BigInt(split.write) + BigInt(split.outputTokens) * BigInt(rate.outputUsdMicrosPerMillion);
    // Configured microdollars per million tokens become nanodollars per call.
    const costNanoUsd = (numerator + 500n) / 1000n;
    if (costNanoUsd > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return { version: rate.version, costNanoUsd: Number(costNanoUsd) };
  }

  function priceActivity(rows) {
    if (!rates.size) return rows;
    return rows.map(row => {
      const provider = row.provider;
      if (!provider?.usage || provider.price) return row;
      // A later tariff can price retained usage if its verified effective date covers the call.
      const price = quote(provider.usage, provider.dispatchedAt);
      return price ? { ...row, provider: { ...provider, price } } : row;
    });
  }

  return { configured: rates.size > 0, quote, priceActivity };
}
