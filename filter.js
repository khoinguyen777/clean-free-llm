const fs = require('fs');

async function main() {
  const URL = 'https://raw.githubusercontent.com/nejib1/Free-LLM/main/data/providers.json';
  const res = await fetch(URL);
  if (!res.ok) throw new Error(`Failed to fetch: ${res.status}`);
  const data = await res.json();

  const rawProviders = Array.isArray(data.providers) ? data.providers : [];

  const signupRank = { no: 3, registration: 2, phone_verification: 1 };
  const categoryRank = { permanent: 3, renewable: 2, trial_credit: 1 };

  // 1. Filter valid free cloud providers
  const validProviders = rawProviders.filter(p => {
    if (!p) return false;
    const isLocal = p.type?.toLowerCase() === 'local';
    const isOpenAICompat = p.openai_compatible === true;
    const needsCard = p.signup_requirement === 'credit_card';
    // Skip phone verification except NVIDIA NIM (works well with VN numbers)
    const needsPhone = p.signup_requirement === 'phone_verification' && p.slug !== 'nvidia-nim';
    const isFree = p.free_tier === 'truly_free' || ['permanent', 'renewable'].includes(p.category);

    return !isLocal && isOpenAICompat && !needsCard && !needsPhone && isFree;
  });

  // 2. Extract and sort clean chat/vision models
  const cleanedModels = validProviders
    .flatMap(p =>
      (Array.isArray(p.models) ? p.models : [])
        .filter(m => m && m.id !== null && m.kind === 'chat')
        .map(m => ({
          key: m.key || `${p.slug}/${m.id}`,
          model_id: m.id,
          model_name: m.name || m.id,
          context_tokens: m.context_tokens ?? null,
          vision: Boolean(m.vision),
          provider: p.name,
          provider_slug: p.slug,
          base_url: p.openai_base_url || p.base_url || null,
          verified: Boolean(p.verified),
          signup: p.signup_requirement || 'unknown',
          category: p.category || 'unknown',
          rate_limit: p.rate_limit ?? null,
          daily_limit: p.daily_limit ?? null
        }))
    )
    .filter(m => m.base_url !== null)
    .sort((a, b) => {
      if (a.verified !== b.verified) return Number(b.verified) - Number(a.verified);
      const sDiff = (signupRank[b.signup] || 0) - (signupRank[a.signup] || 0);
      if (sDiff !== 0) return sDiff;
      const cDiff = (categoryRank[b.category] || 0) - (categoryRank[a.category] || 0);
      if (cDiff !== 0) return cDiff;
      return (b.context_tokens || -1) - (a.context_tokens || -1);
    });

  // 3. Extract unique active providers list for dynamic /v1/models discovery
  const providerSummary = validProviders
    .map(p => ({
      slug: p.slug,
      name: p.name,
      base_url: p.openai_base_url || p.base_url || null,
      verified: Boolean(p.verified),
      signup: p.signup_requirement || 'unknown',
      category: p.category || 'unknown',
      rate_limit: p.rate_limit ?? null,
      daily_limit: p.daily_limit ?? null
    }))
    .filter(p => p.base_url !== null);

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
