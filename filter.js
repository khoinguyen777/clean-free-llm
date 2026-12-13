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

const PROVIDER_PREFIX_MAP = {
  'google-ai-studio': ['gemini/', 'vertex_ai/'],
  'groq-cloud': ['groq/'],
  'cohere': ['cohere_chat/', 'cohere/'],
  'nvidia-nim': ['nvidia_nim/'],
  'cloudflare-workers-ai': ['cloudflare/'],
  'vercel-ai-gateway': ['vercel_ai_gateway/'],
  'openrouter': ['openrouter/'],
  'z-ai': ['zai/', 'zhipu/'],
  'mistral': ['mistral/'],
  'fireworks-ai': ['fireworks_ai/'],
  'together-ai': ['together_ai/'],
  'deepinfra': ['deepinfra/'],
  'cerebras': ['cerebras/'],
  'sambanova': ['sambanova/'],
  'github-models': ['github/'],
  'perplexity': ['perplexity/'],
  'deepseek': ['deepseek/'],
  'xai': ['xai/']
};

// Canonical providers in LiteLLM with the most accurate token/capability specs
const CANONICAL_LITELLM_PREFIXES = [
  'gemini/',
  'groq/',
  'together_ai/',
  'fireworks_ai/',
  'deepseek/',
  'mistral/',
  'cohere_chat/',
  'xai/'
];

const DEFAULT_SAFE_PARAMS = [
  'messages',
  'model',
  'temperature',
  'top_p',
  'max_tokens',
  'stream',
  'stop'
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

// Parse rate_limit and daily_limit strings into structured integers for Token Bucket
function parseRateLimitText(rateText, dailyText) {
  const combined = `${rateText || ''} | ${dailyText || ''}`.toLowerCase();
  let isEstimated = false;

  // RPM
  let rpm = 15;
  let rph = null;
  const rpmMatch = combined.match(/(\d+(?:,\d+)*)\s*(?:rpm|requests\/min|requests per min)/);
  const rpsMatch = combined.match(/(\d+)\s*(?:requests\/sec|rps)/);
  const rphMatch = combined.match(/(\d+(?:,\d+)*)\s*(?:requests?|calls?)\s*(?:\/|per)\s*hour/);

  if (rpmMatch) {
    rpm = parseInt(rpmMatch[1].replace(/,/g, ''), 10);
  } else if (rpsMatch) {
    rpm = parseInt(rpsMatch[1], 10) * 60;
  } else if (rphMatch) {
    rph = parseInt(rphMatch[1].replace(/,/g, ''), 10);
    rpm = Math.max(1, Math.floor(rph / 60));
  } else {
    isEstimated = true;
  }

  // TPM
  let tpm = 30_000;
  const tpmKMatch = combined.match(/(\d+(?:\.\d+)?)\s*k\s*tpm/);
  const tpmMMatch = combined.match(/(\d+(?:\.\d+)?)\s*m\s*tpm/);
  const tpmRawMatch = combined.match(/(\d+(?:,\d+)*)\s*tpm/);

  if (tpmMMatch) {
    tpm = Math.floor(parseFloat(tpmMMatch[1]) * 1_000_000);
  } else if (tpmKMatch) {
    tpm = Math.floor(parseFloat(tpmKMatch[1]) * 1_000);
  } else if (tpmRawMatch) {
    tpm = parseInt(tpmRawMatch[1].replace(/,/g, ''), 10);
  }

  // RPD
  let rpd = 500;
  const rpdMatch = combined.match(/(\d+(?:,\d+)*)\s*(?:rpd|(?:managed\s+|free\s+)?(?:requests?|calls?)\s*(?:\/|per)\s*day)/);
  const rpmonthMatch = combined.match(/(\d+(?:,\d+)*)\s*(?:api\s*)?(?:requests?|calls?)\s*(?:\/|per)\s*month/);

  if (rpdMatch && !combined.includes('per model')) {
    rpd = parseInt(rpdMatch[1].replace(/,/g, ''), 10);
    isEstimated = false;
  } else if (rpmonthMatch) {
    const monthly = parseInt(rpmonthMatch[1].replace(/,/g, ''), 10);
    rpd = Math.max(1, Math.floor(monthly / 30));
    isEstimated = false;
  } else if (rph !== null) {
    rpd = rph * 24;
    isEstimated = false;
  }

  // Lower default thresholds if limits aren't explicitly parsed to avoid 429s
  if (isEstimated && rpm === 15 && rpd === 500) {
    rpm = 5;
    rpd = 100;
  }

  // Concurrency
  let concurrent = 5;
  if (combined.includes('one request at a time') || combined.includes('one free request at a time')) {
    concurrent = 1;
  } else {
    const concMatch = combined.match(/(\d+)\s*(?:concurrent|parallel)/);
    if (concMatch) {
      concurrent = parseInt(concMatch[1], 10);
    }
  }

  return { rpm, tpm, rpd, concurrent, is_estimated: isEstimated };
}

// Normalize base URL so gateway can safely append /chat/completions
function normalizeBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  return rawUrl.trim().replace(/\/+$/, '').replace(/\/infer$/, '');
}

// Strip provider prefixes, routing tags, quantization suffixes, and normalize delimiters
function normalizeModelSlug(modelId) {
  let slug = String(modelId || '').toLowerCase().trim();

  // Strip routing tags (:free, :beta, etc.) and provider namespaces (keep final segment)
  slug = slug
    .replace(/:(free|beta|exacto|preview|extended|nitro|floor)$/g, '')
    .replace(/^.*\//, '');

  // Strip vendor prefixes when glued with dashes (e.g. meta-llama-3 -> llama-3, qwen-2.5 -> qwen2.5)
  slug = slug
    .replace(/^(meta-|mistralai-|deepseek-ai-|google-|qwen-)/, '')
    .replace(/(\d)\.(\d)/g, '$1-$2'); // 2.5 -> 2-5, 3.3 -> 3-3

  // Iteratively strip deployment/quantization/variant suffixes
  slug = slug
    .replace(/-(instruct|chat|it|turbo|preview|exp|experimental|fp8|fp16|bf16|int4|int8|awq|gptq|hf|v\d+)$/g, '')
    .replace(/-(instruct|chat|it|turbo|preview)$/g, '');

  return slug.trim();
}

// Score LiteLLM spec quality so canonical entries win collisions in normalizedIndex
function scoreLiteLLMSpec(key, spec) {
  let score = 0;
  const keyLower = key.toLowerCase();

  if (CANONICAL_LITELLM_PREFIXES.some(p => keyLower.startsWith(p))) score += 50;
  if (!keyLower.includes(':free')) score += 20;
  if (spec.max_input_tokens) score += 15;
  if (spec.supports_function_calling) score += 10;
  score += Math.min(20, spec.supported_openai_params?.length || 0);

  return score;
}

// 3-Tier Lookup against LiteLLM capability dictionary
function findLiteLLMMatch(providerSlug, modelId, litellmDict, normalizedIndex) {
  const rawIdLower = modelId.toLowerCase();
  const strippedRaw = rawIdLower.replace(/:free$/, '');

  // Tier 1: Exact provider prefix match
  const prefixes = PROVIDER_PREFIX_MAP[providerSlug] || [];
  for (const prefix of prefixes) {
    const exactCandidate = `${prefix}${rawIdLower}`;
    if (litellmDict[exactCandidate]) {
      return { key: exactCandidate, spec: litellmDict[exactCandidate], tier: 'T1_EXACT' };
    }
    const strippedCandidate = `${prefix}${strippedRaw}`;
    if (litellmDict[strippedCandidate]) {
      return { key: strippedCandidate, spec: litellmDict[strippedCandidate], tier: 'T1_EXACT' };
    }
  }

  if (litellmDict[rawIdLower]) {
    return { key: rawIdLower, spec: litellmDict[rawIdLower], tier: 'T1_EXACT' };
  }
  if (litellmDict[strippedRaw]) {
    return { key: strippedRaw, spec: litellmDict[strippedRaw], tier: 'T1_EXACT' };
  }

  // Tier 2: Normalized core model name match
  const cleanCore = normalizeModelSlug(modelId);
  const fuzzyEntry = normalizedIndex.get(cleanCore);
  if (fuzzyEntry && litellmDict[fuzzyEntry.key]) {
    return { key: fuzzyEntry.key, spec: litellmDict[fuzzyEntry.key], tier: 'T2_FUZZY' };
  }

  // Tier 3: Safe fallback
  return { key: null, spec: null, tier: 'T3_FALLBACK' };
}

async function main() {
  const FREE_LLM_URL = 'https://raw.githubusercontent.com/nejib1/Free-LLM/main/data/providers.json';
  const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/refs/heads/main/model_prices_and_context_window.json';

  const [freeRes, litellmRes] = await Promise.all([
    fetch(FREE_LLM_URL),
    fetch(LITELLM_URL)
  ]);

  if (!freeRes.ok) throw new Error(`Failed to fetch Free-LLM: ${freeRes.status}`);
  if (!litellmRes.ok) throw new Error(`Failed to fetch LiteLLM: ${litellmRes.status}`);

  const data = await freeRes.json();
  const litellmRaw = await litellmRes.json();

  // Build O(1) quality-ranked lookup index for LiteLLM chat models
  const normalizedIndex = new Map();
  for (const [key, spec] of Object.entries(litellmRaw)) {
    if (key === 'sample_spec' || !spec || typeof spec !== 'object') continue;
    if (spec.mode && spec.mode !== 'chat' && spec.mode !== 'completion') continue;

    const core = normalizeModelSlug(key);
    if (!core) continue;

    const score = scoreLiteLLMSpec(key, spec);
    const existing = normalizedIndex.get(core);

    if (!existing || score > existing.score) {
      normalizedIndex.set(core, { key, score });
    }
  }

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

  // Helper to enrich a model object with LiteLLM capabilities
  function buildEnrichedModel(meta) {
    const { key, spec, tier } = findLiteLLMMatch(
      meta.provider_slug,
      meta.model_id,
      litellmRaw,
      normalizedIndex
    );

    const contextWindow =
      meta.raw_context_tokens ??
      spec?.max_input_tokens ??
      spec?.max_tokens ??
      32_768;

    const rawMaxOut =
      spec?.max_output_tokens ??
      Math.min(8_192, Math.floor(contextWindow / 4));

    const maxOutputTokens = Math.min(contextWindow, rawMaxOut);

    const idLower = meta.model_id.toLowerCase();
    const isReasoning =
      spec?.supports_reasoning ??
      /r1|qwq|thinking|reasoner|o1|o3|gpt-oss/i.test(idLower);

    const isVision =
      meta.vision ||
      spec?.supports_vision ||
      /(?:-vl\b|vision|multimodal)/i.test(idLower);

    const isNonToolModel = /embed|whisper|tts|ocr|guard/i.test(idLower);
    const hasFunctionCalling =
      spec?.supports_function_calling ?? (tier === 'T3_FALLBACK' && !isNonToolModel);

    return {
      worker_uid: `${meta.provider_slug}::${meta.model_id}`,
      key: meta.key,
      model_id: meta.model_id,
      model_name: meta.model_name,
      provider_slug: meta.provider_slug,
      context_window: contextWindow,
      max_output_tokens: maxOutputTokens,
      capabilities: {
        vision: Boolean(isVision),
        function_calling: Boolean(hasFunctionCalling),
        parallel_function_calling: Boolean(spec?.supports_parallel_function_calling),
        reasoning: Boolean(isReasoning),
        structured_output: Boolean(spec?.supports_response_schema)
      },
      supported_openai_params:
        Array.isArray(spec?.supported_openai_params) && spec.supported_openai_params.length > 0
          ? spec.supported_openai_params
          : DEFAULT_SAFE_PARAMS,
      match_tier: tier,
      litellm_matched_key: key,
      _sort: {
        ready: meta.required_params.length === 0 ? 1 : 0,
        verified: meta.verified,
        signup: meta.signup,
        category: meta.category
      },
      _provider: {
        slug: meta.provider_slug,
        name: meta.provider_name,
        base_url: meta.base_url,
        required_params: meta.required_params,
        verified: meta.verified,
        signup: meta.signup,
        category: meta.category,
        rate_limit: meta.rate_limit,
        daily_limit: meta.daily_limit
      }
    };
  }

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
      .map(m =>
        buildEnrichedModel({
          key: m.key || `${p.slug}/${m.id}`,
          model_id: m.id,
          model_name: m.name || m.id,
          raw_context_tokens: parseContextTokens(m.context_tokens, m.context),
          vision: Boolean(m.vision),
          provider_name: p.name,
          provider_slug: p.slug,
          base_url: cleanUrl,
          required_params: requiredParams,
          verified: Boolean(p.verified),
          signup: p.signup_requirement || 'unknown',
          category: p.category || 'unknown',
          rate_limit: p.rate_limit ?? null,
          daily_limit: p.daily_limit ?? null
        })
      );
  });

  // 3. Extract models from custom providers
  const customModels = CUSTOM_PROVIDERS.flatMap(cp => {
    const cleanUrl = normalizeBaseUrl(cp.base_url);
    if (!cleanUrl) return [];
    return (Array.isArray(cp.models) ? cp.models : []).map(m =>
      buildEnrichedModel({
        key: m.key || `${cp.slug}/${m.id}`,
        model_id: m.id,
        model_name: m.name || m.id,
        raw_context_tokens: m.context_tokens ?? null,
        vision: Boolean(m.vision),
        provider_name: cp.name,
        provider_slug: cp.slug,
        base_url: cleanUrl,
        required_params: cp.required_params || [],
        verified: Boolean(cp.verified),
        signup: cp.signup || 'registration',
        category: cp.category || 'permanent',
        rate_limit: cp.rate_limit ?? null,
        daily_limit: cp.daily_limit ?? null
      })
    );
  });

  // 4. Merge, deduplicate by worker_uid, and sort by priority
  const modelMap = new Map();
  for (const m of [...upstreamModels, ...customModels]) {
    modelMap.set(m.worker_uid, m);
  }

  const sortedModels = Array.from(modelMap.values()).sort((a, b) => {
    if (a._sort.ready !== b._sort.ready) return b._sort.ready - a._sort.ready;
    if (a._sort.verified !== b._sort.verified) return Number(b._sort.verified) - Number(a._sort.verified);
    const sDiff = (signupRank[b._sort.signup] || 0) - (signupRank[a._sort.signup] || 0);
    if (sDiff !== 0) return sDiff;
    const cDiff = (categoryRank[b._sort.category] || 0) - (categoryRank[a._sort.category] || 0);
    if (cDiff !== 0) return cDiff;
    return (b.context_window || -1) - (a.context_window || -1);
  });

  // 5. Build clean provider summary & strip temp fields from models
  const providerMap = new Map();
  const matchStats = { T1_EXACT: 0, T2_FUZZY: 0, T3_FALLBACK: 0 };

  const cleanedModels = sortedModels.map(m => {
    matchStats[m.match_tier]++;
    const p = m._provider;
    if (!providerMap.has(p.slug)) {
      providerMap.set(p.slug, {
        ...p,
        parsed_limits: parseRateLimitText(p.rate_limit, p.daily_limit)
      });
    }
    const { _sort, _provider, ...cleanModel } = m;
    return cleanModel;
  });

  const providerSummary = Array.from(providerMap.values());

  const output = {
    synced_at: new Date().toISOString(),
    source_updated_at: data.updated_at || null,
    total_providers: providerSummary.length,
    total_models: cleanedModels.length,
    match_stats: matchStats,
    providers: providerSummary,
    models: cleanedModels
  };

  fs.writeFileSync('clean_free_models.json', JSON.stringify(output, null, 2));
  console.log(
    `Synced ${providerSummary.length} providers and ${cleanedModels.length} models. Match stats:`,
    matchStats
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
