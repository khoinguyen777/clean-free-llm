const fs = require('fs');

async function main() {
  const URL = 'https://raw.githubusercontent.com/nejib1/Free-LLM/main/data/providers.json';
  const res = await fetch(URL);
  if (!res.ok) throw new Error(`Failed to fetch: ${res.status}`);
  const data = await res.json();

  const rawProviders = Array.isArray(data.providers) ? data.providers : [];

  const signupRank = { no: 3, registration: 2, phone_verification: 1 };
  const categoryRank = { permanent: 3, renewable: 2, trial_credit: 1 };

  // Regex to catch hidden paywalls, top-up requirements, or anonymous-only traps
  const paidTrapRegex = /(top-up|needs \$|pay-as-you-go with a key|credit card|paid tier only)/i;

  // Normalize base URL so gateway can safely append /chat/completions
  const normalizeBaseUrl = (rawUrl) => {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    return rawUrl.trim().replace(/\/+$/, '').replace(/\/infer$/, '');
  };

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

  // 2. Extract and sort clean chat/vision models
  const cleanedModels = validProviders
    .flatMap(p => {
      const cleanUrl = normalizeBaseUrl(p.openai_base_url || p.base_url);
      if (!cleanUrl) return [];

      return (Array.isArray(p.models) ? p.models : [])
        .filter(m => {
          if (!m || m.id === null || m.kind !== 'chat') return false;
          // Exclude models explicitly marked as non-free or requiring top-up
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
          context_tokens: m.context_tokens ?? null,
          vision: Boolean(m.vision),
          provider: p.name,
          provider_slug: p.slug,
          base_url: cleanUrl,
          verified: Boolean(p.verified),
          signup: p.signup_requirement || 'unknown',
          category: p.category || 'unknown',
          rate_limit: p.rate_limit ?? null,
          daily_limit: p.daily_limit ?? null
        }));
    })
    .sort((a, b) => {
      if (a.verified !== b.verified) return Number(b.verified) - Number(a.verified);
      const sDiff = (signupRank[b.signup] || 0) - (signupRank[a.signup] || 0);
      if (sDiff !== 0) return sDiff;
      const cDiff = (categoryRank[b.category] || 0) - (categoryRank[a.category] || 0);
      if (cDiff !== 0) return cDiff;
      return (b.context_tokens || -1) - (a.context_tokens || -1);
    });

  // 3. Keep only providers that still have at least 1 valid free model
  const activeSlugs = new Set(cleanedModels.map(m => m.provider_slug));
  const providerSummary = validProviders
    .filter(p => activeSlugs.has(p.slug))
    .map(p => ({
      slug: p.slug,
      name: p.name,
      base_url: normalizeBaseUrl(p.openai_base_url || p.base_url),
      verified: Boolean(p.verified),
      signup: p.signup_requirement || 'unknown',
      category: p.category || 'unknown',
      rate_limit: p.rate_limit ?? null,
      daily_limit: p.daily_limit ?? null
    }));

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
