/**
 * lib/claude-model.js — which Claude model Sam talks to, and how.
 *
 * 19 Dec 2026: Gordon flagged claude-sonnet-4-6 (tentative retirement not
 * sooner than 17 Feb 2027; after retirement the API returns 404 and Sam goes
 * silent). Anthropic's recommended Sonnet replacement is claude-sonnet-5-5.
 *
 * Sonnet 5.5 differs from 4.6 in one way that matters here: a request with no
 * `thinking` field runs with adaptive thinking (slower, billed as output,
 * counts against max_tokens — pingClaude uses max_tokens 10). Sending
 * `thinking: {type: "between_tools"}` is its lowest setting: no up-front
 * thinking, which is how 4.6 behaved. 4.6 and other models reject that value,
 * so it is only sent to the model that accepts it; a rollback via
 * CLAUDE_MODEL=claude-sonnet-4-6 keeps working unchanged.
 *
 * Env:
 *   CLAUDE_MODEL — overrides the default model id
 */
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-5";

export function resolveClaudeModel(env = process.env) {
  const v = typeof env.CLAUDE_MODEL === "string" ? env.CLAUDE_MODEL.trim() : "";
  return v || DEFAULT_CLAUDE_MODEL;
}

// Extra request fields for a Claude call on `model`. Spread into every
// anthropic.messages.create({...}) call.
export function claudeThinkingParams(model) {
  if (typeof model === "string" && /^claude-sonnet-5-5(\b|$)/.test(model)) {
    return { thinking: { type: "between_tools" } };
  }
  return {};
}
