export const DEFAULT_PROJECT_ID = 'prj_default';
export const DEFAULT_TOKEN_BUDGET = 250_000;

/**
 * Upper bound for a persona's system prompt, counted in characters as a person
 * counts them: one Arabic letter or one emoji is one character. It is generous
 * on purpose — every model here has a 250k-token context, so a long prompt is
 * the user's call, not an error to spring on them at save time.
 */
export const MAX_SYSTEM_PROMPT_CHARS = 100_000;
