/**
 * Claude model guard.
 *
 * Gordon flagged Sam on 19 Dec 2026: claude-sonnet-4-6 has a tentative
 * retirement of "not sooner than 17 Feb 2027". Once a model retires the
 * Messages API returns 404 and Sam goes silent for Beverly, so the default
 * must be an Active model, and every Claude call must carry the thinking
 * setting that keeps the new model's behaviour (no up-front thinking, same
 * latency and cost) the same as before.
 *
 * Run: node test/claude-model.test.mjs
 */
import { readFileSync } from "node:fs";
import { DEFAULT_CLAUDE_MODEL, resolveClaudeModel, claudeThinkingParams } from "../lib/claude-model.js";

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); if (!cond) failures++; };

// Models retired, deprecated, or flagged by Gordon as retiring within 60 days
// (Anthropic model-deprecations page, read 19 Dec 2026).
const RETIRING = [
  "claude-sonnet-4-6",
  "claude-sonnet-4-5-20250929",
  "claude-sonnet-4-20250514",
  "claude-opus-4-5-20251101",
  "claude-opus-4-1-20250805",
  "claude-opus-4-20250514",
  "claude-3-7-sonnet-20250219",
];

console.log("— default model —");
ok(DEFAULT_CLAUDE_MODEL === "claude-sonnet-5-5", `default is claude-sonnet-5-5 (got ${DEFAULT_CLAUDE_MODEL})`);
ok(!RETIRING.includes(DEFAULT_CLAUDE_MODEL), "default is not a retired or retiring model");

console.log("\n— env override —");
ok(resolveClaudeModel({}) === DEFAULT_CLAUDE_MODEL, "no CLAUDE_MODEL → default");
ok(resolveClaudeModel({ CLAUDE_MODEL: "" }) === DEFAULT_CLAUDE_MODEL, "empty CLAUDE_MODEL → default");
ok(resolveClaudeModel({ CLAUDE_MODEL: "  " }) === DEFAULT_CLAUDE_MODEL, "blank CLAUDE_MODEL → default");
ok(resolveClaudeModel({ CLAUDE_MODEL: "claude-opus-5-5" }) === "claude-opus-5-5", "explicit CLAUDE_MODEL wins");

console.log("\n— thinking params —");
ok(JSON.stringify(claudeThinkingParams("claude-sonnet-5-5")) === JSON.stringify({ thinking: { type: "between_tools" } }),
  "sonnet 5.5 → between_tools (no up-front thinking, as on 4.6)");
// A rollback to 4.6 via CLAUDE_MODEL must not send a field 4.6 rejects.
ok(JSON.stringify(claudeThinkingParams("claude-sonnet-4-6")) === "{}", "sonnet 4.6 → no thinking field (old behaviour)");
ok(JSON.stringify(claudeThinkingParams("claude-opus-5-5")) === "{}", "unknown/other model → no thinking field");
ok(JSON.stringify(claudeThinkingParams(undefined)) === "{}", "undefined → no thinking field");

console.log("\n— server.js wiring —");
const src = readFileSync(new URL("../server.js", import.meta.url), "utf8");
ok(!/["']claude-(sonnet|opus|haiku)-[0-9a-z-]+["']/.test(src), "server.js has no hard-coded Claude model id");
const calls = src.match(/anthropic\.messages\.create\(\{[\s\S]*?\n\s*\}\);/g) || [];
ok(calls.length >= 5, `found ${calls.length} Claude calls in server.js (expect ≥ 5)`);
calls.forEach((c, i) => ok(/\.\.\.CLAUDE_THINKING/.test(c), `Claude call #${i + 1} carries CLAUDE_THINKING`));
ok(!/tool_choice\s*:\s*\{\s*type\s*:\s*["'](any|tool)["']/.test(src), "no forced tool_choice (rejected by sonnet 5.5)");
ok(!/budget_tokens|\btop_[pk]\s*:/.test(src), "no thinking budgets or sampling params on Claude calls");

console.log(`\n${failures === 0 ? "ALL CLAUDE MODEL CHECKS PASSED" : `*** ${failures} CHECK(S) FAILED ***`}`);
process.exit(failures === 0 ? 0 : 1);
