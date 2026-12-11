const fs = require('fs');

async function main() {
  const URL = 'https://raw.githubusercontent.com/nejib1/Free-LLM/main/data/providers.json';
  const res = await fetch(URL);
  if (!res.ok) throw new Error(`Failed to fetch: ${res.status}`);
  const data = await res.json();

  const signupRank = { no: 3, registration: 2, phone_verification: 1 };
  const categoryRank = { permanent: 3, renewable: 2, trial_credit: 1 };

  const cleanedModels = data.providers
    .filter(p =>
      p.type !== 'Local' &&
      p.openai_compatible === true &&
      p.free_tier === 'truly_free' &&
      p.signup_requirement !== 'credit_card'
    )
    .flatMap(p =>
      (p.models || [])
        .filter(m => m.id !== null && m.kind === 'chat')
        .map(m => ({
          key: m.key,
          model_id: m.id,
          model_name: m.name,
          context_tokens: m.context_tokens ?? null,
          vision: m.vision,
          provider: p.name,
          provider_slug: p.slug,
          base_url: p.openai_base_url || p.base_url,
          verified: p.verified,
          signup: p.signup_requirement,
          category: p.category,
          rate_limit: p.rate_limit,
          daily_limit: p.daily_limit
        }))
    )
    .sort((a, b) => {
      if (a.verified !== b.verified) return b.verified - a.verified;
      const sDiff = (signupRank[b.signup] || 0) - (signupRank[a.signup] || 0);
      if (sDiff !== 0) return sDiff;
      const cDiff = (categoryRank[b.category] || 0) - (categoryRank[a.category] || 0);
      if (cDiff !== 0) return cDiff;
      return (b.context_tokens || -1) - (a.context_tokens || -1);
    });

  const output = {
    synced_at: new Date().toISOString(),
    source_updated_at: data.updated_at,
    total_models: cleanedModels.length,
    models: cleanedModels
  };

  fs.writeFileSync('clean_free_models.json', JSON.stringify(output, null, 2));
  console.log(`Synced ${cleanedModels.length} models successfully.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
