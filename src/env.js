// Reads settings from the Worker's environment (wrangler.jsonc "vars" plus
// secrets set in the Cloudflare dashboard). Every Worker request shares the
// same environment, so the values are loaded once and reused.
export const config = {};
let problems = null;

export function loadConfig(e) {
  if (problems) return problems;
  problems = [];
  if (!e.INSTRUCTOR_PASSWORD || e.INSTRUCTOR_PASSWORD.length < 12)
    problems.push('INSTRUCTOR_PASSWORD must be set and at least 12 characters.');
  if (!e.SESSION_SECRET || e.SESSION_SECRET.length < 32)
    problems.push('SESSION_SECRET must be set and at least 32 characters.');
  const provider = (e.AI_PROVIDER || 'cloudflare').toLowerCase();
  if (!['cloudflare', 'anthropic', 'mock'].includes(provider))
    problems.push('AI_PROVIDER must be "cloudflare", "anthropic" or "mock".');
  if (provider === 'cloudflare' && !e.AI)
    problems.push('The Workers AI binding (AI) is missing. Check the "ai" section of wrangler.jsonc.');
  if (provider === 'anthropic' && !e.ANTHROPIC_API_KEY)
    problems.push('ANTHROPIC_API_KEY is missing. Add it as a secret, or set AI_PROVIDER=mock to try the app without it.');

  Object.assign(config, {
    provider,
    apiKey: e.ANTHROPIC_API_KEY || '',
    model: e.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    ai: e.AI,
    cfModel: e.CF_AI_MODEL || '@cf/google/gemma-4-26b-a4b-it',
    // Cloudflare always serves over HTTPS, so cookies are Secure unless testing locally.
    production: e.LOCAL_DEV !== 'true',
    embedOrigins: (e.EMBED_ORIGINS || '').trim(),
    minTurns: Math.max(1, Number(e.MIN_STUDENT_TURNS) || 4),
    maxTurns: Math.max(5, Number(e.MAX_STUDENT_TURNS) || 30),
    instructorPassword: e.INSTRUCTOR_PASSWORD,
    sessionSecret: e.SESSION_SECRET,
  });
  if (problems.length) console.error('Configuration problem(s):\n- ' + problems.join('\n- '));
  return problems;
}
