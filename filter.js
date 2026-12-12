const fs = require('fs');

// Optional: Add high-speed custom providers missing or misclassified in upstream catalog
const CUSTOM_PROVIDERS = [
  // Example: Uncomment if you have a free-tier key for SambaNova or Cerebras
  /*
  {
    slug: 'sambanova',
    name: 'SambaNova Cloud',
    base_url: 'https://api.sambanova.ai/v1',
    verified: true,
    signup: 'registration',
    category: 'permanent',
    rate_limit: '30 RPM',
    daily_limit: 'Free developer tier',
    required_params: [],
    models: [
      { id: 'Meta-Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B Instruct', context_tokens: 128000, vision: false }
    ]
  }
  */
];

// Parse human-readable context strings like "262,144", "1024K", "1.05M" into integers
function parseContextTokens(rawTokens, contextStr) {
  if (typeof rawTokens === 'number' && !Number.isNaN(rawTokens)) return rawTokens;
  if (!contextStr || typeof contextStr !== 'string') return null;

  const cleaned = contextStr.replace(/,/g, '').trim();
  const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?\b/);
  if (!match) return null;

  const num = parseFloat(match[1]);
  const unit = (match[2] || '').toUpperCase();
  if (unit === 'M') return Math.round(num * 1_000_000);
  if (unit === 'K') return Math.round(num * 1_000);
  return Math.round(num);
}

// Normalize base URL so gateway can safely append /chat/completions
function normalizeBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  return rawUrl.trim().replace(/\/+$/, '').replace(/\/infer$/, '');
}

async function main() {
  const URL = 'https://raw.githubusercontent.com/nejib1/Free-LLM/main/data/providers.json';
  const res = await fetch(URL);
  if (!res.ok) throw new Error(`Failed to fetch: ${res.status}`);
  const data = await res.json();

  const rawProviders = Array.isArray(data.providers) ? data.providers : [];

  const signupRank = { no: 3, registration: 2, phone_verification: 1 };
  const categoryRank = { permanent: 3, renewable: 2, trial_credit: 1 };
  const paidTrapRegex = /(top-up|needs \$|pay-as-you-go with a key|credit card|paid tier only)/i;

  // 1. Filter valid free cloud providers
  const validProviders = rawProviders.filter(p => {
    if (!p) return false;
    const isLocal = p.type?.toLowerCase() === 'local';
    const isOpenAICompat = p.openai_compatible === true;
    const needsCard = p.signup_requirement === 'credit_card';
    // Skip phone verification except NVIDIA NIM (works well with VN numbers)
    const needsPhone = p.signup_requirement === 'phone_verification' && p.slug !== 'nvidia-nim';
    const isFree = p.free_tier === 'truly_free' || ['permanent', 'renewable'].includes(p.category);

    // Exclude providers where creating an API key triggers pay-as-you-go billing
    const providerMeta = `${p.rate_limit || ''} ${p.daily_limit || ''}`;
    const isKeyPaidTrap = p.slug === 'ovh-ai' || /pay-as-you-go/i.test(providerMeta);

    return !isLocal && isOpenAICompat && !needsCard && !needsPhone && isFree && !isKeyPaidTrap;
  });

  // 2. Extract clean chat/vision models from upstream
  const upstreamModels = validProviders.flatMap(p => {
    const cleanUrl = normalizeBaseUrl(p.openai_base_url || p.base_url);
    if (!cleanUrl) return [];
    const requiredParams = Array.isArray(p.needs) ? p.needs : [];

    return (Array.isArray(p.models) ? p.models : [])
      .filter(m => {
        if (!m || m.id === null || m.kind !== 'chat') return false;
        if (m.free === false || m.free_tier === false) return false;
        const modelText = `${m.name || ''} ${m.id || ''} ${m.notes || ''}`;
        if (paidTrapRegex.test(modelText)) return false;
        return true;
      })
      .map(m => ({
        worker_uid: `${p.slug}::${m.id}`,
        key: m.key || `${p.slug}/${m.id}`,
        model_id: m.id,
        model_name: m.name || m.id,
        context_tokens: parseContextTokens(m.context_tokens, m.context),
        vision: Boolean(m.vision),
        provider: p.name,
        provider_slug: p.slug,
        base_url: cleanUrl,
        required_params: requiredParams,
        verified: Boolean(p.verified),
        signup: p.signup_requirement || 'unknown',
        category: p.category || 'unknown',
        rate_limit: p.rate_limit ?? null,
        daily_limit: p.daily_limit ?? null
      }));
  });

  // 3. Extract models from custom providers
  const customModels = CUSTOM_PROVIDERS.flatMap(cp => {
    const cleanUrl = normalizeBaseUrl(cp.base_url);
    if (!cleanUrl) return [];
    return (Array.isArray(cp.models) ? cp.models : []).map(m => ({
      worker_uid: `${cp.slug}::${m.id}`,
      key: m.key || `${cp.slug}/${m.id}`,
      model_id: m.id,
      model_name: m.name || m.id,
      context_tokens: m.context_tokens ?? null,
      vision: Boolean(m.vision),
      provider: cp.name,
      provider_slug: cp.slug,
      base_url: cleanUrl,
      required_params: cp.required_params || [],
      verified: Boolean(cp.verified),
      signup: cp.signup || 'registration',
      category: cp.category || 'permanent',
      rate_limit: cp.rate_limit ?? null,
      daily_limit: cp.daily_limit ?? null
    }));
  });

  // 4. Merge, deduplicate by worker_uid, and sort by priority
  const modelMap = new Map();
  for (const m of [...upstreamModels, ...customModels]) {
    modelMap.set(m.worker_uid, m);
  }

  const cleanedModels = Array.from(modelMap.values()).sort((a, b) => {
    // Prioritize providers with no extra URL placeholders (like Cloudflare {account_id})
    const aReady = a.required_params.length === 0 ? 1 : 0;
    const bReady = b.required_params.length === 0 ? 1 : 0;
    if (aReady !== bReady) return bReady - aReady;

    if (a.verified !== b.verified) return Number(b.verified) - Number(a.verified);
    const sDiff = (signupRank[b.signup] || 0) - (signupRank[a.signup] || 0);
    if (sDiff !== 0) return sDiff;
    const cDiff = (categoryRank[b.category] || 0) - (categoryRank[a.category] || 0);
    if (cDiff !== 0) return cDiff;
    return (b.context_tokens || -1) - (a.context_tokens || -1);
  });

  // 5. Build clean provider summary from active models only
  const providerMap = new Map();
  for (const m of cleanedModels) {
    if (!providerMap.has(m.provider_slug)) {
      providerMap.set(m.provider_slug, {
        slug: m.provider_slug,
        name: m.provider,
        base_url: m.base_url,
        required_params: m.required_params,
        verified: m.verified,
        signup: m.signup,
        category: m.category,
        rate_limit: m.rate_limit,
        daily_limit: m.daily_limit
      });
    }
  }
  const providerSummary = Array.from(providerMap.values());

  const output = {
    synced_at: new Date().toISOString(),
    source_updated_at: data.updated_at || null,
    total_providers: providerSummary.length,
    total_models: cleanedModels.length,
    providers: providerSummary,
    models: cleanedModels
  };

  fs.writeFileSync('clean_free_models.json', JSON.stringify(output, null, 2));
  console.log(`Synced ${providerSummary.length} providers and ${cleanedModels.length} models successfully.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
