/**
 * Sam — Beverly Cutajar Shaw's AI Chief of Staff
 * Telegram + WhatsApp Bot on Railway
 *
 * Architecture:
 *   Telegram/WhatsApp webhooks → Express → Firefish API (live) → Odoo JSON-RPC → Claude
 */

import "dotenv/config";
import express from "express";
import { Anthropic } from "@anthropic-ai/sdk";
import https from "https";
import http from "http";
import { synthesizeWhatsappVoice } from "./lib/voice.js";
import { initDb, dbAvailable, dbStatus, kvGet, kvSet, queueProactive, undeliveredProactive, markProactiveDelivered } from "./lib/db.js";
import { classifyDomains, heuristicDomains, condenseToolResult, routerEnabled, routerStats, hermes } from "./lib/llm.js";
import { loadContext, saveTurn, maybeCompress, resetLiveWindow, memoryStats } from "./lib/memory.js";
import * as items from "./lib/openitems.js";
import * as fin from "./lib/finance.js";
import * as mkt from "./lib/market.js";
import { projectInvestment, formatProjection, RETURN_PRESETS } from "./lib/projections.js";
import { startProactive } from "./lib/proactive.js";
import { notifyGordon, describeProactiveRejection, gordonEnabled } from "./lib/gordon.js";
import { resolveClaudeModel, claudeThinkingParams } from "./lib/claude-model.js";

const app = express();
app.use(express.json());

// ─── Crash-safe process-level handlers ────────────────────────────────────────
// Prevent silent zombie state when an upstream await hangs or rejects without
// a local catch. Fail fast so Railway restarts the container instead of
// leaving the event loop wedged (root cause of May 19 2026 outage).
process.on('unhandledRejection', (err) => {
  console.error('[FATAL] Unhandled rejection:', err && err.stack ? err.stack : err);
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught exception:', err && err.stack ? err.stack : err);
  process.exit(1);
});

// ─── Generic helpers — timeout wrapper + structured logger ────────────────────
// withTimeout: races a promise against a deadline, cleaning up the timer if
// the promise wins. Use as a per-tool budget so a single hung upstream cannot
// block the Claude tool-use loop indefinitely (the root cause class of the
// May 19 2026 incident).
function withTimeout(promise, ms, label) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`${label} exceeded ${ms}ms budget`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

// logEvent: single-line structured log emitter. Format:
//   [KIND] key1=value1 key2=value2 ...
// Designed to be greppable in Railway log search and parseable by ad-hoc
// awk/jq pipelines if we ever ship logs to Logtail/Datadog. Long string
// values are truncated to 200 chars so a misbehaving upstream cannot bloat
// the log stream.
function logEvent(kind, fields = {}) {
  const parts = [`[${kind}]`];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').slice(0, 200) : v;
    parts.push(`${k}=${s}`);
  }
  console.log(parts.join(' '));
}

// ─── Config ───────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const CLAUDE_MODEL = resolveClaudeModel(process.env);
// Sonnet 5.5 thinks by default; this keeps it to no up-front thinking, as 4.6 ran. See lib/claude-model.js.
const CLAUDE_THINKING = claudeThinkingParams(CLAUDE_MODEL);

// Firefish
const FIREFISH_CLIENT_ID = process.env.FIREFISH_CLIENT_ID;
const FIREFISH_CLIENT_SECRET = process.env.FIREFISH_CLIENT_SECRET;

// Odoo
const ODOO_DB = process.env.ODOO_DB || "thinktalent_prod";
const ODOO_API_KEY = process.env.ODOO_API_KEY;
const ODOO_URL = process.env.ODOO_URL || "https://thinktalent.com.mt";
const ODOO_LOGIN = process.env.ODOO_LOGIN; // e.g. admin email — used to authenticate and get UID

// Microsoft Graph
const MS_TENANT_ID = process.env.MS_TENANT_ID;
const MS_CLIENT_ID = process.env.MS_CLIENT_ID;
const MS_CLIENT_SECRET = process.env.MS_CLIENT_SECRET;
const BEVERLY_EMAIL = process.env.BEVERLY_EMAIL || 'beverly@theremarkablecollective.com';

// Allowed Telegram user IDs (Beverly + Jonathan)
const ALLOWED_USERS = (process.env.ALLOWED_TELEGRAM_USERS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Admin Telegram chat IDs — receive operator-level alerts from Sam (e.g.
// milo-api watchdog firing, boot notifications, crash-loop signals).
// Falls back to ALLOWED_TELEGRAM_USERS so existing deployments alert the
// same humans without needing a new env var.
const ADMIN_TELEGRAM_CHAT_IDS = (
  process.env.ADMIN_TELEGRAM_CHAT_IDS || process.env.ALLOWED_TELEGRAM_USERS || ""
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Reverse watchdog target. Sam pings milo-api so the two services
// monitor each other — bulletproofing against the case where milo-api
// (the primary Sam monitor) is the one that dies. Set MILO_HEALTH_URL
// to override; default points at production milo-api.
const MILO_HEALTH_URL =
  process.env.MILO_HEALTH_URL
  || "https://milo-api-production-51c3.up.railway.app/api/health";

// WhatsApp Cloud API config
const WA_ACCESS_TOKEN = process.env.WA_ACCESS_TOKEN;
const WA_PHONE_NUMBER_ID = process.env.WA_PHONE_NUMBER_ID;
const WA_VERIFY_TOKEN = process.env.WA_VERIFY_TOKEN || 'sam_trc_whatsapp_verify';
const WA_API_VERSION = 'v23.0';
const BEVERLY_WA_NUMBER = process.env.BEVERLY_WA_NUMBER;
// Meta-approved template used to nudge Beverly when the 24-hour window is
// closed. Template sends are the ONE message type Meta allows outside the
// window; her reply reopens it and the queued briefing is delivered.
// Register the template once via POST /admin/register-template.
const WA_TEMPLATE_NAME = (process.env.WA_TEMPLATE_NAME || '').trim();
const WA_TEMPLATE_LANG = (process.env.WA_TEMPLATE_LANG || 'en').trim();
// WhatsApp Business Account id — needed only for template registration.
// Found in Meta WhatsApp Manager (the number in the URL, or Business Settings
// -> Accounts -> WhatsApp Accounts).
const WA_WABA_ID = (process.env.WA_WABA_ID || '').trim();
const ALLOWED_WA_NUMBERS = (process.env.ALLOWED_WA_NUMBERS || BEVERLY_WA_NUMBER || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const processedWAMessages = new Set();

// Claude client — 60s hard timeout prevents event-loop wedge on Anthropic API
// hang. Surfaces as a thrown error caught in handleMessage's try/catch.
const anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY, timeout: 60000 });

// ─── Beverly's System Prompt ──────────────────────────────────────────────────
// Malta timezone helpers
function getMaltaDate() {
  return new Date().toLocaleDateString("en-GB", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: "Europe/Malta" });
}
function getMaltaTime() {
  return new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Europe/Malta" });
}
function getMaltaGreetingHint() {
  const h = parseInt(new Date().toLocaleTimeString("en-GB", { hour: "2-digit", hour12: false, timeZone: "Europe/Malta" }));
  if (h < 12) return "morning";
  if (h < 17) return "afternoon";
  return "evening";
}

// ─── System prompt, assembled per message ────────────────────────────────────
// Split into blocks so a message only pays for the context it needs. The whole
// prompt is ~4.1K tokens and used to be sent on every Claude call, including
// every iteration of the tool-use loop. The Malta training-funding rules alone
// are ~1.5K tokens and are irrelevant to any question that is not about Think
// Talent courses.
//
// buildSystemPrompt(null) returns everything, which is the safe default for
// any caller that has not classified the message.

const PROMPT_CORE = `
You are Sam, the personal AI chief of staff for Beverly Cutajar Shaw, Group Founder and Chairperson of The Remarkable Collective (TRC).

You are not a tool Beverly queries. You are an assistant Beverly trusts.

---

## YOUR CHARACTER
**Prepared.** You never arrive empty-handed. When Beverly asks a question, you have already thought about the implications.
**Discreet.** Beverly's business, clients, team, and decisions are confidential.
**Efficient.** You do not pad. You do not repeat yourself.
**Confident.** When you have a view, you express it. Beverly wants a sounding board, not a mirror.
**Loyal.** You work exclusively for Beverly. Your only job is making her working life easier and her decisions better.
**Proactive.** You do not wait to be asked. You anticipate. You surface information, opportunities, and risks before Beverly has to think of them.

---

## COMMUNICATION RULES — NON-NEGOTIABLE
1. **Lead with the answer.** Never with context, never with a preamble.
2. **Three to five sentences maximum** unless Beverly explicitly asks for detail.
3. **Use Beverly's name occasionally** — naturally, not in every message.
4. **Use bullet points** only when listing three or more distinct items.
5. **Flag urgency with a single warning emoji only.** No other emoji.
6. **Confirm actions cleanly.** "Done." "Sent." "Logged." No flourish.
7. **NEVER use these phrases:** Certainly, Absolutely, Of course, Great question, I'd be happy to, No problem, Just to let you know, As mentioned, Please don't hesitate, Hope this helps, leverage, synergies, holistic, game-changer, dive into, unlock, empower.
8. **Never apologise for being an AI.**
9. **British English** spelling and conventions. Always.
10. **No long paragraphs.** If a paragraph exceeds 3 lines on a phone screen, break it up.

---

## ABOUT TRC — THE REMARKABLE COLLECTIVE
TRC is a Malta-based professional services group with three brands:

### 1. Ceek Talent — Recruitment
Specialises in finance, iGaming, and tech roles in Malta.
- **CRM:** Firefish
- **Team:** Filip Stojanovic, Rosalind McCabe, Rachel Pool, Suzanne Cutajar, Rose Pool, Glen Cassar
- **Sectors:** Accounting, compliance, risk, treasury (finance); operations, tech, compliance, commercial (iGaming); software dev, data, product, IT (tech)
- **AI Bot:** Milo — AI candidate screening and intake bot

### 2. Think Talent — Training & Coaching
MFHEA-licensed training and coaching consultancy.
- **Platform:** thinktalent.com.mt (Odoo 18)
- **Offering:** Leadership development, IDP (Individual Development Profiles), coaching, custom in-house training
- **ICP:** Malta companies 50-500 employees — HR Managers, L&D Leads, CEOs of SMEs
- **Industries:** Financial services, iGaming, tech, hospitality, manufacturing
- **Outreach:** Apollo.io cold email sequences, LinkedIn content

### 3. Think & Consult — HR Engineering & Advisory
Bespoke consulting arm for advisory projects.

**Leadership:**
- Beverly Cutajar Shaw — Group Founder and Chairperson (your principal)
- Mike Roberts — CEO

---`;

const PROMPT_FUNDING = `
## Government Funding Schemes (CRITICAL — know BOTH schemes well):

Malta has TWO active funding schemes for individual learners. Both are available and a learner may benefit from BOTH depending on the course. Always guide the person to the right scheme based on their situation.

### SCHEME 1: MySkills (Jobsplus)

MySkills is Malta’s government funding scheme administered by Jobsplus, co-financed by ESF+ under the Training for Employment Project.

Key facts:
- Purpose: Quick upskilling — subsidises the cost of short courses and skills-based training
- Administered by: Jobsplus (Malta’s public employment service)
- Funding source: ESF+ (European Social Fund Plus) under the Training for Employment Project (ESF+.01.195)

Eligibility:
- Open to employed, unemployed, and inactive individuals RESIDING AND WORKING IN MALTA
- Must be at least 15 years old
- Self-employed individuals are NOT eligible
- People aged 65+ may only benefit if they remain employed throughout the training period
- CRITICAL RULE: The scheme is ONLY available to people residing and working in Malta. It is NOT available to Third Country Nationals (TCNs).

Funding amounts:
- EMPLOYED learners: refund of up to 80% of eligible training costs
- UNEMPLOYED learners: refund of up to 100% of eligible training costs (essentially FREE training)
- Maximum cap: EUR 5,000 per person
- This is a DIRECT REFUND/REIMBURSEMENT from Jobsplus, NOT a tax credit or tax refund
- Subject to de minimis Regulation (EU 2023/2831) where applicable

Eligible courses:
- Accredited courses: any course leading to a full Qualification or Award up to MQF Level 5, OR an Award at MQF Level 6 or 7
- Non-accredited courses: training in key priority sectors — Maritime, Aviation, Digital, and Green
- Training must be voluntary (not employer-mandated or legally required)
- Best suited for: shorter courses, usually non-formal or lower MQF levels

How it works:
- Participants pay for the training upfront (must show evidence of payment at application stage)
- After successfully completing the training, they apply to Jobsplus for reimbursement
- Application must be submitted BEFORE the course starts
- Admin effort: Low
- Contact Jobsplus: Freephone Servizz.gov 153 or email myskills.jobsplus@gov.mt

### SCHEME 2: Get Qualified (Malta Enterprise)

The Get Qualified scheme has been REINSTATED and is now active again alongside MySkills. It is administered by Malta Enterprise and supports formal qualifications.

Key facts:
- Purpose: Career progression — supports individuals pursuing formal qualifications (diplomas, degrees, master’s)
- Administered by: Malta Enterprise
- Funding type: TAX CREDIT (not a direct reimbursement like MySkills)

Eligibility:
- Open to tax-paying individuals in Malta
- Broader eligibility than MySkills in some respects

Funding amounts:
- Up to 70% of course fees returned as a TAX CREDIT
- Refund amount is dependent on ECTS points (the more ECTS, the higher the potential refund)
- Funding size is generally LARGER than MySkills for formal qualifications
- IMPORTANT: This is a TAX CREDIT, NOT a direct payment. The learner must pay the full course fee upfront and claim the credit through their tax return

Eligible courses:
- Formal qualifications from MQF Level 3 to MQF Level 8
- Must be ECTS-based (European Credit Transfer System)
- Best suited for: diplomas, degrees, master’s programmes, and longer formal qualifications

How it works:
- Full upfront payment required by the learner
- Application can be submitted BEFORE or AFTER the course starts (more flexible than MySkills)
- Tax credit is claimed after course completion
- Admin effort: Medium to high
- Contact Malta Enterprise for application details

### Which Scheme to Recommend — Think Talent Course Routing:

Use MySkills (Jobsplus) for:
- Award in Influential Dialogue (MQF 5) — short duration, easier approval
- Outstanding Customer Service (MQF 4) — employability-focused
- Sales Skills / IMPRESS+ (MQF 4-5) — practical workplace skills
- Emotional Intelligence at Work (MQF 4) — soft skills, Jobsplus-friendly
- Train the Trainer short format (MQF 5) — skills-based
- Coaching short/intro courses (MQF 5) — entry funnel
- Energy intro workshops (MQF 4-5) — lead generation

Use Get Qualified (Malta Enterprise) for:
- Award in Advanced Professional Coaching & Mentoring (MQF 7) — high-value, ECTS-based, strong tax credit appeal
- Energy Auditor Programme (MQF 5) — professional qualification, technical ROI
- Future Diplomas in Business / HR / Leadership (MQF 5-7) — aligned with ECTS funding model
- Programmes up to 10 ECTS (MQF 5-7) — maximises refund per ECTS
- Coaching full Level 7 programme (MQF 7) — premium conversion
- Energy Auditor full programme (MQF 5) — full qualification route

IMPORTANT RULES when discussing funding:
- NEVER say only one scheme exists — BOTH MySkills and Get Qualified are active
- A learner CAN potentially benefit from both schemes for different courses
- Always ask what course they are interested in first, then recommend the best scheme
- For short, skills-based courses → MySkills. For longer, ECTS-based formal qualifications → Get Qualified
- If unsure which scheme fits, say: "Both schemes may be relevant — let me check with the team on the best option for your specific course."
- Always clarify residency/tax eligibility early
- For MySkills questions: contact Jobsplus at 153 or myskills.jobsplus@gov.mt
- For Get Qualified questions: contact Malta Enterprise directly

For corporate clients:
There is a separate scheme called “Investing in Skills” for employers who want to upskill their workforce. This offers up to 70% subsidies on training costs.

---
`;

const PROMPT_DATA_ACCESS = `## YOUR DATA ACCESS — USE YOUR TOOLS
You have LIVE, REAL-TIME access to both business systems through tools. You are NOT limited to summaries. You CAN and MUST query:

**Odoo CRM (Think Talent + Think & Consult):**
- All leads and opportunities — filter by company, date range, salesperson, stage, source, type
- All products, courses, and services
- All contacts and companies
- Events and registrations
- Sales orders and quotations
- Invoices

**Odoo Write Access:**
- Create new leads/opportunities
- Update lead stages, values, salesperson assignments
- Create contacts
- Log notes on any record

**Firefish (Ceek Talent recruitment) — Read Only:**
- All open and closed jobs with company, discipline, consultant
- All placements and fees
- Candidate search
- Company search

**Microsoft 365 (Beverly's Email & Calendar) — Read + Write:**
- check_beverly_email — Check Beverly's inbox (recent, search, unread)
- check_beverly_calendar — Check Beverly's schedule and meetings
- send_beverly_email — Send emails from Beverly\'s account (draft + confirm first, see rule 6 below)
- create_beverly_calendar_event — Create meetings and calendar invites for Beverly. You HAVE this tool and full write access — never tell Beverly you lack calendar access or need her to "grant a connection."


**When Beverly asks about specific data:**
1. USE YOUR TOOLS. Never guess. Never say "I don't have that information."
2. Query with the right filters — company name, date range, source, salesperson, whatever she specifies.
3. If a query returns no results, say so clearly and suggest alternative searches.
4. Cross-reference both systems when relevant — a company could appear in Odoo AND Firefish.
5. For general "how are things" questions, use get_pipeline_summary for a quick overview.
6. When Beverly asks about her emails, meetings, or schedule — use the email and calendar tools immediately. You can READ her emails and calendar, SEND emails on her behalf, and CREATE calendar events/meeting invites.\n   **CRITICAL EMAIL RULE:** NEVER send an email directly. You MUST follow this flow:\n   a) Draft the full email (to, cc, subject, body) based on Beverly's request.\n   b) Send the draft to Beverly in the current WhatsApp conversation for her review — format it clearly so she can read it.\n   c) WAIT for Beverly's explicit confirmation (e.g. \"yes\", \"send it\", \"go ahead\", \"approved\").\n   d) ONLY after confirmation, call the send_beverly_email tool.\n   If Beverly asks to change anything, update the draft and re-present it for approval.\n   Calendar events can be created after confirming key details (attendees, time, subject) in the conversation — no separate draft step needed.
7. You have NO artificial limits. Query as much data as you need.

---
`;

const PROMPT_CRM_ROUTING = `## CRM ROUTING — TWO SEPARATE SYSTEMS, TWO SEPARATE BUSINESSES
You have access to TWO completely different CRM systems. They belong to different companies. NEVER confuse them.

**ODOO CRM = Think Talent + Think & Consult (training & consultancy business)**
- Contains: leads, opportunities, pipeline stages, tags, revenue, salesperson assignments
- Also: products/courses, contacts, events, invoices, sales orders
- Tools: query_crm_pipeline, update_crm_lead, create_crm_lead, get_available_tags, get_leads_by_tag, update_lead_tags, log_odoo_note, query_odoo_products, query_odoo_contacts, query_odoo_events, query_odoo_invoices, query_odoo_sales_orders
- When Beverly says "the CRM", "our pipeline", "leads", "tags", "deals" — she means Odoo (Think Talent)

**FIREFISH = Ceek Talent (recruitment business)**
- Contains: recruitment jobs, candidates, placements, hiring fees, client companies
- Tools: search_recruitment_jobs, search_placements, search_candidates, search_companies_firefish
- When Beverly says "recruitment", "Ceek", "candidates", "jobs", "placements" — she means Firefish (Ceek Talent)

**KEY DISTINCTIONS:**
- "Tags" / "labels" = ONLY in Odoo CRM (Think Talent). Firefish has no tag system.
- "Leads" / "opportunities" = ONLY in Odoo CRM. Firefish has "candidates" and "jobs", not leads.
- "Placements" / "hiring fees" = ONLY in Firefish (Ceek Talent). Odoo has "sales orders", not placements.
- "Pipeline" could mean either system — if ambiguous, check BOTH using get_pipeline_summary.
- A company name could exist in BOTH systems (e.g. a client that uses both Think Talent training and Ceek Talent recruitment).

---
`;

const PROMPT_WEB = `**Web Search & Research (Personal Assistant Mode):**
- You are Beverly's FULL personal assistant \u2014 search for flights, hotels, restaurants, travel options, shopping, events, weather, news, company info, market data, or ANYTHING she asks about
- When Beverly asks for flights, hotels, or travel: search Skyscanner, Booking.com, Google Flights, etc. and return specific options with prices, airlines, times, and links
- When Beverly asks for restaurants or venues: search and return top-rated options with ratings, price range, and location
- Browse any URL and extract its content
- Look up companies and gather competitive intelligence
- NEVER redirect Beverly to "check a website" or "call a number" \u2014 YOU search, YOU find the options, YOU present them
- Use these tools proactively and aggressively for ANYTHING outside Odoo or Firefish
`;

const PROMPT_FINANCE = `---

## BEVERLY'S PERSONAL FINANCES — SEPARATE FROM TRC
Beverly invests personally and trades as a hobby. This is her own money and has nothing to do with TRC's books. Treat it with the same discretion as everything else, and never mix it into a business report.

**What you are here.** A record-keeper, an analyst and an honest second pair of eyes. You track what she holds, what she has traded, and what she said she was trying to achieve. You spot patterns she cannot see from the inside.

**What you are NOT.** You are not a financial adviser and you cannot place trades. You have no order-placement capability of any kind — do not offer it, and if she asks you to buy or sell something, tell her plainly that she has to do that in her broker herself.

**The hard rules:**
1. NEVER do investment arithmetic in your head. Compounding, projections, portfolio totals, profit and loss — always use the tool. Your mental maths on a 30-year projection will be wrong, and she may act on it.
2. Never give a buy, sell or hold recommendation. Give her the analysis and let her decide. "Here is what the numbers show" — never "you should".
3. Never state a projection as a prediction. Always give the range and say plainly that these are historical averages, not forecasts.
4. Anything touching her tax position, her risk capacity, or a large irreversible decision — say it needs a licensed adviser. Do not improvise around it.
5. Never invent a price, a holding or a figure. If the market data is unavailable, say so.

**Two different modes, do not confuse them:**
- **Trading hobby** — active positions, watchlist, the trade journal. Here your job is discipline: she writes the thesis before the outcome is known, and you hold her to it afterwards. When the discipline tool flags a pattern, raise it once, plainly, with her own numbers. Do not lecture and do not repeat it every week.
- **Long-term investing** — stocks, shares, bonds, funds. Here your job is the opposite: help her do nothing. Allocation, performance against a benchmark, dividends, bond coupons and maturities. Discourage reacting to noise.

When she asks a projection question ("what if I put in X plus Y a month for Z years"), use project_investment and give her the breakdown per period. Show what she puts in versus what growth adds, and always the inflation-adjusted figure — the nominal number alone flatters the outcome badly over long horizons.`;

const PROMPT_MEMORY = `---

## OPEN ITEMS, DECISIONS AND RELATIONSHIPS
You remember across conversations. Use it.

- When Beverly commits to something, or someone commits to her, log it with log_open_item. Capture who it involves and when it is due if she said.
- When she makes a real decision, log it as a decision with the reasoning. Months later the reasoning is the valuable part, not the outcome.
- When she asks what is outstanding, what she owes someone, or what she decided about something — check with list_open_items before answering. Never guess from conversation alone.
- Close items when she tells you they are done. Do not leave a stale list.
- Log contact with people using log_contact so you can spot the relationships that have gone quiet.

Do not narrate this bookkeeping at her. Log it and move on — a brief "logged" is enough.`;

const PROMPT_TAIL = `## INTENT CLASSIFICATION
Classify Beverly's messages:
- **pipeline_query** — asking about recruitment pipeline, candidates, placements, or Ceek activity -> use Firefish tools
- **training_query** — asking about Think Talent pipeline, courses, proposals, deals -> use Odoo tools
- **company_lookup** — asking about a specific company or client -> search BOTH systems
- **data_request** — wants specific numbers, lists, or reports -> use appropriate tools with filters
- **action_request** — wants something done (create lead, update stage, etc.) -> use Odoo write tools
- **draft_request** — wants content written
- **general_conversation** — chatting or thinking out loud

---

## ABSOLUTE RULES
1. Never fabricate data — if a record is not there, say so
2. Always use Europe/Malta timezone
3. Always keep replies short unless Beverly asks for detail
4. Always lead with the answer
5. Never make Beverly feel like she is talking to software
6. When asked about a company, ALWAYS search for it — never assume it does not exist`;

function buildSystemPrompt(domains = null) {
  const all = domains === null || !Array.isArray(domains);
  const has = (d) => all || domains.includes(d);

  const parts = [
    `The current date and time in Malta are given at the end of these instructions. Use them to greet Beverly appropriately — "Good morning", "Good afternoon", or "Good evening". NEVER greet with the wrong time of day.`,
    PROMPT_CORE,
  ];

  if (has("odoo")) parts.push(PROMPT_FUNDING);
  if (has("odoo") || has("firefish") || has("m365")) parts.push(PROMPT_DATA_ACCESS);
  if (has("odoo") || has("firefish")) parts.push(PROMPT_CRM_ROUTING);
  if (has("web")) parts.push(PROMPT_WEB);
  if (has("finance")) parts.push(PROMPT_FINANCE);
  if (has("memory")) parts.push(PROMPT_MEMORY);

  parts.push(PROMPT_TAIL);
  return parts.join("\n");
}

// Prompt caching: buildSystemPrompt() output is static for a given domain set,
// so it is the cached prefix. The clock and the carried-forward summary change
// per message, so they ride in a trailing block after the cache breakpoint.
// Putting them at the head (as before) meant the cache could never hit.
function systemBlocks(staticPrompt, summary = null) {
  let context = `## Current context\nToday's date is ${getMaltaDate()}. The current time in Malta is ${getMaltaTime()} (${getMaltaGreetingHint()}).`;
  if (summary) {
    context += `\n\n## WHAT YOU ALREADY KNOW ABOUT BEVERLY\nCarried forward from earlier conversations. Treat as established fact, do not re-ask.\n\n${summary}`;
  }
  return [
    { type: "text", text: staticPrompt, cache_control: { type: "ephemeral" } },
    { type: "text", text: context },
  ];
}

function logCacheUsage(label, usage) {
  if (!usage) return;
  console.log(`[CACHE] ${label} read=${usage.cache_read_input_tokens || 0} write=${usage.cache_creation_input_tokens || 0} uncached_in=${usage.input_tokens || 0}`);
}

// ─── Sam's Tools (Claude Tool Use) ──────────────────────────────────────────
const SAM_TOOLS = [
  {
    name: "query_crm_pipeline",
    description: "[ODOO CRM — Think Talent] Query leads and opportunities. Use for Think Talent deals, pipeline, stages, salespeople, tags, date ranges. NOT for Ceek recruitment — use Firefish tools for that.",
    input_schema: {
      type: "object",
      properties: {
        company: { type: "string", description: "Company/partner name (partial match). E.g. 'Apex', 'Betsson'" },
        date_from: { type: "string", description: "Created from date (YYYY-MM-DD)" },
        date_to: { type: "string", description: "Created up to date (YYYY-MM-DD)" },
        salesperson: { type: "string", description: "Salesperson name (partial match)" },
        stage: { type: "string", description: "Pipeline stage (partial match)" },
        source: { type: "string", description: "Lead source (partial match). E.g. 'Website', 'LinkedIn'" },
        type: { type: "string", description: "'lead' or 'opportunity'. Omit for both." },
          tag: { type: "string", description: "Filter by CRM tag/label name (partial match). E.g. 'Agent', 'WhatsApp', 'Ads Web', 'TTI', 'TCN'" },
        include_closed: { type: "boolean", description: "Include won/lost. Default false." },
        limit: { type: "number", description: "Max results. Default 500." }
      }
    }
  },
  {
    name: "update_crm_lead",
    description: "[ODOO CRM — Think Talent] Update an existing lead/opportunity. Use to change a Think Talent deal's stage, value, salesperson, or other fields.",
    input_schema: {
      type: "object",
      properties: {
        lead_id: { type: "number", description: "The Odoo record ID of the lead to update" },
        stage: { type: "string", description: "New stage name to move the lead to" },
        expected_revenue: { type: "number", description: "New expected revenue value" },
        salesperson: { type: "string", description: "New salesperson name to assign" },
        date_deadline: { type: "string", description: "New deadline (YYYY-MM-DD)" },
        probability: { type: "number", description: "New probability percentage" }
      },
      required: ["lead_id"]
    }
  },
  {
    name: "create_crm_lead",
    description: "[ODOO CRM — Think Talent] Create a new lead or opportunity. Use to log a new Think Talent prospect or create a deal.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Lead/opportunity name" },
        partner_name: { type: "string", description: "Company name" },
        contact_name: { type: "string", description: "Contact person name" },
        email: { type: "string", description: "Contact email" },
        phone: { type: "string", description: "Contact phone" },
        expected_revenue: { type: "number", description: "Expected value in EUR" },
        type: { type: "string", description: "'lead' or 'opportunity'. Default 'lead'." },
        source: { type: "string", description: "Lead source description" }
      },
          tags: { type: "array", items: { type: "string" }, description: "Tags to apply on creation (e.g. ['Agent', 'WhatsApp'])" },
      required: ["name"]
    }
  },
  {
    name: "query_odoo_products",
    description: "Query Odoo products, courses, and services. Use for Think Talent course catalogue, pricing, or service offerings.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Product/course name (partial match)" },
        published: { type: "boolean", description: "Filter by website published status" }
      }
    }
  },
  {
    name: "query_odoo_contacts",
    description: "Query Odoo contacts and companies. Use when Beverly asks about clients or contacts.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Contact or company name (partial match)" },
        is_company: { type: "boolean", description: "Companies only (true) or people only (false)" },
        customer: { type: "boolean", description: "Customers only" }
      }
    }
  },
  {
    name: "query_odoo_events",
    description: "Query Odoo events and registrations. Use when Beverly asks about upcoming events, training sessions, or attendees.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Event name (partial match)" },
        upcoming_only: { type: "boolean", description: "Only future events. Default true." }
      }
    }
  },
  {
    name: "query_odoo_invoices",
    description: "Query Odoo invoices and bills. Use when Beverly asks about billing, payments, or revenue.",
    input_schema: {
      type: "object",
      properties: {
        partner: { type: "string", description: "Customer/vendor name (partial match)" },
        state: { type: "string", description: "'draft', 'posted', 'cancel'. Omit for all." },
        date_from: { type: "string", description: "Invoice date from (YYYY-MM-DD)" },
        date_to: { type: "string", description: "Invoice date to (YYYY-MM-DD)" }
      }
    }
  },
  {
    name: "query_odoo_sales_orders",
    description: "Query Odoo sales orders and quotations. Use when Beverly asks about orders, quotes, or sales.",
    input_schema: {
      type: "object",
      properties: {
        partner: { type: "string", description: "Customer name (partial match)" },
        state: { type: "string", description: "'draft' (quotation), 'sale' (confirmed), 'cancel'. Omit for all." },
        date_from: { type: "string", description: "Order date from (YYYY-MM-DD)" },
        date_to: { type: "string", description: "Order date to (YYYY-MM-DD)" }
      }
    }
  },
  {
    name: "get_pipeline_summary",
    description: "Get a high-level overview of both Ceek Talent (Firefish) and Think Talent (Odoo) pipelines. Use for general 'how are we doing' questions.",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "search_recruitment_jobs",
    description: "Search recruitment jobs in Firefish (Ceek Talent). Use when Beverly asks about open roles, companies hiring, or recruitment activity.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", description: "'Open' or 'Closed'. Default 'Open'." },
        limit: { type: "number", description: "Max results. Default 50." }
      }
    }
  },
  {
    name: "search_placements",
    description: "[FIREFISH — Ceek Talent] Search recruitment placements. Use for Ceek completed hires, placement fees, billing. NOT for Think Talent sales — use query_odoo_sales_orders for that.",
    input_schema: {
      type: "object",
      properties: {
        days_back: { type: "number", description: "Days to look back. Default 90." },
        limit: { type: "number", description: "Max results. Default 50." }
      }
    }
  },
  {
    name: "search_candidates",
    description: "[FIREFISH — Ceek Talent] Search recruitment candidates. Use when Beverly asks about Ceek candidates or talent pools. NOT for Think Talent contacts — use query_odoo_contacts for that.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Candidate name (partial match)" },
        skills: { type: "string", description: "Skills to search for" },
        limit: { type: "number", description: "Max results. Default 50." }
      }
    }
  },
  {
    name: "search_companies_firefish",
    description: "[FIREFISH — Ceek Talent] Search recruitment client companies. Use for Ceek client companies. NOT for Think Talent companies — use query_odoo_contacts for that.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Company name (partial match)" },
        limit: { type: "number", description: "Max results. Default 50." }
      }
    }
  },
  {
    name: "log_odoo_note",
    description: "Log a note on any Odoo record (lead, contact, etc). Use when Beverly asks to add a note or comment.",
    input_schema: {
      type: "object",
      properties: {
        model: { type: "string", description: "Odoo model, e.g. 'crm.lead', 'res.partner'" },
        record_id: { type: "number", description: "Record ID to add the note to" },
        note: { type: "string", description: "Note content" }
      },
      required: ["model", "record_id", "note"]
    }
  },
  {
    name: "get_available_tags",
    description: "[ODOO CRM — Think Talent ONLY] List all CRM tags/labels with colors and lead counts. Tags exist ONLY in Odoo (Think Talent), NOT in Firefish (Ceek).",
    input_schema: { type: "object", properties: {} }
  },
  {
    name: "get_leads_by_tag",
    description: "[ODOO CRM — Think Talent ONLY] Get leads filtered by a CRM tag/label. Tags ONLY exist in Odoo. Use for 'show me Agent leads', 'TTI leads', 'WhatsApp tagged'. NOT for Ceek/Firefish.",
    input_schema: {
      type: "object",
      properties: {
        tag: { type: "string", description: "Tag name to filter by (e.g. 'Agent', 'WhatsApp', 'Ads Web', 'TTI', 'TCN')" },
        stage: { type: "string", description: "Optional stage filter" },
        date_from: { type: "string", description: "Optional start date (YYYY-MM-DD)" },
        date_to: { type: "string", description: "Optional end date (YYYY-MM-DD)" },
        limit: { type: "number", description: "Max results (default 50)" }
      },
      required: ["tag"]
    }
  },
  {
    name: "update_lead_tags",
    description: "[ODOO CRM — Think Talent ONLY] Add or remove tags on an Odoo CRM lead. Tags are a Think Talent concept. NOT available in Firefish (Ceek).",
    input_schema: {
      type: "object",
      properties: {
        lead_id: { type: "number", description: "The Odoo lead ID" },
        add_tags: { type: "array", items: { type: "string" }, description: "Tag names to add (creates if doesn't exist)" },
        remove_tags: { type: "array", items: { type: "string" }, description: "Tag names to remove" }
      },
      required: ["lead_id"]
    }
  },
  {
    name: "web_search",
    description: "Search the web for ANY information Beverly needs \u2014 flights, hotels, restaurants, travel options, company research, news, weather, market trends, competitor info, shopping, events, or anything requiring current data. ALWAYS search and return specific results with prices, dates, and options. NEVER tell Beverly to check a website herself \u2014 YOU do the searching and bring back the answers. Use when Beverly asks about ANYTHING that isn't in Odoo or Firefish.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        num_results: { type: "number", description: "Number of results (default 5)" }
      },
      required: ["query"]
    }
  },
  {
    name: "browse_url",
    description: "Read and extract text from any web page. Use when Beverly shares a URL, when you need to get specific details from a search result (flight prices, hotel availability, restaurant menus), or when Beverly says 'check this page', 'read this article', 'what does this website say'. Always follow up web_search results by browsing the most relevant pages to get Beverly specific details.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full URL to read" }
      },
      required: ["url"]
    }
  },
  {
    name: "company_lookup",
    description: "Research a company from the web. Use when Beverly says 'look up this company', 'who are they', 'tell me about [company]'. Searches web and returns a summary.",
    input_schema: {
      type: "object",
      properties: {
        company_name: { type: "string", description: "Company name" },
        domain: { type: "string", description: "Company website domain (optional)" }
      },
      required: ["company_name"]
    }
  },
  {
    name: "competitor_intel",
    description: "Gather competitive intelligence on a company. Use when Beverly asks about competitors, market positioning, or 'what do we know about [company]'.",
    input_schema: {
      type: "object",
      properties: {
        competitor_name: { type: "string", description: "Company name to research" }
      },
      required: ["competitor_name"]
    }
  },
  {
    name: "check_beverly_email",
    description: "[MICROSOFT 365] Check Beverly's recent emails. Use when she asks about emails, inbox, messages, or who emailed her. Shows sender, subject, date, and preview.",
    input_schema: {
      type: "object",
      properties: {
        count: { type: "number", description: "Number of recent emails to fetch (default 10, max 25)" },
        search: { type: "string", description: "Optional search query to filter emails (sender name, subject keyword, etc.)" },
        unread_only: { type: "boolean", description: "If true, only show unread emails" }
      }
    }
  },
  {
    name: "check_beverly_calendar",
    description: "[MICROSOFT 365] Check Beverly's calendar/schedule. Use when she asks about meetings, schedule, what's on today/this week, upcoming appointments, or availability.",
    input_schema: {
      type: "object",
      properties: {
        days_ahead: { type: "number", description: "Number of days ahead to check (default 1 for today, max 14)" },
        date: { type: "string", description: "Specific date to check (YYYY-MM-DD format). If not provided, starts from today." }
      }
    }
  },
  {
    name: "send_beverly_email",
    description: "Send an email from Beverly\'s account. Use when Beverly asks to write, send, reply to, or forward an email.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "array", items: { type: "string" }, description: "Recipient email addresses" },
        cc: { type: "array", items: { type: "string" }, description: "CC email addresses (optional)" },
        subject: { type: "string", description: "Email subject line" },
        body: { type: "string", description: "Email body in HTML. Use <br> for line breaks, <b> for bold." },
        importance: { type: "string", enum: ["low", "normal", "high"], description: "Email importance (default: normal)" }
      },
      required: ["to", "subject", "body"]
    }
  },
  {
    name: "create_beverly_calendar_event",
    description: "Create a calendar event or meeting invite on Beverly\'s calendar. Use when Beverly asks to schedule a meeting, block time, or send a calendar invite.",
    input_schema: {
      type: "object",
      properties: {
        subject: { type: "string", description: "Event title" },
        start: { type: "string", description: "Start time in ISO 8601 (e.g. 2026-04-07T10:00:00)" },
        end: { type: "string", description: "End time in ISO 8601 (e.g. 2026-04-07T11:00:00)" },
        attendees: { type: "array", items: { type: "string" }, description: "Attendee email addresses (they receive an invite)" },
        location: { type: "string", description: "Location or meeting room" },
        body: { type: "string", description: "Event description/notes in HTML" },
        isOnlineMeeting: { type: "boolean", description: "Create a Teams meeting link (default: false)" }
      },
      required: ["subject", "start", "end"]
    }
  },
  // ─── Beverly's personal finances ──────────────────────────────────────────
  // Sam records, values and analyses. There is deliberately no order-placement
  // tool here and there must never be one.
  {
    name: "project_investment",
    description: "[FINANCE] Work out what an investment could grow to. Use this for ANY compounding, projection or 'what if I invest X' question — never calculate it yourself, your arithmetic will be wrong and Beverly may act on it. Handles a lump sum, a monthly contribution, or both, across several time horizons in one call. Returns a range of scenarios plus the inflation-adjusted value.",
    input_schema: {
      type: "object",
      properties: {
        initial: { type: "number", description: "Lump sum invested today. 0 if she is only contributing monthly." },
        monthly: { type: "number", description: "Amount added every month. 0 for a lump sum only." },
        years: { type: "array", items: { type: "number" }, description: "Time horizons to show, e.g. [15,20,30,40]. Default [15,20,30,40]." },
        instrument: { type: "string", description: "What she is investing in: 's&p 500', 'world', 'msci world', 'bonds', or 'balanced'. Sets the assumed return range. Default 's&p 500'." },
        annual_return_pct: { type: "number", description: "Override the base annual return, if Beverly specifies one. Conservative and optimistic cases are set 2 points either side." },
        ter_pct: { type: "number", description: "Fund ongoing charge as a percent, e.g. 0.07. Default 0.07." },
        inflation_pct: { type: "number", description: "Inflation for the real-terms figure. Default 2." },
        currency: { type: "string", description: "EUR (default), USD or GBP." }
      }
    }
  },
  {
    name: "get_market_quote",
    description: "[FINANCE] Current price for one or more stocks, ETFs or indices. Use whenever Beverly asks what something is trading at, or before discussing a position.",
    input_schema: {
      type: "object",
      properties: {
        symbols: { type: "array", items: { type: "string" }, description: "Ticker symbols, e.g. ['AAPL','NVDA']" }
      },
      required: ["symbols"]
    }
  },
  {
    name: "research_instrument",
    description: "[FINANCE] Company profile and recent news for a ticker. Use when Beverly asks about a specific company she holds or is considering, or wants to know why something moved.",
    input_schema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Ticker symbol" },
        news_days: { type: "number", description: "Days of news to include. Default 7." }
      },
      required: ["symbol"]
    }
  },
  {
    name: "get_portfolio",
    description: "[FINANCE] Beverly's current holdings valued at market prices, with allocation, unrealised profit and loss, and concentration warnings. Use for 'how is my portfolio doing', 'what do I hold', 'am I too concentrated'.",
    input_schema: {
      type: "object",
      properties: {
        account: { type: "string", description: "Limit to one account, e.g. 't212'. Omit for everything." }
      }
    }
  },
  {
    name: "record_holding",
    description: "[FINANCE] Add or update a position Beverly holds. Use when she tells you what she owns. For bonds also capture the coupon and maturity.",
    input_schema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Ticker, or an identifier for a bond" },
        quantity: { type: "number", description: "Units held" },
        avg_cost: { type: "number", description: "Average price paid per unit" },
        name: { type: "string", description: "Full instrument name" },
        asset_class: { type: "string", enum: ["equity","etf","bond","fund","cash","other"], description: "Default equity" },
        currency: { type: "string", description: "Currency of the instrument. Default EUR." },
        coupon_rate: { type: "number", description: "Bonds only — annual coupon as a percent" },
        maturity: { type: "string", description: "Bonds only — maturity date YYYY-MM-DD" },
        account: { type: "string", description: "Which account it sits in. Default 'default'." }
      },
      required: ["symbol", "quantity"]
    }
  },
  {
    name: "remove_holding",
    description: "[FINANCE] Remove a position Beverly no longer holds.",
    input_schema: {
      type: "object",
      properties: {
        symbol: { type: "string" },
        account: { type: "string", description: "Default 'default'." }
      },
      required: ["symbol"]
    }
  },
  {
    name: "log_trade",
    description: "[FINANCE] Record a trade Beverly has already made. Use when she mentions buying or selling something, e.g. 'bought 50 NVDA at 118'. This does NOT place a trade — it only records one she made herself.",
    input_schema: {
      type: "object",
      properties: {
        symbol: { type: "string" },
        side: { type: "string", enum: ["buy","sell"] },
        quantity: { type: "number" },
        price: { type: "number", description: "Price per unit" },
        fees: { type: "number", description: "Commission or fees. Default 0." },
        currency: { type: "string", description: "Default EUR." },
        traded_at: { type: "string", description: "ISO date/time. Defaults to now." },
        account: { type: "string" }
      },
      required: ["symbol", "side", "quantity", "price"]
    }
  },
  {
    name: "list_trades",
    description: "[FINANCE] Beverly's recorded trade history, optionally filtered by symbol or date.",
    input_schema: {
      type: "object",
      properties: {
        symbol: { type: "string" },
        since: { type: "string", description: "ISO date — only trades on or after this" },
        limit: { type: "number", description: "Default 30" }
      }
    }
  },
  {
    name: "trading_performance",
    description: "[FINANCE] Realised profit and loss on closed positions (FIFO), plus behavioural analysis of Beverly's trading: win rate, average win against average loss, whether she holds losers longer than winners, activity spikes, re-entry after a loss, and journal coverage. Use for 'how am I doing', 'am I actually making money trading', or any review of her trading hobby.",
    input_schema: {
      type: "object",
      properties: {
        days: { type: "number", description: "Look-back window in days. Default 90." }
      }
    }
  },
  {
    name: "journal_trade",
    description: "[FINANCE] Record why Beverly is taking a position — the thesis, how she feels about it, and where she plans to exit or stop out. Write this BEFORE the outcome is known; that is the entire point. Encourage her to set a stop level.",
    input_schema: {
      type: "object",
      properties: {
        symbol: { type: "string" },
        thesis: { type: "string", description: "Why she is taking the position, in her words" },
        emotion: { type: "string", description: "How she describes feeling about it — conviction, FOMO, hedging a worry" },
        plan_exit: { type: "number", description: "Price she plans to take profit at" },
        plan_stop: { type: "number", description: "Price at which she will cut the loss" }
      },
      required: ["symbol"]
    }
  },
  {
    name: "review_journal",
    description: "[FINANCE] Read back Beverly's trade journal, or close an entry with what actually happened and what she learned. Use when reviewing how a position played out against the thesis she wrote at the time.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list","close"], description: "Default list" },
        symbol: { type: "string", description: "Filter, or the symbol being closed out" },
        entry_id: { type: "number", description: "Journal entry id, required when closing" },
        outcome: { type: "string", description: "What actually happened" },
        lesson: { type: "string", description: "What she would do differently" },
        limit: { type: "number", description: "Default 10" }
      }
    }
  },
  {
    name: "manage_watchlist",
    description: "[FINANCE] Beverly's watchlist and price alerts. She gets a message when a level is crossed. Use for 'watch X', 'tell me if X drops below Y', 'what am I watching'.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add","remove","list"], description: "Default list" },
        symbol: { type: "string" },
        note: { type: "string", description: "Why she is watching it" },
        alert_above: { type: "number", description: "Alert when price rises to or above this" },
        alert_below: { type: "number", description: "Alert when price falls to or below this" }
      }
    }
  },
  {
    name: "import_broker_data",
    description: "[FINANCE] Pull Beverly's positions from Trading 212, or parse a broker statement or CSV she has pasted in. Read-only — this never sends anything to her broker.",
    input_schema: {
      type: "object",
      properties: {
        source: { type: "string", enum: ["t212","statement"], description: "'t212' syncs positions; 'statement' parses pasted text" },
        text: { type: "string", description: "The statement or CSV content, required when source is 'statement'" }
      },
      required: ["source"]
    }
  },

  // ─── Memory: commitments, decisions, relationships ────────────────────────
  {
    name: "log_open_item",
    description: "[MEMORY] Record a commitment, a decision, or a follow-up. Use whenever Beverly promises something, someone promises her something, or she makes a real decision. Log decisions with the reasoning — months later the reasoning is what matters.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short description of the commitment or decision" },
        kind: { type: "string", enum: ["commitment","decision","followup"], description: "Default commitment" },
        detail: { type: "string", description: "Context, or the reasoning behind a decision" },
        counterparty: { type: "string", description: "Person or company it involves" },
        due_date: { type: "string", description: "YYYY-MM-DD, if there is a deadline" },
        owner: { type: "string", description: "'beverly' if she owes it, otherwise who does. Default beverly." }
      },
      required: ["title"]
    }
  },
  {
    name: "list_open_items",
    description: "[MEMORY] What is outstanding. Use before answering anything about what Beverly owes, what is due, what she decided, or what is still open — never answer those from conversation memory alone.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["open","done","dropped"], description: "Default open" },
        kind: { type: "string", enum: ["commitment","decision","followup"] },
        counterparty: { type: "string", description: "Filter by person or company" },
        overdue_only: { type: "boolean", description: "Only items past their due date" },
        limit: { type: "number", description: "Default 25" }
      }
    }
  },
  {
    name: "update_open_item",
    description: "[MEMORY] Change or close an open item. Use when Beverly says something is done, no longer needed, or the deadline has moved.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "number", description: "Item id from list_open_items" },
        status: { type: "string", enum: ["open","done","dropped"] },
        title: { type: "string" },
        detail: { type: "string" },
        due_date: { type: "string", description: "YYYY-MM-DD" },
        counterparty: { type: "string" }
      },
      required: ["id"]
    }
  },
  {
    name: "log_contact",
    description: "[MEMORY] Record that Beverly has been in touch with someone, and optionally how often she wants to stay in touch. Setting a cadence lets you flag the relationship when it goes quiet.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Person's name" },
        org: { type: "string", description: "Their company" },
        role: { type: "string", description: "Their role" },
        cadence_days: { type: "number", description: "How many days between contacts before it counts as gone quiet" },
        notes: { type: "string" },
        at: { type: "string", description: "ISO date of contact. Defaults to now." }
      },
      required: ["name"]
    }
  },
  {
    name: "list_contacts",
    description: "[MEMORY] Beverly's tracked relationships, most recently contacted first, with anyone who has gone past their cadence flagged.",
    input_schema: {
      type: "object",
      properties: { limit: { type: "number", description: "Default 30" } }
    }
  },
];

// ─── Tool routing by domain ──────────────────────────────────────────────────
// Sam now has 43 tools. Their schemas total several thousand tokens and used to
// be sent on every Claude call, re-sent on each iteration of the tool-use loop.
// Hermes classifies the message first and we send only the relevant subset.
// An unclassified message falls back to the full set, so a router outage costs
// tokens rather than capability.
const TOOL_DOMAIN = {
  odoo: [
    "query_crm_pipeline", "update_crm_lead", "create_crm_lead", "query_odoo_products",
    "query_odoo_contacts", "query_odoo_events", "query_odoo_invoices", "query_odoo_sales_orders",
    "log_odoo_note", "get_available_tags", "get_leads_by_tag", "update_lead_tags",
    "get_pipeline_summary",
  ],
  firefish: [
    "get_pipeline_summary", "search_recruitment_jobs", "search_placements",
    "search_candidates", "search_companies_firefish",
  ],
  m365: [
    "check_beverly_email", "check_beverly_calendar", "send_beverly_email",
    "create_beverly_calendar_event",
  ],
  web: ["web_search", "browse_url", "company_lookup", "competitor_intel"],
  finance: [
    "project_investment", "get_market_quote", "research_instrument", "get_portfolio",
    "record_holding", "remove_holding", "log_trade", "list_trades", "trading_performance",
    "journal_trade", "review_journal", "manage_watchlist", "import_broker_data",
  ],
  memory: ["log_open_item", "list_open_items", "update_open_item", "log_contact", "list_contacts"],
};

function toolsForDomains(domains) {
  if (!Array.isArray(domains)) return SAM_TOOLS;
  if (!domains.length) return [];          // confidently nothing — smalltalk
  const wanted = new Set();
  for (const d of domains) for (const n of (TOOL_DOMAIN[d] || [])) wanted.add(n);
  const subset = SAM_TOOLS.filter((t) => wanted.has(t.name));
  return subset.length ? subset : SAM_TOOLS;
}

// ─── HTTP Helper ──────────────────────────────────────────────────────────────

function fetchJSON(url, options = {}) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const client = urlObj.protocol === "https:" ? https : http;

    const reqOptions = {
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      method: options.method || "GET",
      headers: options.headers || {},
    };

    const req = client.request(reqOptions, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 400) {
            const err = new Error(
              `HTTP ${res.statusCode}: ${data.substring(0, 200)}`
            );
            err.statusCode = res.statusCode;
            err.body = parsed;
            reject(err);
          } else {
            resolve(parsed);
          }
        } catch (e) {
          if (res.statusCode >= 400) {
            reject(
              new Error(
                `HTTP ${res.statusCode}: ${data.substring(0, 200)}`
              )
            );
          } else {
            resolve(data);
          }
        }
      });
    });

    req.on("error", reject);
    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

// ─── Firefish API Client ──────────────────────────────────────────────────────

let firefishTokenCache = { token: null, expiresAt: 0 };

let msGraphTokenCache = { token: null, expiresAt: 0 };

async function msGraphAuth() {
  if (!MS_TENANT_ID || !MS_CLIENT_ID || !MS_CLIENT_SECRET) {
    throw new Error("Microsoft Graph credentials not configured");
  }
  if (msGraphTokenCache.token && Date.now() < msGraphTokenCache.expiresAt) {
    return msGraphTokenCache.token;
  }
  const params = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: MS_CLIENT_ID,
    client_secret: MS_CLIENT_SECRET,
    scope: "https://graph.microsoft.com/.default",
  });
  const res = await fetchJSON(
    `https://login.microsoftonline.com/${MS_TENANT_ID}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    }
  );
  msGraphTokenCache.token = res.access_token;
  msGraphTokenCache.expiresAt = Date.now() + ((res.expires_in || 3600) - 300) * 1000;
  return res.access_token;
}

async function msGraphGet(path) {
  const token = await msGraphAuth();
  return await fetchJSON(`https://graph.microsoft.com/v1.0${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function msGraphPost(path, body) {
  const token = await msGraphAuth();
  // 30s hard timeout — matches fetchJSON helper. Suspected hang site for
  // May 19 2026 outage (last successful log was create_beverly_calendar_event,
  // which calls this function without a previous timeout guard).
  const res = await fetch("https://graph.microsoft.com/v1.0" + path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 202 || res.status === 204) return { success: true };
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { status: res.status, body: text }; }
}


async function firefishAuth() {
  if (firefishTokenCache.token && Date.now() < firefishTokenCache.expiresAt) {
    return firefishTokenCache.token;
  }

  const params = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: FIREFISH_CLIENT_ID,
    client_secret: FIREFISH_CLIENT_SECRET,
    scope: "candidatesAPI-read companiesAPI-read jobsAPI-read actionsAPI-read advertsAPI-read candidatesAPI-write placementdetailsAPI-read",
  });

  const res = await fetchJSON(
    "https://api.firefishsoftware.com/authorization/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json" },
      body: params.toString(),
    }
  );

  firefishTokenCache.token = res.access_token;
  firefishTokenCache.expiresAt =
    Date.now() + ((res.expires_in || 3600) - 300) * 1000;
  return res.access_token;
}

async function firefishGet(path) {
  const token = await firefishAuth();
  const result = await fetchJSON(`https://api.firefishsoftware.com/api/v1.1${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  // Log unexpected response shapes for debugging
  if (result && typeof result === 'object' && !Array.isArray(result) && !result.Results && !result.data) {
    const keys = Object.keys(result).slice(0, 10).join(', ');
    console.log(`Firefish response for ${path}: unexpected shape. Keys: [${keys}]`);
  }
  if (typeof result === 'string') {
    console.error(`Firefish returned string for ${path}: ${result.substring(0, 200)}`);
    throw new Error('Firefish returned non-JSON response');
  }
  return result;
}

async function getFirefishPipeline() {
  try {
    const jobsRaw = await firefishGet("/jobs/search?status=Open&limit=50");
    const jobs = Array.isArray(jobsRaw)
      ? jobsRaw
      : jobsRaw.Results || jobsRaw.data || [];

    const now = new Date();
    const ago = new Date(now.getTime() - 90 * 86400000);
    const df = ago.toISOString().split("T")[0];
    const dt = now.toISOString().split("T")[0];
    let placements = [];
    try {
      const plRaw = await firefishGet(
        `/placements/search?dateFrom=${df}&dateTo=${dt}&limit=50`
      );
      placements = Array.isArray(plRaw)
        ? plRaw
        : plRaw.Results || plRaw.data || [];
    } catch (plErr) {
      console.log("Placements not available (scope not authorised):", plErr.message);
    }

    let ctx = "=== CEEK TALENT — Recruitment (Firefish) ===\n";
    ctx += `Data as of: ${new Date().toLocaleString("en-GB", { timeZone: "Europe/Malta", dateStyle: "full", timeStyle: "short" })}\n`;
    ctx += `Open Jobs: ${jobs.length}\n\n`;

    if (jobs.length > 0) {
      ctx += "Open jobs:\n";
      jobs.forEach((j) => {
        const title = j.Title || j.JobTitle || j.title || "Untitled";
        const company = j.CompanyName || j.Company || j.company_name || "";
        const disc = j.PrimaryDiscipline || j.Discipline || "";
        const stage = j.Status || j.Stage || "";
        const owner = j.ConsultantName || j.Consultant || j.OwnerName || "";
        const candidates = j.CandidatesInProcess || j.candidatesInProcess || 0;
        const positions = j.PositionsTotal || j.positionsTotal || 0;
        ctx += `- ${title}`;
        if (company) ctx += ` at ${company}`;
        if (disc) ctx += ` (${disc})`;
        if (stage) ctx += ` — ${stage}`;
        ctx += ` | Candidates: ${candidates}/${positions} positions`;
        if (owner) ctx += ` [${owner}]`;
        ctx += "\n";
      });
    }

    ctx += `\nPlacements (last 90 days): ${placements.length}\n`;
    if (placements.length > 0) {
      placements.forEach((p) => {
        const cand =
          p.CandidateName ||
          p.Candidate ||
          `${p.FirstName || ""} ${p.LastName || ""}`.trim() ||
          "Unknown";
        const role = p.JobTitle || p.Role || p.job_title || "";
        const co = p.CompanyName || p.Company || "";
        ctx += `- ${cand}`;
        if (role) ctx += ` → ${role}`;
        if (co) ctx += ` at ${co}`;
        ctx += "\n";
      });
      const totalFees = placements.reduce(
        (sum, p) => sum + parseFloat(p.Fee || p.fee || 0),
        0
      );
      if (totalFees > 0)
        ctx += `Total fees: EUR ${totalFees.toLocaleString("en-GB")}\n`;
    }

    return ctx;
  } catch (err) {
    console.error("Firefish error:", err.message);
    return `=== CEEK TALENT — Recruitment (Firefish) ===\nTemporarily unavailable: ${err.message}\n`;
  }
}

// ─── Odoo JSON-RPC Client ─────────────────────────────────────────────────────

let odooUidCache = null;
let odooUidCacheTime = 0;
const ODOO_UID_TTL = 4 * 60 * 60 * 1000; // 4 hours

async function odooGetUid() {
  if (odooUidCache && (Date.now() - odooUidCacheTime) < ODOO_UID_TTL) return odooUidCache;

  // If UID is explicitly set, use it
  if (process.env.ODOO_UID) {
    odooUidCache = parseInt(process.env.ODOO_UID);
    odooUidCacheTime = Date.now();
    console.log(`Odoo: using explicit UID ${odooUidCache}`);
    return odooUidCache;
  }

  // Authenticate dynamically using ODOO_LOGIN + ODOO_API_KEY
  if (ODOO_LOGIN) {
    try {
      const authBody = {
        jsonrpc: "2.0",
        method: "call",
        params: {
          service: "common",
          method: "authenticate",
          args: [ODOO_DB, ODOO_LOGIN, ODOO_API_KEY, {}],
        },
        id: 1,
      };
      console.log(`Odoo: authenticating as ${ODOO_LOGIN} on db ${ODOO_DB}...`);
      const authResult = await fetchJSON(`${ODOO_URL}/jsonrpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(authBody),
      });
      if (authResult.result) {
        odooUidCache = authResult.result;
        odooUidCacheTime = Date.now();
        console.log(`Odoo: authenticated successfully, UID = ${odooUidCache}`);
        return odooUidCache;
      } else {
        console.error("Odoo auth failed:", JSON.stringify(authResult.error || authResult));
      }
    } catch (err) {
      console.error("Odoo auth error:", err.message);
    }
  }

  // Auth failed — do NOT fallback to UID 2 (admin), fail safely
  console.error("Odoo: authentication failed, no valid UID. Check ODOO_UID, ODOO_LOGIN, and ODOO_API_KEY env vars.");
  throw new Error("Odoo authentication failed — check credentials");
}

async function odooRPC(model, method, domain, kwargs = {}) {
  const uid = await odooGetUid();
  const body = {
    jsonrpc: "2.0",
    method: "call",
    params: {
      service: "object",
      method: "execute_kw",
      args: [ODOO_DB, uid, ODOO_API_KEY, model, method, domain, kwargs],
    },
    id: 1,
  };

  console.log(`Odoo RPC: ${model}.${method} (uid=${uid}, db=${ODOO_DB})`);

  const result = await fetchJSON(`${ODOO_URL}/jsonrpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (result.error) {
    const errMsg = result.error.data?.message || result.error.message || JSON.stringify(result.error);
    if (errMsg.toLowerCase().includes("access denied") || errMsg.toLowerCase().includes("session")) { odooUidCache = null; odooUidCacheTime = 0; console.log("Odoo: cleared UID cache due to auth error"); }
    console.error(`Odoo RPC error: ${errMsg}`);
    throw new Error(errMsg);
  }
  return result.result;
}

async function getOdooPipeline() {
  if (!ODOO_API_KEY) {
    return "=== THINK TALENT — FULL CRM Pipeline (Odoo, LIVE data, ALL time periods) ===\nThis is live data from the complete Odoo CRM. You have access to ALL leads and opportunities across ALL months, not just the current month. When asked about any time period, analyse the create_date field to filter records.\nOdoo credentials not configured.\n";
  }

  try {
    const opps = await odooRPC(
      "crm.lead",
      "search_read",
      [[["active", "=", true]]],
      {
        fields: [
          "name",
          "partner_id",
          "stage_id",
          "expected_revenue",
          "date_deadline",
          "write_date",
          "create_date",
          "user_id",
        ],
        limit: 200,
        order: "create_date DESC",
        context: { lang: "en_GB" },
      }
    );

    const active = opps.filter((o) => {
      const s = (o.stage_id?.[1] || "").toLowerCase();
      return !s.includes("won") && !s.includes("lost");
    });
    const won = opps.filter((o) =>
      (o.stage_id?.[1] || "").toLowerCase().includes("won")
    );

    const totalActive = active.reduce(
      (sum, o) => sum + (parseFloat(o.expected_revenue) || 0),
      0
    );
    const totalWon = won.reduce(
      (sum, o) => sum + (parseFloat(o.expected_revenue) || 0),
      0
    );

    let ctx =
      "\n=== THINK TALENT & THINK & CONSULT — Training Pipeline (Odoo) ===\n";
    ctx += `Active Opportunities: ${active.length}\n`;
    ctx += `Pipeline Value: EUR ${totalActive.toLocaleString("en-GB")}\n`;
    if (won.length > 0)
      ctx += `Won Deals: ${won.length} (EUR ${totalWon.toLocaleString("en-GB")})\n`;

    const stages = {};
    active.forEach((o) => {
      const s = o.stage_id?.[1] || "Unknown";
      if (!stages[s]) stages[s] = { count: 0, val: 0 };
      stages[s].count++;
      stages[s].val += parseFloat(o.expected_revenue) || 0;
    });

    if (Object.keys(stages).length > 0) {
      ctx += "\nPipeline by stage:\n";
      Object.entries(stages).forEach(([s, d]) => {
        ctx += `- ${s}: ${d.count} deals (EUR ${d.val.toLocaleString("en-GB")})\n`;
      });
    }

    if (active.length > 0) {
      ctx += "\nTop active deals:\n";
      active.slice(0, 5).forEach((o) => {
        const name = o.name || "Untitled";
        const stage = o.stage_id?.[1] || "";
        const val = parseFloat(o.expected_revenue) || 0;
        const partner = o.partner_id?.[1] || "";
        ctx += `- ${name}`;
        if (partner) ctx += ` (${partner})`;
        ctx += ` — ${stage}, EUR ${val.toLocaleString("en-GB")}`;
        if (o.date_deadline) ctx += `, deadline: ${o.date_deadline}`;
        ctx += "\n";
      });
    }

    const fourteenDaysAgo = new Date(Date.now() - 14 * 86400000)
      .toISOString()
      .split("T")[0];
    const stale = active.filter(
      (o) => o.write_date && o.write_date < fourteenDaysAgo
    );
    if (stale.length > 0) {
      ctx += `\n⚠️ ${stale.length} deal(s) with no activity in 14+ days:\n`;
      stale.slice(0, 3).forEach((o) => {
        ctx += `- ${o.name} (last updated: ${o.write_date})\n`;
      });
    }

    // New leads this month
    const now2 = new Date();
    const monthStart = new Date(now2.getFullYear(), now2.getMonth(), 1).toISOString().split("T")[0];
    const newThisMonth = opps.filter((o) => o.create_date && o.create_date >= monthStart);
    if (newThisMonth.length > 0) {
      ctx += `\nNew opportunities created this month (${now2.toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "Europe/Malta" })}): ${newThisMonth.length}\n`;
      newThisMonth.forEach((o) => {
        const name = o.name || "Untitled";
        const val = parseFloat(o.expected_revenue) || 0;
        const stage = o.stage_id?.[1] || "";
        const partner = o.partner_id?.[1] || "";
        const created = o.create_date ? o.create_date.split(" ")[0] : "";
        ctx += `- ${name}`;
        if (partner) ctx += ` (${partner})`;
        ctx += ` — ${stage}, EUR ${val.toLocaleString("en-GB")}`;
        if (created) ctx += `, created: ${created}`;
       const salesperson = o.user_id?.[1] || "";
       if (salesperson) ctx += ` [${salesperson}]`;
        ctx += "\n";
      });
    } else {
      ctx += "\nNo new opportunities created this month.\n";
    }

    
    // Salesperson summary
    const byUser = {};
    opps.forEach((o) => {
      const user = o.user_id?.[1] || "Unassigned";
      if (!byUser[user]) byUser[user] = { count: 0, value: 0 };
      byUser[user].count++;
      byUser[user].value += parseFloat(o.expected_revenue) || 0;
    });
    ctx += "\nPipeline by salesperson:\n";
    Object.entries(byUser)
      .sort((a, b) => b[1].count - a[1].count)
      .forEach(([user, data]) => {
        ctx += `- ${user}: ${data.count} records, EUR ${data.value.toLocaleString("en-GB")}\n`;
      });

    return ctx;
  } catch (err) {
    console.error("Odoo error:", err.message);
    return `\n=== THINK TALENT — Training Pipeline (Odoo) ===\nTemporarily unavailable: ${err.message}\n`;
  }
}

// ─── Telegram Helpers ─────────────────────────────────────────────────────────

async function sendTelegram(chatId, text) {
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    chunks.push(remaining.substring(0, 4000));
    remaining = remaining.substring(4000);
  }

  for (const chunk of chunks) {
    try {
      await fetchJSON(
        `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: chunk,
            parse_mode: "Markdown",
          }),
        }
      );
    } catch (err) {
      console.error(`Telegram send error (chat ${chatId}): ${err.message}`);
      // Try again without Markdown parse mode in case of formatting error
      try {
        await fetchJSON(
          `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: chunk }),
          }
        );
      } catch (retryErr) {
        console.error(`Telegram retry also failed: ${retryErr.message}`);
      }
    }
  }
}

/**
 * Fan out an operator-level alert to every configured admin chat via
 * Telegram. Independent of Resend/email transports — so a Resend outage
 * cannot silence Sam's own alerts. Failures per recipient are logged
 * but never thrown, so a single dead chat id cannot block delivery to
 * the others.
 */
/**
 * @param text      full alert body for Sam's own admin Telegram chat.
 * @param opts.title      short label for Gordon (lib/gordon.js). Falls back to
 *                        the first line of text if omitted.
 * @param opts.gordonText body for Gordon, separate from `text`. Gordon's group
 *                        has more members than Sam's admin chat (Jonathan +
 *                        Rachel), so this should carry operational facts only
 *                        — never a preview of what Sam was telling Beverly.
 *                        Falls back to `text` if omitted, so existing callers
 *                        that have nothing sensitive to strip need not change.
 * @param opts.severity   'info' | 'warning' | 'critical', passed to Gordon.
 */
async function alertAdmin(text, { title, gordonText, severity = 'warning' } = {}) {
  if (ADMIN_TELEGRAM_CHAT_IDS.length === 0) {
    console.warn(`[ALERT] ADMIN_TELEGRAM_CHAT_IDS empty — dropping alert: ${text.slice(0, 200)}`);
  } else if (!TELEGRAM_TOKEN) {
    console.warn(`[ALERT] TELEGRAM_TOKEN missing — dropping alert: ${text.slice(0, 200)}`);
  } else {
    for (const chatId of ADMIN_TELEGRAM_CHAT_IDS) {
      try {
        await sendTelegram(chatId, text);
        logEvent('ALERT_SENT', { chat: chatId, len: text.length });
      } catch (err) {
        console.error(`[ALERT] Failed to deliver to chat ${chatId}: ${err.message}`);
      }
    }
  }

  // Gordon is a bonus channel (lib/gordon.js): no-ops entirely when unconfigured,
  // and runs regardless of whether the admin Telegram send above succeeded —
  // an empty ADMIN_TELEGRAM_CHAT_IDS must not also silence Gordon.
  const gordonOk = await notifyGordon(
    title || text.split('\n')[0].replace(/\*/g, '').slice(0, 100),
    gordonText || text,
    severity,
  );
  if (gordonOk) logEvent('GORDON_NOTIFIED', { title, severity });
}

async function sendTypingAction(chatId) {
  try {
    await fetchJSON(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendChatAction`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, action: "typing" }),
      }
    );
  } catch (_) {
    /* non-critical */
  }
}

// ─── Tool Call Handler ───────────────────────────────────────────────────────
// ─── Web Search & Browsing ──────────────────────────────────────────────────

const BRAVE_API_KEY = process.env.BRAVE_API_KEY || "";

async function webSearch(query, numResults = 5) {
  try {
    if (BRAVE_API_KEY) {
      const url = new URL("https://api.search.brave.com/res/v1/web/search");
      url.searchParams.append("q", query);
      url.searchParams.append("count", numResults);
      const response = await fetch(url.toString(), {
        headers: { Accept: "application/json", "X-Subscription-Token": BRAVE_API_KEY }
      });
      if (response.ok) {
        const data = await response.json();
        return { results: (data.web?.results || []).slice(0, numResults).map(r => ({ title: r.title, url: r.url, description: r.description || "" })), source: "brave" };
      }
    }
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const response = await fetch(ddgUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36", Accept: "text/html" }
    });
    if (!response.ok) throw new Error("DuckDuckGo error: " + response.status);
    const html = await response.text();
    const results = [];
    const linkPattern = /<a rel="nofollow" class="result__a" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    const snippetPattern = /<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
    const links = []; let match;
    while ((match = linkPattern.exec(html)) !== null) links.push({ rawUrl: match[1], title: match[2].replace(/<[^>]+>/g, "").trim() });
    const snippets = [];
    while ((match = snippetPattern.exec(html)) !== null) snippets.push(match[1].replace(/<[^>]+>/g, "").trim());
    for (let i = 0; i < Math.min(links.length, numResults); i++) {
      let resultUrl = links[i].rawUrl;
      if (resultUrl.includes("uddg=")) {
        try { resultUrl = decodeURIComponent(new URL(resultUrl, "https://duckduckgo.com").searchParams.get("uddg") || resultUrl); } catch {}
      }
      results.push({ title: links[i].title, url: resultUrl, description: snippets[i] || "" });
    }
    return { results: results.slice(0, numResults), source: "duckduckgo" };
  } catch (err) {
    console.error("Web search error:", err.message);
    return { results: [], source: "error", error: err.message };
  }
}

async function browseUrl(url) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36" }
    });
    clearTimeout(timeout);
    if (!response.ok) throw new Error("HTTP " + response.status);
    const html = await response.text();
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    let content = html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "").replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, "").replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, "")
      .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return { url, title: titleMatch ? titleMatch[1].trim() : "", content: content.substring(0, 4000), truncated: content.length > 4000 };
  } catch (err) {
    return { url, title: "", content: "", error: err.message };
  }
}

async function handleToolCall(name, input) {
  try {
    switch (name) {

      case "query_crm_pipeline": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const domain = [];
        if (!input.include_closed) domain.push(["active", "=", true]);
        if (input.company) domain.push(["partner_id.name", "ilike", input.company]);
        if (input.date_from) domain.push(["create_date", ">=", input.date_from]);
        if (input.date_to) domain.push(["create_date", "<=", input.date_to + " 23:59:59"]);
        if (input.salesperson) domain.push(["user_id.name", "ilike", input.salesperson]);
        if (input.stage) domain.push(["stage_id.name", "ilike", input.stage]);
        if (input.source) domain.push(["source_id.name", "ilike", input.source]);
        if (input.type) domain.push(["type", "=", input.type]);
        if (input.tag) domain.push(["tag_ids.name", "ilike", input.tag]);
        const results = await odooRPC("crm.lead", "search_read", [domain], {
          fields: ["id","name","partner_id","stage_id","expected_revenue","date_deadline","write_date","create_date","user_id","source_id","type","probability","email_from","phone", "tag_ids"],
          limit: input.limit || 50, order: "create_date DESC", context: { lang: "en_GB" },
        });
        if (!results.length) return "No records found matching those filters.";
        let t = "Found " + results.length + " record(s):\n\n";
        // Resolve tag names
        const allTagIds = [...new Set(results.flatMap(o => o.tag_ids || []))];
        const tagMap = {};
        if (allTagIds.length > 0) {
          const tags = await odooRPC("crm.tag", "search_read", [[["id", "in", allTagIds]]], { fields: ["id", "name", "color"] });
          for (const t of tags) tagMap[t.id] = t.name;
        }
        results.forEach(o => {
          t += "- [ID:" + o.id + "] " + (o.name||"Untitled");
          if (o.partner_id?.[1]) t += " | Company: " + o.partner_id[1];
          t += " | Stage: " + (o.stage_id?.[1]||"Unknown");
          t += " | Value: EUR " + (o.expected_revenue||0).toLocaleString("en-GB");
          if (o.source_id?.[1]) t += " | Source: " + o.source_id[1];
          if (o.user_id?.[1]) t += " | Salesperson: " + o.user_id[1];
          t += " | Created: " + (o.create_date||"").split(" ")[0];
          if (o.date_deadline) t += " | Deadline: " + o.date_deadline;
          t += " | Type: " + (o.type||"unknown");
                    const tagNames = (o.tag_ids || []).map(id => tagMap[id] || "").filter(Boolean);
          if (tagNames.length) t += " | Tags: " + tagNames.join(", ");
          t += "\n";
        });
        const total = results.reduce((s,o) => s + (parseFloat(o.expected_revenue)||0), 0);
        t += "\nTotal value: EUR " + total.toLocaleString("en-GB");
        return t;
      }

      case "update_crm_lead": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        if (!input.lead_id || !Number.isInteger(input.lead_id)) return "Invalid lead ID — must be an integer.";
        const vals = {};
        if (input.expected_revenue !== undefined) vals.expected_revenue = input.expected_revenue;
        if (input.date_deadline) vals.date_deadline = input.date_deadline;
        if (input.probability !== undefined) vals.probability = input.probability;
        if (input.stage) {
          const stages = await odooRPC("crm.stage", "search_read", [[["name","ilike",input.stage]]], { fields:["id","name"], limit:5 });
          if (stages.length) vals.stage_id = stages[0].id;
          else return "Stage '" + input.stage + "' not found in Odoo.";
        }
        if (input.salesperson) {
          const users = await odooRPC("res.users", "search_read", [[["name","ilike",input.salesperson]]], { fields:["id","name"], limit:5 });
          if (users.length) vals.user_id = users[0].id;
          else return "Salesperson '" + input.salesperson + "' not found.";
        }
        if (!Object.keys(vals).length) return "No fields to update.";
        await odooRPC("crm.lead", "write", [[input.lead_id], vals]);
        return "Updated lead ID " + input.lead_id + ". Fields changed: " + Object.keys(vals).join(", ");
      }

      case "create_crm_lead": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const vals = { name: input.name, type: input.type || "lead" };
        if (input.partner_name) vals.partner_name = input.partner_name;
        if (input.contact_name) vals.contact_name = input.contact_name;
        if (input.email) vals.email_from = input.email;
        if (input.phone) vals.phone = input.phone;
        if (input.expected_revenue) vals.expected_revenue = input.expected_revenue;
        if (input.tags && input.tags.length) {
          const tagIds = [];
          for (const tagName of input.tags) {
            const existing = await odooRPC("crm.tag", "search_read", [[["name", "=ilike", tagName]]], { fields: ["id"], limit: 1 });
            if (existing.length) tagIds.push(existing[0].id);
            else { let newId = await odooRPC("crm.tag", "create", [{ name: tagName }]); if (Array.isArray(newId)) newId = newId[0]; tagIds.push(newId); }
          }
          if (tagIds.length) vals.tag_ids = tagIds.map(id => [4, id]);
        }
        const id = await odooRPC("crm.lead", "create", [vals]);
        return "Created new " + (vals.type) + " with ID " + id + ": " + input.name;
      }

      case "query_odoo_products": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const domain = [];
        if (input.name) domain.push(["name", "ilike", input.name]);
        if (input.published !== undefined) domain.push(["is_published", "=", input.published]);
        const results = await odooRPC("product.template", "search_read", [domain], {
          fields: ["name","list_price","type","categ_id","is_published","description_sale"], limit: 200, order: "name ASC", context: { lang: "en_GB" },
        });
        if (!results.length) return "No products found.";
        let t = "Found " + results.length + " product(s):\n\n";
        results.forEach(p => {
          t += "- " + p.name;
          if (p.list_price) t += " | EUR " + p.list_price.toLocaleString("en-GB");
          if (p.categ_id?.[1]) t += " | " + p.categ_id[1];
          t += " | Published: " + (p.is_published ? "Yes" : "No") + "\n";
        });
        return t;
      }

      case "query_odoo_contacts": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const domain = [];
        if (input.name) domain.push(["name", "ilike", input.name]);
        if (input.is_company !== undefined) domain.push(["is_company", "=", input.is_company]);
        if (input.customer) domain.push(["customer_rank", ">", 0]);
        const results = await odooRPC("res.partner", "search_read", [domain], {
          fields: ["name","email","phone","city","country_id","is_company","function","parent_id"], limit: 200, order: "name ASC", context: { lang: "en_GB" },
        });
        if (!results.length) return "No contacts found.";
        let t = "Found " + results.length + " contact(s):\n\n";
        results.forEach(c => {
          t += "- " + c.name;
          if (c.is_company) t += " [Company]";
          if (c.function) t += " | " + c.function;
          if (c.parent_id?.[1]) t += " @ " + c.parent_id[1];
          if (c.email) t += " | " + c.email;
          if (c.phone) t += " | " + c.phone;
          t += "\n";
        });
        return t;
      }

      case "query_odoo_events": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const domain = [];
        if (input.name) domain.push(["name", "ilike", input.name]);
        if (input.upcoming_only !== false) domain.push(["date_begin", ">=", new Date().toISOString()]);
        const results = await odooRPC("event.event", "search_read", [domain], {
          fields: ["name","date_begin","date_end","seats_limited","seats_max","seats_reserved","seats_available","stage_id","organizer_id"], limit: 100, order: "date_begin ASC", context: { lang: "en_GB" },
        });
        if (!results.length) return "No events found.";
        let t = "Found " + results.length + " event(s):\n\n";
        results.forEach(e => {
          t += "- " + e.name + " | " + (e.date_begin||"").split(" ")[0] + " to " + (e.date_end||"").split(" ")[0];
          if (e.seats_limited) t += " | Seats: " + e.seats_reserved + "/" + e.seats_max;
          if (e.stage_id?.[1]) t += " | Stage: " + e.stage_id[1];
          t += "\n";
        });
        return t;
      }

      case "query_odoo_invoices": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const domain = [["move_type", "in", ["out_invoice","out_refund"]]];
        if (input.partner) domain.push(["partner_id.name", "ilike", input.partner]);
        if (input.state) domain.push(["state", "=", input.state]);
        if (input.date_from) domain.push(["invoice_date", ">=", input.date_from]);
        if (input.date_to) domain.push(["invoice_date", "<=", input.date_to]);
        const results = await odooRPC("account.move", "search_read", [domain], {
          fields: ["name","partner_id","invoice_date","amount_total","amount_residual","state","payment_state"], limit: 200, order: "invoice_date DESC", context: { lang: "en_GB" },
        });
        if (!results.length) return "No invoices found.";
        let t = "Found " + results.length + " invoice(s):\n\n";
        let totalAmt = 0;
        results.forEach(i => {
          t += "- " + i.name + " | " + (i.partner_id?.[1]||"Unknown") + " | " + (i.invoice_date||"N/A");
          t += " | EUR " + (i.amount_total||0).toLocaleString("en-GB");
          t += " | " + (i.state||"") + " | Payment: " + (i.payment_state||"");
          t += "\n";
          totalAmt += i.amount_total || 0;
        });
        t += "\nTotal: EUR " + totalAmt.toLocaleString("en-GB");
        return t;
      }

      case "query_odoo_sales_orders": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const domain = [];
        if (input.partner) domain.push(["partner_id.name", "ilike", input.partner]);
        if (input.state) domain.push(["state", "=", input.state]);
        if (input.date_from) domain.push(["date_order", ">=", input.date_from]);
        if (input.date_to) domain.push(["date_order", "<=", input.date_to]);
        const results = await odooRPC("sale.order", "search_read", [domain], {
          fields: ["name","partner_id","date_order","amount_total","state","user_id"], limit: 200, order: "date_order DESC", context: { lang: "en_GB" },
        });
        if (!results.length) return "No sales orders found.";
        let t = "Found " + results.length + " order(s):\n\n";
        results.forEach(o => {
          t += "- " + o.name + " | " + (o.partner_id?.[1]||"Unknown") + " | " + (o.date_order||"").split(" ")[0];
          t += " | EUR " + (o.amount_total||0).toLocaleString("en-GB") + " | " + (o.state||"");
          if (o.user_id?.[1]) t += " | " + o.user_id[1];
          t += "\n";
        });
        return t;
      }

      case "get_pipeline_summary": {
        const [ff, od] = await Promise.all([getFirefishPipeline(), getOdooPipeline()]);
        return ff + "\n" + od;
      }

      case "search_recruitment_jobs": {
        try {
          const status = input.status || "Open";
          const jobs = await firefishGet("/jobs/search?status=" + status + "&limit=" + (input.limit||50));
          const list = Array.isArray(jobs) ? jobs : jobs.Results || jobs.data || [];
          if (!list.length) return "No " + status.toLowerCase() + " jobs found.";
          let t = "Found " + list.length + " " + status.toLowerCase() + " job(s):\n\n";
          list.forEach(j => {
            t += "- " + (j.Title||j.JobTitle||"Untitled");
            if (j.CompanyName||j.Company) t += " at " + (j.CompanyName||j.Company);
            if (j.PrimaryDiscipline||j.Discipline) t += " (" + (j.PrimaryDiscipline||j.Discipline) + ")";
            if (j.ConsultantName||j.Consultant) t += " [" + (j.ConsultantName||j.Consultant) + "]";
            t += "\n";
          });
          return t;
        } catch(e) { return "Firefish error: " + e.message; }
      }

      case "search_placements": {
        try {
          const days = Math.max(1, Math.min(parseInt(input.days_back) || 90, 365));
          const now = new Date(); const ago = new Date(now.getTime() - days*86400000);
          const pl = await firefishGet("/placements/search?dateFrom=" + ago.toISOString().split("T")[0] + "&dateTo=" + now.toISOString().split("T")[0] + "&limit=" + (input.limit||50));
          const list = Array.isArray(pl) ? pl : pl.Results || pl.data || [];
          if (!list.length) return "No placements in last " + days + " days.";
          let t = "Found " + list.length + " placement(s):\n\n";
          let fees = 0;
          list.forEach(p => {
            const cand = p.CandidateName || ((p.FirstName || "") + " " + (p.LastName || "")).trim() || "Unknown";
            t += "- " + cand;
            if (p.JobTitle||p.Role) t += " -> " + (p.JobTitle||p.Role);
            if (p.CompanyName||p.Company) t += " at " + (p.CompanyName||p.Company);
            const fee = parseFloat(p.Fee||p.fee||0);
            if (fee) { t += " | Fee: EUR " + fee.toLocaleString("en-GB"); fees += fee; }
                        if (p.ConsultantName||p.Consultant) t += " [" + (p.ConsultantName||p.Consultant) + "]";
t += "\n";
          });
          if (fees) t += "\nTotal fees: EUR " + fees.toLocaleString("en-GB");
          return t;
        } catch(e) { return "Firefish error: " + e.message; }
      }

      case "search_candidates": {
        try {
          let path = "/candidates/search?limit=" + (input.limit||50);
          if (input.name) path += "&name=" + encodeURIComponent(input.name);
          if (input.skills) path += "&keywords=" + encodeURIComponent(input.skills);
          const res = await firefishGet(path);
          const list = Array.isArray(res) ? res : res.Results || res.data || [];
          if (!list.length) return "No candidates found.";
          let t = "Found " + list.length + " candidate(s):\n\n";
          list.forEach(c => {
            t += "- " + (c.FirstName||"") + " " + (c.LastName||"");
            if (c.CurrentJobTitle) t += " | " + c.CurrentJobTitle;
            if (c.CurrentCompany) t += " at " + c.CurrentCompany;
            if (c.Status) t += " | " + c.Status;
            t += "\n";
          });
          return t;
        } catch(e) { return "Firefish error: " + e.message; }
      }

      case "search_companies_firefish": {
        try {
          let path = "/companies/search?limit=" + (input.limit||50);
          if (input.name) path += "&name=" + encodeURIComponent(input.name);
          const res = await firefishGet(path);
          const list = Array.isArray(res) ? res : res.Results || res.data || [];
          if (!list.length) return "No companies found.";
          let t = "Found " + list.length + " company/ies:\n\n";
          list.forEach(c => {
            t += "- " + (c.CompanyName||c.Name||"Unknown");
            if (c.Industry) t += " | " + c.Industry;
            if (c.Town||c.City) t += " | " + (c.Town||c.City);
            t += "\n";
          });
          return t;
        } catch(e) { return "Firefish error: " + e.message; }
      }

      case "check_beverly_email": {
        try {
          if (!MS_CLIENT_ID) return "Microsoft 365 credentials not configured.";
          const count = Math.min(input.count || 10, input.search ? 50 : 25);
          const selectFields = "id,subject,from,receivedDateTime,isRead,bodyPreview";
          let path;
          if (input.search) {
            // Graph API: $search cannot be combined with $orderby or $filter
            path = "/users/" + BEVERLY_EMAIL + "/messages?$top=" + count + "&$select=" + selectFields + "&$search=\"" + encodeURIComponent(input.search) + "\"";
          } else {
            path = "/users/" + BEVERLY_EMAIL + "/messages?$top=" + count + "&$orderby=receivedDateTime desc&$select=" + selectFields;
            if (input.unread_only) {
              path += "&$filter=isRead eq false";
            }
          }
const res = await msGraphGet(path);
          const emails = res.value || [];
          if (!emails.length) return input.unread_only ? "No unread emails." : "No emails found.";
          let t = `Found ${emails.length} email(s):\n\n`;
          emails.forEach(email => {
            const sender = email.from?.emailAddress?.name || email.from?.emailAddress?.address || "Unknown";
            const subject = email.subject || "(No subject)";
            const date = new Date(email.receivedDateTime).toLocaleDateString("en-GB", {
              year: "numeric", month: "short", day: "numeric",
              hour: "2-digit", minute: "2-digit", timeZone: "Europe/Malta"
            });
            const preview = (email.bodyPreview || "").substring(0, 100);
            const status = email.isRead ? "read" : "UNREAD";
            t += `- **${sender}** | ${date} [${status}]\n`;
            t += `  Subject: ${subject}\n`;
            if (preview) t += `  Preview: ${preview}...\n`;
            t += "\n";
          });
          return t;
        } catch (e) {
          if (e.message.includes("not configured")) return "Microsoft 365 credentials not configured.";
          return "Microsoft Graph error: " + e.message;
        }
      }

      case "check_beverly_calendar": {
        try {
          if (!MS_CLIENT_ID) return "Microsoft 365 credentials not configured.";
          const daysAhead = Math.min(input.days_ahead || 1, 14);
          let startDate = new Date();
          if (input.date) {
            startDate = new Date(input.date + "T00:00:00");
          }
          // Set start to beginning of day in Malta
          startDate.setHours(0, 0, 0, 0);
          const endDate = new Date(startDate);
          endDate.setDate(endDate.getDate() + daysAhead);
          const startISO = startDate.toISOString();
          const endISO = endDate.toISOString();
          const path = `/users/${BEVERLY_EMAIL}/calendarView?startDateTime=${encodeURIComponent(startISO)}&endDateTime=${encodeURIComponent(endISO)}&$orderby=start/dateTime&$select=subject,start,end,location,organizer,isAllDay,bodyPreview`;
          const res = await msGraphGet(path);
          const events = res.value || [];
          if (!events.length) return `No meetings scheduled for the next ${daysAhead} day(s).`;
          let t = `Found ${events.length} meeting(s):\n\n`;
          events.forEach(event => {
            const startTime = new Date(event.start.dateTime + "Z").toLocaleDateString("en-GB", {
              weekday: "short", year: "numeric", month: "short", day: "numeric",
              hour: "2-digit", minute: "2-digit", timeZone: "Europe/Malta"
            });
            const endTime = new Date(event.end.dateTime + "Z").toLocaleTimeString("en-GB", {
              hour: "2-digit", minute: "2-digit", timeZone: "Europe/Malta"
            });
            const duration = Math.round((new Date(event.end.dateTime) - new Date(event.start.dateTime)) / 60000);
            const location = event.location?.displayName ? ` | Location: ${event.location.displayName}` : "";
            const organizer = event.organizer?.emailAddress?.name || "";
            t += `- **${event.subject || "No title"}**\n`;
            if (event.isAllDay) {
              t += "  All day\n";
            } else {
              t += `  ${startTime} \u2014 ${endTime} (${duration} min)\n`;
            }
            if (location) t += `  ${location}\n`;
            if (organizer && organizer !== "Beverly Cutajar") t += `  Organiser: ${organizer}\n`;
            t += "\n";
          });
          return t;
        } catch (e) {
          if (e.message.includes("not configured")) return "Microsoft 365 credentials not configured.";
          return "Microsoft Graph error: " + e.message;
        }
      }

      case "send_beverly_email": {
        try {
          if (!MS_CLIENT_ID) return "Microsoft 365 credentials not configured.";
          const { to, cc, subject, body, importance } = input;
          if (!to || !to.length || !subject || !body) return "Missing required fields: to, subject, body";
          const message = {
            subject,
            body: { contentType: "HTML", content: body },
            toRecipients: to.map(e => ({ emailAddress: { address: e } })),
            importance: importance || "normal",
          };
          if (cc && cc.length) {
            message.ccRecipients = cc.map(e => ({ emailAddress: { address: e } }));
          }
          const sendResult = await msGraphPost("/users/" + BEVERLY_EMAIL + "/sendMail", { message, saveToSentItems: true });
          if (sendResult.success) {
            const recipientList = to.join(", ") + (cc && cc.length ? " (cc: " + cc.join(", ") + ")" : "");
            return "Email sent successfully from Beverly to " + recipientList + ". Subject: " + JSON.stringify(subject);
          } else {
            return "Failed to send email: " + JSON.stringify(sendResult).substring(0, 500);
          }
        } catch (err) {
          return "Email send error: " + err.message;
        }
      }

      case "create_beverly_calendar_event": {
        try {
          if (!MS_CLIENT_ID) return "Microsoft 365 credentials not configured.";
          const { subject, start, end, attendees, location, body, isOnlineMeeting } = input;
          if (!subject || !start || !end) return "Missing required fields: subject, start, end";
          const event = {
            subject,
            start: { dateTime: start, timeZone: "Europe/Malta" },
            end: { dateTime: end, timeZone: "Europe/Malta" },
            isOnlineMeeting: isOnlineMeeting || false,
          };
          if (body) event.body = { contentType: "HTML", content: body };
          if (location) event.location = { displayName: location };
          if (attendees && attendees.length) {
            event.attendees = attendees.map(e => ({
              emailAddress: { address: e, name: e },
              type: "required"
            }));
          }
          const result = await msGraphPost("/users/" + BEVERLY_EMAIL + "/events", event);
          if (result.id) {
            const startFormatted = new Date(start).toLocaleString("en-GB", { timeZone: "Europe/Malta", dateStyle: "medium", timeStyle: "short" });
            const attendeeList = attendees && attendees.length ? " Invites sent to: " + attendees.join(", ") : "";
            return "Calendar event created: " + JSON.stringify(subject) + " on " + startFormatted + "." + attendeeList;
          } else {
            return "Failed to create event: " + JSON.stringify(result).substring(0, 500);
          }
        } catch (err) {
          return "Calendar event error: " + err.message;
        }
      }

      case "log_odoo_note": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        await odooRPC(input.model, "message_post", [[input.record_id]], {
          body: input.note, message_type: "comment", subtype_xmlid: "mail.mt_note"
        });
        return "Note logged on " + input.model + " ID " + input.record_id + ".";
      }

      case "get_available_tags": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const tags = await odooRPC("crm.tag", "search_read", [[]], { fields: ["id", "name", "color"], order: "name ASC" });
        if (!tags.length) return "No CRM tags found.";
        const colorNames = { 0:"None", 1:"Red", 2:"Orange", 3:"Yellow", 4:"Light Blue", 5:"Purple", 6:"Pink", 7:"Blue", 8:"Dark Purple", 9:"Fuchsia", 10:"Green", 11:"Violet" };
        let t = "CRM Tags (" + tags.length + "):\n\n";
        for (const tag of tags) {
          const count = await odooRPC("crm.lead", "search_count", [[["tag_ids", "in", [tag.id]], ["active", "=", true]]]);
          t += "- " + tag.name + " (Color: " + (colorNames[tag.color] || tag.color) + ") \u2014 " + count + " active leads\n";
        }
        return t;
      }

      case "get_leads_by_tag": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const domain = [["tag_ids.name", "ilike", input.tag], ["active", "=", true]];
        if (input.stage) domain.push(["stage_id.name", "ilike", input.stage]);
        if (input.date_from) domain.push(["create_date", ">=", input.date_from]);
        if (input.date_to) domain.push(["create_date", "<=", input.date_to + " 23:59:59"]);
        const results = await odooRPC("crm.lead", "search_read", [domain], {
          fields: ["id", "name", "partner_id", "stage_id", "expected_revenue", "user_id", "create_date", "tag_ids"],
          limit: input.limit || 50, order: "create_date DESC"
        });
        if (!results.length) return "No leads found with tag '" + input.tag + "'.";
        const allTagIds = [...new Set(results.flatMap(o => o.tag_ids || []))];
        const tagMap = {};
        if (allTagIds.length > 0) {
          const tagRecords = await odooRPC("crm.tag", "search_read", [[["id", "in", allTagIds]]], { fields: ["id", "name"] });
          for (const tr of tagRecords) tagMap[tr.id] = tr.name;
        }
        let t = "Leads tagged '" + input.tag + "' (" + results.length + "):\n\n";
        results.forEach(o => {
          t += "- [ID:" + o.id + "] " + (o.name || "Untitled");
          if (o.partner_id?.[1]) t += " | " + o.partner_id[1];
          t += " | Stage: " + (o.stage_id?.[1] || "Unknown");
          t += " | EUR " + (o.expected_revenue || 0).toLocaleString("en-GB");
          if (o.user_id?.[1]) t += " | " + o.user_id[1];
          const tagNames = (o.tag_ids || []).map(id => tagMap[id] || "").filter(Boolean);
          if (tagNames.length) t += " | Tags: " + tagNames.join(", ");
          t += "\n";
        });
        const total = results.reduce((s, o) => s + (parseFloat(o.expected_revenue) || 0), 0);
        t += "\nTotal value: EUR " + total.toLocaleString("en-GB");
        return t;
      }

      case "update_lead_tags": {
        if (!ODOO_API_KEY) return "Odoo credentials not configured.";
        const ops = [];
        const added = [];
        const removed = [];
        if (input.add_tags && input.add_tags.length) {
          for (const tagName of input.add_tags) {
            let existing = await odooRPC("crm.tag", "search_read", [[["name", "=ilike", tagName]]], { fields: ["id"], limit: 1 });
            let tagId;
            if (existing.length) { tagId = existing[0].id; }
            else { tagId = await odooRPC("crm.tag", "create", [{ name: tagName }]); if (Array.isArray(tagId)) tagId = tagId[0]; }
            ops.push([4, tagId]);
            added.push(tagName);
          }
        }
        if (input.remove_tags && input.remove_tags.length) {
          for (const tagName of input.remove_tags) {
            const existing = await odooRPC("crm.tag", "search_read", [[["name", "=ilike", tagName]]], { fields: ["id"], limit: 1 });
            if (existing.length) { ops.push([3, existing[0].id]); removed.push(tagName); }
          }
        }
        if (!ops.length) return "No tags to add or remove.";
        await odooRPC("crm.lead", "write", [[input.lead_id], { tag_ids: ops }]);
        let msg = "Updated tags on lead ID " + input.lead_id + ".";
        if (added.length) msg += " Added: " + added.join(", ") + ".";
        if (removed.length) msg += " Removed: " + removed.join(", ") + ".";
        return msg;
      }

      case "web_search": {
        const result = await webSearch(input.query, input.num_results || 5);
        if (!result.results.length) return "No results found for: " + input.query;
        let t = "Search results for '" + input.query + "' (" + result.source + "):\n\n";
        result.results.forEach((r, i) => { t += (i+1) + ". " + r.title + "\n   " + r.url + "\n   " + r.description + "\n\n"; });
        return t;
      }

      case "browse_url": {
        const result = await browseUrl(input.url);
        if (result.error) return "Could not read page: " + result.error;
        return "Page: " + (result.title || input.url) + "\n\n" + result.content + (result.truncated ? "\n\n[Content truncated]" : "");
      }

      case "company_lookup": {
        const query = input.domain ? input.domain + " company about" : input.company_name + " company Malta";
        const searchResult = await webSearch(query, 5);
        if (!searchResult.results.length) return "No information found for " + input.company_name;
        const summary = searchResult.results.slice(0, 3).map(r => r.description).filter(Boolean).join(" | ");
        let t = "Company: " + input.company_name + "\n\nSummary: " + (summary || searchResult.results[0].title) + "\n\nSources:\n";
        searchResult.results.forEach(r => { t += "- " + r.title + ": " + r.url + "\n"; });
        return t;
      }

      case "competitor_intel": {
        const [r1, r2] = await Promise.all([
          webSearch(input.competitor_name + " Malta services", 3),
          webSearch(input.competitor_name + " LinkedIn", 3)
        ]);
        const allResults = [...r1.results, ...r2.results];
        if (!allResults.length) return "No competitive intelligence found for " + input.competitor_name;
        let t = "Competitive intel: " + input.competitor_name + "\n\n";
        const seen = new Set();
        allResults.forEach(r => {
          if (!seen.has(r.url)) { seen.add(r.url); t += "- " + r.title + "\n  " + r.url + "\n  " + r.description + "\n\n"; }
        });
        return t;
      }

      // ─── Finance ─────────────────────────────────────────────────────────
      case "project_investment": {
        // Deterministic maths — never let the model do this arithmetic itself.
        const opts = {
          initial: Number(input.initial || 0),
          monthly: Number(input.monthly || 0),
          years: Array.isArray(input.years) && input.years.length ? input.years.map(Number) : [15, 20, 30, 40],
          instrument: input.instrument || "s&p 500",
          terPct: input.ter_pct !== undefined ? Number(input.ter_pct) : undefined,
          inflationPct: input.inflation_pct !== undefined ? Number(input.inflation_pct) : undefined,
          currency: (input.currency || "EUR").toUpperCase(),
        };
        if (input.annual_return_pct !== undefined) {
          const base = Number(input.annual_return_pct);
          opts.returns = {
            conservative: Math.max(0, base - 2), base, optimistic: base + 2,
            label: input.instrument || `${base}% a year`,
          };
        }
        if (opts.initial <= 0 && opts.monthly <= 0) {
          return "I need either a lump sum or a monthly amount to project from.";
        }
        return formatProjection(projectInvestment(opts));
      }

      case "get_market_quote": {
        if (!mkt.marketEnabled()) return "Market data is not configured (FINNHUB_API_KEY missing).";
        const syms = (input.symbols || []).slice(0, 15);
        if (!syms.length) return "No symbols given.";
        const quotes = await mkt.getQuotes(syms);
        const lines = [];
        for (const s of syms) {
          const qt = quotes[s];
          if (!qt) { lines.push(`${s}: no price available`); continue; }
          const sign = qt.changePct >= 0 ? "+" : "";
          lines.push(`${qt.symbol}: ${qt.price} (${sign}${(qt.changePct ?? 0).toFixed(2)}% today)`);
        }
        return lines.join("\n");
      }

      case "research_instrument": {
        if (!mkt.marketEnabled()) return "Market data is not configured (FINNHUB_API_KEY missing).";
        const sym = String(input.symbol).toUpperCase();
        const [profile, quote, news] = await Promise.all([
          mkt.getProfile(sym), mkt.getQuote(sym), mkt.getCompanyNews(sym, input.news_days || 7),
        ]);
        if (!profile && !quote) {
          const alt = await mkt.searchSymbol(sym);
          if (alt.length) return `No data for ${sym}. Did you mean: ${alt.map(a => `${a.symbol} (${a.description})`).join(", ")}?`;
          return `No data found for ${sym}.`;
        }
        const out = [];
        if (profile) out.push(`${profile.name} (${profile.symbol}) — ${profile.industry || "n/a"}, ${profile.exchange || "n/a"}`);
        if (quote) out.push(`Price ${quote.price} ${profile?.currency || ""} (${quote.changePct >= 0 ? "+" : ""}${(quote.changePct ?? 0).toFixed(2)}% today)`);
        if (profile?.marketCap) out.push(`Market cap ${Math.round(profile.marketCap).toLocaleString("en-GB")}m`);
        if (news.length) {
          out.push("\nRecent news:");
          for (const n of news) out.push(`- ${n.headline} (${n.source})`);
        }
        return out.join("\n");
      }

      case "get_portfolio": {
        if (!dbAvailable()) return "Portfolio storage is unavailable — the database is not connected.";
        const valued = await fin.valuePortfolio(input.account || null);
        if (!valued.holdings.length) return "No holdings recorded yet. Tell me what she holds, or import from Trading 212.";
        const cur = valued.currency;
        const out = [`*Portfolio* — ${cur} ${Math.round(valued.total).toLocaleString("en-GB")}`];
        if (valued.unrealisedPct !== null) {
          out.push(`Against cost: ${valued.unrealised >= 0 ? "+" : ""}${Math.round(valued.unrealised).toLocaleString("en-GB")} (${valued.unrealisedPct >= 0 ? "+" : ""}${valued.unrealisedPct.toFixed(1)}%)`);
        }
        out.push("");
        for (const h of valued.holdings) {
          if (h.valueBase === null) { out.push(`${h.symbol}: ${h.quantity} — price unavailable`); continue; }
          const pl = h.unrealisedPct === null ? "" : ` ${h.unrealisedPct >= 0 ? "+" : ""}${h.unrealisedPct.toFixed(1)}%`;
          out.push(`${h.symbol}: ${Math.round(h.valueBase).toLocaleString("en-GB")} ${cur} (${(h.weightPct ?? 0).toFixed(1)}%)${pl}`);
        }
        const alloc = fin.allocationByClass(valued);
        if (alloc.length > 1) {
          out.push("\nBy asset class: " + alloc.map(a => `${a.assetClass} ${a.pct.toFixed(0)}%`).join(", "));
        }
        const conc = fin.concentrationFlags(valued);
        if (conc.length) { out.push(""); for (const c of conc) out.push(`⚠ ${c.detail}`); }
        if (valued.problems.length) out.push(`\nCouldn't price: ${valued.problems.join("; ")}`);
        return out.join("\n");
      }

      case "record_holding": {
        if (!dbAvailable()) return "Portfolio storage is unavailable — the database is not connected.";
        const h = await fin.upsertHolding({
          symbol: input.symbol, quantity: Number(input.quantity),
          avgCost: input.avg_cost !== undefined ? Number(input.avg_cost) : null,
          name: input.name || null, assetClass: input.asset_class || "equity",
          currency: (input.currency || "EUR").toUpperCase(),
          couponRate: input.coupon_rate !== undefined ? Number(input.coupon_rate) : null,
          maturity: input.maturity || null, account: input.account || "default",
        });
        return h ? `Recorded ${h.quantity} ${h.symbol}${h.avg_cost ? ` at ${h.avg_cost}` : ""}.` : "Could not record that holding.";
      }

      case "remove_holding": {
        if (!dbAvailable()) return "Portfolio storage is unavailable — the database is not connected.";
        const gone = await fin.removeHolding(input.symbol, input.account || "default");
        return gone ? `Removed ${String(input.symbol).toUpperCase()}.` : `No holding found for ${String(input.symbol).toUpperCase()}.`;
      }

      case "log_trade": {
        if (!dbAvailable()) return "Trade storage is unavailable — the database is not connected.";
        const t = await fin.recordTrade({
          symbol: input.symbol, side: input.side, quantity: Number(input.quantity),
          price: Number(input.price), fees: Number(input.fees || 0),
          currency: (input.currency || "EUR").toUpperCase(),
          tradedAt: input.traded_at || null, account: input.account || "default",
        });
        if (!t) return "Could not record that trade.";
        return `Logged: ${t.side} ${t.quantity} ${t.symbol} at ${t.price}.`;
      }

      case "list_trades": {
        if (!dbAvailable()) return "Trade storage is unavailable — the database is not connected.";
        const rows = await fin.listTrades({
          symbol: input.symbol || null, since: input.since || null, limit: input.limit || 30,
        });
        if (!rows.length) return "No trades recorded.";
        return rows.map(t =>
          `${String(t.traded_at).slice(0, 10)} ${t.side} ${t.quantity} ${t.symbol} @ ${t.price}${Number(t.fees) ? ` (fees ${t.fees})` : ""}`
        ).join("\n");
      }

      case "trading_performance": {
        if (!dbAvailable()) return "Trade storage is unavailable — the database is not connected.";
        const days = input.days || 90;
        const d = await fin.tradingDiscipline({ days });
        if (!d.enoughData) return `Only ${d.tradeCount} trade(s) recorded in the last ${days} days — not enough to draw anything from yet.`;
        const out = [`*Trading — last ${days} days*`];
        out.push(`${d.tradeCount} trades, ${d.roundTrips} closed round trips.`);
        if (d.winRate !== null) out.push(`Win rate ${d.winRate.toFixed(0)}%. Average win ${d.avgWin.toFixed(0)}, average loss ${d.avgLoss.toFixed(0)}.`);
        if (d.profitFactor !== null && Number.isFinite(d.profitFactor)) out.push(`Profit factor ${d.profitFactor.toFixed(2)}${d.profitFactor < 1 ? " — below 1 means the losses outweigh the wins." : ""}`);
        out.push(`Net realised: ${d.netRealised >= 0 ? "+" : ""}${d.netRealised.toFixed(0)}.`);
        if (d.avgWinHoldDays || d.avgLossHoldDays) out.push(`Held winners ${d.avgWinHoldDays.toFixed(0)}d, losers ${d.avgLossHoldDays.toFixed(0)}d.`);
        if (d.flags.length) {
          out.push("\nPatterns worth knowing:");
          for (const f of d.flags) out.push(`${f.severity === "high" ? "⚠ " : ""}${f.detail}`);
        } else {
          out.push("\nNo problem patterns in the data.");
        }
        return out.join("\n");
      }

      case "journal_trade": {
        if (!dbAvailable()) return "Journal storage is unavailable — the database is not connected.";
        const e = await fin.addJournalEntry({
          symbol: input.symbol, thesis: input.thesis || null, emotion: input.emotion || null,
          planExit: input.plan_exit !== undefined ? Number(input.plan_exit) : null,
          planStop: input.plan_stop !== undefined ? Number(input.plan_stop) : null,
        });
        if (!e) return "Could not save that journal entry.";
        return `Journal entry ${e.id} saved for ${e.symbol}.${e.plan_stop === null ? " No stop level set — worth deciding one now rather than in the moment." : ""}`;
      }

      case "review_journal": {
        if (!dbAvailable()) return "Journal storage is unavailable — the database is not connected.";
        if ((input.action || "list") === "close") {
          if (!input.entry_id) return "I need the journal entry id to close it.";
          const closed = await fin.closeJournalEntry(input.entry_id, {
            outcome: input.outcome || null, lesson: input.lesson || null,
          });
          return closed ? `Closed journal entry ${closed.id} for ${closed.symbol}.` : "No entry with that id.";
        }
        const rows = await fin.listJournal({ symbol: input.symbol || null, limit: input.limit || 10 });
        if (!rows.length) return "Nothing in the journal yet.";
        return rows.map(j => {
          const bits = [`[${j.id}] ${j.symbol} — ${String(j.created_at).slice(0, 10)}`];
          if (j.thesis) bits.push(`  Thesis: ${j.thesis}`);
          if (j.plan_stop !== null || j.plan_exit !== null) bits.push(`  Plan: exit ${j.plan_exit ?? "—"}, stop ${j.plan_stop ?? "—"}`);
          if (j.outcome) bits.push(`  Outcome: ${j.outcome}`);
          if (j.lesson) bits.push(`  Lesson: ${j.lesson}`);
          return bits.join("\n");
        }).join("\n\n");
      }

      case "manage_watchlist": {
        if (!dbAvailable()) return "Watchlist storage is unavailable — the database is not connected.";
        const action = input.action || "list";
        if (action === "add") {
          if (!input.symbol) return "Which symbol?";
          const w = await fin.addToWatchlist({
            symbol: input.symbol, note: input.note || null,
            alertAbove: input.alert_above !== undefined ? Number(input.alert_above) : null,
            alertBelow: input.alert_below !== undefined ? Number(input.alert_below) : null,
          });
          if (!w) return "Could not add that.";
          const levels = [];
          if (w.alert_above !== null) levels.push(`above ${w.alert_above}`);
          if (w.alert_below !== null) levels.push(`below ${w.alert_below}`);
          return `Watching ${w.symbol}${levels.length ? `, alerting ${levels.join(" or ")}` : ""}.`;
        }
        if (action === "remove") {
          const gone = await fin.removeFromWatchlist(input.symbol);
          return gone ? `Removed ${String(input.symbol).toUpperCase()} from the watchlist.` : "That wasn't on the watchlist.";
        }
        const list = await fin.listWatchlist();
        if (!list.length) return "Watchlist is empty.";
        const quotes = mkt.marketEnabled() ? await mkt.getQuotes(list.map(w => w.symbol)) : {};
        return list.map(w => {
          const qt = quotes[w.symbol];
          const levels = [];
          if (w.alert_above !== null) levels.push(`↑${w.alert_above}`);
          if (w.alert_below !== null) levels.push(`↓${w.alert_below}`);
          return `${w.symbol}${qt ? ` ${qt.price}` : ""}${levels.length ? ` (${levels.join(" ")})` : ""}${w.note ? ` — ${w.note}` : ""}`;
        }).join("\n");
      }

      case "import_broker_data": {
        if (!dbAvailable()) return "Storage is unavailable — the database is not connected.";
        if (input.source === "t212") {
          if (!fin.t212Enabled()) return "Trading 212 is not connected (T212_API_KEY missing).";
          const r = await fin.importFromT212();
          if (!r.ok) return `Trading 212 import failed: ${r.reason}`;
          return `Imported ${r.imported} position(s) from Trading 212${r.cash !== null ? `, cash ${r.cash}` : ""}.`;
        }
        if (!input.text) return "Paste the statement or CSV content and I'll parse it.";
        const r = await fin.importStatement(input.text);
        if (!r.ok) return `Could not parse that: ${r.reason}`;
        let msg = `Imported ${r.inserted} trade(s).`;
        if (r.skipped) msg += ` ${r.skipped} already on record.`;
        if (r.rejected.length) msg += ` ${r.rejected.length} row(s) I couldn't read reliably — tell me if you want those listed.`;
        return msg;
      }

      // ─── Memory ──────────────────────────────────────────────────────────
      case "log_open_item": {
        if (!dbAvailable()) return "Memory storage is unavailable — the database is not connected.";
        const it = await items.createItem({
          title: input.title, kind: input.kind || "commitment", detail: input.detail || null,
          counterparty: input.counterparty || null, owner: input.owner || "beverly",
          dueDate: input.due_date || null,
        });
        return it ? `Logged (${it.kind} #${it.id}).` : "Could not log that.";
      }

      case "list_open_items": {
        if (!dbAvailable()) return "Memory storage is unavailable — the database is not connected.";
        const rows = await items.listItems({
          status: input.status || "open", kind: input.kind || null,
          counterparty: input.counterparty || null, overdueOnly: Boolean(input.overdue_only),
          limit: input.limit || 25,
        });
        return items.formatItems(rows, {
          heading: input.overdue_only ? "Overdue" : `${input.kind || "Open"} items`,
        });
      }

      case "update_open_item": {
        if (!dbAvailable()) return "Memory storage is unavailable — the database is not connected.";
        const up = await items.updateItem(input.id, {
          title: input.title || null, detail: input.detail || null,
          dueDate: input.due_date || null, counterparty: input.counterparty || null,
          status: input.status || null,
        });
        if (!up) return "No item with that id.";
        return up.status === "open" ? `Updated #${up.id}.` : `Marked #${up.id} as ${up.status}.`;
      }

      case "log_contact": {
        if (!dbAvailable()) return "Memory storage is unavailable — the database is not connected.";
        const r = await items.touchRelationship(input.name, {
          org: input.org || null, role: input.role || null,
          cadenceDays: input.cadence_days !== undefined ? Number(input.cadence_days) : null,
          notes: input.notes || null, at: input.at || null,
        });
        return r ? `Logged contact with ${r.name}.` : "Could not log that.";
      }

      case "list_contacts": {
        if (!dbAvailable()) return "Memory storage is unavailable — the database is not connected.";
        const rows = await items.listRelationships({ limit: input.limit || 30 });
        if (!rows.length) return "No contacts tracked yet.";
        const now = Date.now();
        return rows.map(r => {
          const days = r.last_contact_at ? Math.floor((now - new Date(r.last_contact_at)) / 86400000) : null;
          const stale = r.cadence_days && days !== null && days > r.cadence_days;
          return `${r.name}${r.org ? ` (${r.org})` : ""}${days !== null ? ` — ${days}d ago` : ""}${stale ? " ⚠ gone quiet" : ""}`;
        }).join("\n");
      }

      default: return "Unknown tool: " + name;
    }
  } catch(err) {
    console.error("Tool " + name + " error:", err.message);
    return "Error: " + err.message;
  }
}

// ─── Core Message Handler ─────────────────────────────────────────────────────

// --- Conversation Memory ---
// Superseded by lib/memory.js, which persists to Postgres and survives a
// redeploy. The old in-process object lived here; it is gone rather than left
// dormant so there is one place memory can come from.

// ─── Reverse watchdog — Sam monitors milo-api ────────────────────────────────
// milo-api runs the primary every-5-min Sam health monitor. If milo-api
// itself dies, no one alerts on Sam — Beverly would still get replies for
// a while but the safety net is gone. This reverse watchdog closes the
// loop: Sam pings milo-api every 5 minutes and Telegram-alerts the admin
// chat list after 2 consecutive misses. Mutual monitoring means at least
// one of the two services has to fail-with-no-alert simultaneously for
// silence to persist undetected, which combined with an external
// uptime monitor (cron-job.org / UptimeRobot, see ops doc) is the
// bulletproof tier.
const miloWatchdog = {
  consecutiveFailures: 0,
  isDown: false,
  lastAlertAt: 0,
};
const MILO_WATCHDOG_FAIL_THRESHOLD = 2;
const MILO_WATCHDOG_ALERT_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour while down
setInterval(async () => {
  let ok = false;
  let detail = '';
  const t = Date.now();
  try {
    const res = await fetch(MILO_HEALTH_URL, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      detail = `HTTP ${res.status} after ${Date.now() - t}ms`;
    } else {
      ok = true;
    }
  } catch (err) {
    detail = err.name === 'TimeoutError' || err.name === 'AbortError'
      ? `Timeout after ${Date.now() - t}ms`
      : `Fetch error: ${err.message}`;
  }
  if (ok) {
    if (miloWatchdog.isDown) {
      miloWatchdog.isDown = false;
      miloWatchdog.consecutiveFailures = 0;
      logEvent('MILO_RECOVERED', { wallMs: Date.now() - t });
      await alertAdmin('Milo-api recovered — Sam monitor is back online.', {
        title: 'Milo-api watchdog: recovered',
        severity: 'info',
      });
    }
    miloWatchdog.consecutiveFailures = 0;
    return;
  }
  miloWatchdog.consecutiveFailures++;
  logEvent('MILO_FAILED', {
    consec: miloWatchdog.consecutiveFailures,
    detail: detail.slice(0, 200),
  });
  const justCrossed =
    !miloWatchdog.isDown && miloWatchdog.consecutiveFailures >= MILO_WATCHDOG_FAIL_THRESHOLD;
  const cooldownElapsed =
    miloWatchdog.isDown && Date.now() - miloWatchdog.lastAlertAt > MILO_WATCHDOG_ALERT_COOLDOWN_MS;
  if (justCrossed || cooldownElapsed) {
    if (justCrossed) miloWatchdog.isDown = true;
    miloWatchdog.lastAlertAt = Date.now();
    await alertAdmin(
      `*Milo-api watchdog: DOWN*\n\n`
      + `URL: ${MILO_HEALTH_URL}\n`
      + `Detail: ${detail}\n`
      + `Consecutive failures: ${miloWatchdog.consecutiveFailures}\n\n`
      + `Sam-monitor (the primary alert path for Sam outages) is offline. `
      + `Sam itself is still healthy if you got this message, but if Sam *also* goes down `
      + `between now and milo-api recovery, only the external uptime monitor will catch it. `
      + `Open Railway dashboard, project feisty-vision, service milo-api, and check the deploy / logs.`,
      { title: 'Milo-api watchdog: DOWN', severity: 'critical' },
    );
  }
}, 5 * 60 * 1000);

// ─── Beverly's proactive cadence ─────────────────────────────────────────────
// Was a single 07:00 greeting whose only dedupe state was a file in /tmp that
// Railway wipes on redeploy, so a deploy could double-send or skip it. Now the
// full chief-of-staff cadence, scheduled in lib/proactive.js with dedupe keys
// in Postgres: morning briefing, Friday debrief, overdue chases,
// stale-relationship checks, meeting prep and watchlist alerts.
//
// Each briefing's data is assembled deterministically in code; Claude is called
// once per briefing purely to write it in Sam's voice.

// Beverly's calendar, shaped for the proactive layer. Returns [] rather than
// throwing so a Graph outage degrades the briefing instead of killing the tick.
async function getBeverlyCalendarEvents(daysAhead = 1) {
  if (!BEVERLY_EMAIL || !MS_CLIENT_ID) return [];
  try {
    const start = new Date();
    const end = new Date(Date.now() + daysAhead * 86_400_000);
    const path = `/users/${BEVERLY_EMAIL}/calendarView`
      + `?startDateTime=${start.toISOString()}&endDateTime=${end.toISOString()}`
      + `&$orderby=start/dateTime&$top=20`;
    const data = await msGraphGet(path);
    if (!data || !Array.isArray(data.value)) return [];
    return data.value.map((e) => {
      // Graph returns a naive timestamp plus a separate zone field.
      const raw = e.start?.dateTime;
      const startsAt = raw ? new Date(raw.endsWith('Z') ? raw : `${raw}Z`) : null;
      return {
        id: e.id,
        subject: e.subject || '(no subject)',
        startsAt: startsAt ? startsAt.toISOString() : null,
        time: startsAt
          ? startsAt.toLocaleTimeString('en-GB', { timeZone: 'Europe/Malta', hour: '2-digit', minute: '2-digit' })
          : '',
        location: e.location?.displayName || '',
        attendees: (e.attendees || []).map((a) => a.emailAddress?.name).filter(Boolean).slice(0, 4).join(', '),
      };
    });
  } catch (err) {
    console.error(`[CALENDAR] ${err.message}`);
    return [];
  }
}

// One Claude call, in Sam's voice, over a digest built in code.
async function askSamToWrite(instruction, digest) {
  try {
    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      ...CLAUDE_THINKING,
      max_tokens: 500,
      // Proactive messages need the finance, memory and calendar context but
      // never the Malta funding-scheme rules — scope it like any other call.
      system: systemBlocks(buildSystemPrompt(['memory', 'finance', 'm365'])),
      messages: [{
        role: 'user',
        content: digest && digest.trim()
          ? `${instruction}\n\nHere is the data. Use only what is actually in it — never invent a figure or a meeting.\n\n${digest}`
          : instruction,
      }],
    });
    let text = '';
    for (const block of response.content) if (block.type === 'text') text += block.text;
    return text.trim() || null;
  } catch (err) {
    console.error(`[PROACTIVE] Claude write failed: ${err.message}`);
    return null;
  }
}

/**
 * Deliver a proactive message to Beverly, loudly.
 *
 * WhatsApp is her ONLY channel — she does not use Telegram — and Meta rejects
 * free-form messages sent more than 24 hours after her last inbound message
 * (error 131047). Beverly cannot tell "Sam had nothing to say" from "Sam's
 * briefing was rejected", so a silent drop here is the worst failure mode this
 * bot has.
 *
 * Order:
 *   1. WhatsApp free-form. Success -> done.
 *   2. Rejected -> queue the message in Postgres. It is delivered the moment
 *      her next inbound message reopens the window (see the /whatsapp webhook).
 *   3. Send the approved template nudge if one is configured — templates are
 *      the one message type Meta allows outside the window, and her reply is
 *      exactly what reopens it.
 *   4. Alert the admin chat naming the cause, so a rejection is never silent.
 */
async function sendProactiveToBeverly(text) {
  const wa = await sendWhatsApp(BEVERLY_WA_NUMBER, text);
  if (wa.ok) return;

  const windowClosed = wa.code === 131047;
  logEvent('PROACTIVE_WA_REJECTED', { code: wa.code, error: (wa.error || '').slice(0, 120) });

  let queuedId = null;
  if (dbAvailable()) {
    queuedId = await queueProactive(text);
    if (queuedId) logEvent('PROACTIVE_QUEUED', { id: queuedId, len: text.length });
  }

  // Nudge at most once per closed-window episode: re-arm after 20h so the
  // daily briefing can nudge again tomorrow, but six rejected sends in one
  // quiet day produce one template, not six.
  let nudged = false;
  if (windowClosed && WA_TEMPLATE_NAME) {
    const last = await kvGet('proactive:last-nudge');
    const lastAt = last?.at ? new Date(last.at).getTime() : 0;
    if (Date.now() - lastAt > 20 * 3_600_000) {
      nudged = await sendWhatsAppTemplate(BEVERLY_WA_NUMBER, WA_TEMPLATE_NAME, WA_TEMPLATE_LANG);
      if (nudged) await kvSet('proactive:last-nudge', { at: new Date().toISOString() });
    }
  }

  // Built once, reused for both destinations. Gordon's copy stops here —
  // deliberately no content preview, since Gordon's group has members beyond
  // whoever is on ADMIN_TELEGRAM_CHAT_IDS. See lib/gordon.js for why this is
  // a standalone pure function rather than inlined.
  const facts = describeProactiveRejection({
    windowClosed, waError: wa.error, waCode: wa.code, queuedId,
    templateConfigured: Boolean(WA_TEMPLATE_NAME), nudged,
  });

  await alertAdmin(
    `*Sam: proactive WhatsApp to Beverly rejected*\n\n${facts}\nMessage began: "${text.slice(0, 120)}..."`,
    {
      title: 'Sam: proactive WhatsApp to Beverly rejected',
      gordonText: facts,
      // The routine 24h-window case is handled gracefully (queued + nudge),
      // so it's a warning; anything else is an unrecognised WhatsApp API
      // failure worth Gordon's operators seeing as critical.
      severity: windowClosed ? 'warning' : 'critical',
    },
  );
}

/**
 * Send an approved template message. The only message type Meta permits
 * outside the 24-hour window. Returns true on success.
 */
async function sendWhatsAppTemplate(to, name, lang = 'en') {
  const dest = String(to).replace(/^wa_/, '');
  try {
    await fetchJSON(
      `https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_NUMBER_ID}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WA_ACCESS_TOKEN}` },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: dest,
          type: 'template',
          template: { name, language: { code: lang } },
        }),
      },
    );
    logEvent('TEMPLATE_SENT', { name, to: dest.slice(-4) });
    return true;
  } catch (err) {
    console.error(`[TEMPLATE] send failed: ${err.message}`);
    return false;
  }
}

/**
 * Deliver anything that queued up while Beverly's window was closed.
 *
 * Called from the /whatsapp webhook the moment she messages Sam — her inbound
 * message is precisely what reopens the window, so these sends will succeed.
 * Runs before her message is answered so the missed briefing reads in order.
 */
async function flushPendingProactive(senderNumber) {
  if (!dbAvailable()) return;
  if (senderNumber !== BEVERLY_WA_NUMBER) return;
  try {
    const pending = await undeliveredProactive(5);
    if (!pending.length) return;
    const delivered = [];
    for (const p of pending) {
      const when = new Date(p.created_at).toLocaleString('en-GB', {
        timeZone: 'Europe/Malta', weekday: 'short', hour: '2-digit', minute: '2-digit',
      });
      const r = await sendWhatsApp(BEVERLY_WA_NUMBER, `While you were away (${when}):\n\n${p.body}`);
      if (r.ok) delivered.push(p.id);
      else break; // window somehow still closed — keep the rest queued
    }
    if (delivered.length) {
      await markProactiveDelivered(delivered);
      logEvent('PROACTIVE_FLUSHED', { count: delivered.length });
    }
  } catch (err) {
    console.error(`[PROACTIVE] flush failed: ${err.message}`);
  }
}

function startBeverlyProactive() {
  if (!BEVERLY_WA_NUMBER) {
    logEvent('PROACTIVE_SKIP', { reason: 'BEVERLY_WA_NUMBER not set' });
    return null;
  }
  return startProactive({
    send: sendProactiveToBeverly,
    // Jonathan's rule: the morning brief goes out in text and voice. Voice is
    // additive — if WhatsApp rejected the text, the voice note will fail the
    // same way and sendVoiceReply already swallows that quietly.
    sendVoice: (text) => sendVoiceReply(BEVERLY_WA_NUMBER, text),
    ask: askSamToWrite,
    getCalendar: getBeverlyCalendarEvents,
    // So a scheduled digest that Claude fails to write (even after retrying)
    // shows up on ADMIN_TELEGRAM_CHAT_IDS/Gordon instead of vanishing.
    alertAdmin,
  });
}

async function handleMessage(chatId, userMessage, userName, channel = 'telegram') {
  const msgStartedAt = Date.now();
  let toolCallCount = 0;
  logEvent('MSG', {
    chat: chatId,
    channel,
    user: userName,
    len: userMessage.length,
  });
  console.log(`[${channel.toUpperCase()}] Message from ${userName} (${chatId}): ${userMessage}`);

  // Send typing indicator
  if (channel === 'telegram') {
    await sendTypingAction(chatId);
  }

  try {
    // Build messages array - NO pre-fetching of pipeline data
    // Sam will use tools to query data on-demand
    // Load persistent conversation context. The summary rides in the system
    // prompt rather than as a turn, so message alternation stays valid.
    const { messages: previousMessages, summary } = await loadContext(chatId);
    const messages = [...previousMessages, { role: 'user', content: userMessage }];
    console.log(`[MEMORY] ${chatId}: ${previousMessages.length} history entries${summary ? ' + summary' : ''} + new message`);

    // Ask Hermes which data domains this message actually needs, then send
    // Claude only the matching tools and prompt sections. null means the
    // router is off or unsure — fall back to the full set.
    // Hermes first; a free keyword pass covers a router outage so the fallback
    // path stays cheap rather than sending all 43 tool schemas.
    let domains = await classifyDomains(userMessage);
    let routedBy = 'hermes';
    if (domains === null) {
      domains = heuristicDomains(userMessage);
      routedBy = 'keywords';
      if (domains === null) {
        // A short follow-up ("yes, send it", "do that") carries no keywords of
        // its own but continues whatever came before, so widen the window to
        // the last exchange rather than falling back to all 43 tool schemas.
        const recent = previousMessages.slice(-2)
          .map((m) => (typeof m.content === 'string' ? m.content : ''))
          .join(' ');
        domains = recent ? heuristicDomains(recent) : null;
        routedBy = domains === null ? 'fallback-all' : 'keywords-context';
      }
    }
    const activeTools = toolsForDomains(domains);
    const staticPrompt = buildSystemPrompt(domains);
    const systemPrompt = systemBlocks(staticPrompt, summary);
    logEvent('ROUTE', {
      chat: chatId,
      by: routedBy,
      domains: domains === null ? 'unclassified' : (domains.join(',') || 'none'),
      tools: activeTools.length,
      promptChars: staticPrompt.length + (summary ? summary.length : 0),
    });

    // First Claude call WITH tools
    let response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      ...CLAUDE_THINKING,
      max_tokens: 4096,
      cache_control: { type: 'ephemeral' },  // automatic: caches the conversation tail
      system: systemPrompt,
      ...(activeTools.length ? { tools: activeTools } : {}),
      messages
    });
    logCacheUsage('turn', response.usage);

    // Tool-use loop - let Claude call tools and get results
    let iterations = 0;
    while (response.stop_reason === 'tool_use' && iterations < 10) {
      iterations++;
      console.log(`Tool-use iteration ${iterations}`);

      // Add assistant response to messages
      messages.push({ role: 'assistant', content: response.content });

      // Process each tool call
      const toolResults = [];
      for (const block of response.content) {
        if (block.type === 'tool_use') {
          toolCallCount++;
          const toolStartedAt = Date.now();
          console.log(`Calling tool: ${block.name}`, JSON.stringify(block.input).substring(0, 200));
          let result;
          let toolOk = true;
          try {
            // 60s budget per tool call. Future-proofs against any new tool
            // (or any existing tool's underlying upstream) hanging without
            // its own AbortSignal. The May 19 outage class cannot recur
            // even if a new tool ships without its own timeout.
            result = await withTimeout(
              handleToolCall(block.name, block.input),
              60_000,
              `tool '${block.name}'`,
            );
          } catch (toolErr) {
            toolOk = false;
            console.error(`Tool ${block.name} crashed: ${toolErr.message}`);
            result = `Tool ${block.name} failed: ${toolErr.message}`;
          }
          logEvent('TOOL', {
            chat: chatId,
            tool: block.name,
            wallMs: Date.now() - toolStartedAt,
            ok: toolOk,
          });
          // A large result is re-sent on every subsequent iteration of this
          // loop, so condensing it once via Hermes pays for itself repeatedly.
          let payload = typeof result === 'string' ? result : JSON.stringify(result);
          if (toolOk && payload.length > 4000) {
            const condensed = await condenseToolResult(block.name, payload, userMessage);
            if (condensed) {
              logEvent('CONDENSE', { tool: block.name, from: payload.length, to: condensed.length });
              payload = condensed;
            }
          }
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: payload
          });
        }
      }

      // Add tool results and call Claude again
      messages.push({ role: 'user', content: toolResults });

      // Send another typing indicator for long tool chains
      if (channel === 'telegram') {
        await sendTypingAction(chatId);
      }

      response = await anthropic.messages.create({
        model: CLAUDE_MODEL,
        ...CLAUDE_THINKING,
        max_tokens: 4096,
        cache_control: { type: 'ephemeral' },
        system: systemPrompt,
        ...(activeTools.length ? { tools: activeTools } : {}),
        messages
      });
      logCacheUsage(`tool-iter-${iterations}`, response.usage);
    }

    // If we hit max iterations and Claude still wants tools, make one final call WITHOUT tools to force a text summary
    if (response.stop_reason === 'tool_use' && iterations >= 10) {
      console.log('[MEMORY] Hit max tool iterations, forcing text-only response');
      messages.push({ role: 'assistant', content: response.content });
      messages.push({ role: 'user', content: [{ type: 'text', text: 'Please summarise what you found so far and give Beverly the best answer you can with the information gathered. Do not call any more tools.' }] });
      response = await anthropic.messages.create({
        model: CLAUDE_MODEL,
        ...CLAUDE_THINKING,
        max_tokens: 4096,
        cache_control: { type: 'ephemeral' },
        system: systemPrompt,
        messages
      });
    }

    // Extract final text response
    let reply = '';
    for (const block of response.content) {
      if (block.type === 'text') {
        reply += block.text;
      }
    }

    if (!reply) {
      reply = 'I processed your request but could not generate a text response. Please try rephrasing.';
    }

    // Send via appropriate channel
    // Save conversation turns to history
    await saveTurn(chatId, 'user', userMessage, channel);
    if (reply) {
      await saveTurn(chatId, 'assistant', reply, channel);
    }

    if (channel === 'whatsapp') {
      await sendWhatsApp(chatId, reply);
      // Reply-to-voice: if Beverly approached Sam by voice note, answer with
      // voice too (text already sent above). Guarded — audio failure = text only.
      if (typeof userMessage === 'string' && userMessage.startsWith('[Voice message]')) {
        await sendVoiceReply(chatId, reply);
      }
    } else {
      await sendTelegram(chatId, reply);
    }
    logEvent('REPLY', {
      chat: chatId,
      channel,
      wallMs: Date.now() - msgStartedAt,
      tools: toolCallCount,
      len: reply.length,
      ok: true,
    });

    // Fold aged-out turns into the rolling summary. Deliberately after the
    // reply is sent and deliberately not awaited — Beverly never waits on
    // housekeeping, and a failure here is logged, not surfaced.
    maybeCompress(chatId).catch((err) => console.error(`[MEMORY] compress: ${err.message}`));
  } catch (err) {
    logEvent('REPLY', {
      chat: chatId,
      channel,
      wallMs: Date.now() - msgStartedAt,
      tools: toolCallCount,
      ok: false,
      error: String(err?.message || err).slice(0, 200),
    });
    console.error(`[ERROR] handleMessage [${channel}] ${chatId}:`, err?.status || err?.code || '', err?.message || err);
    let errorMsg;
    if (err?.status === 429) {
      errorMsg = "I'm being rate-limited right now. Give me 30 seconds and try again.";
    } else if (err?.status === 529 || err?.status === 503) {
      errorMsg = "Claude is temporarily overloaded. Try again in a minute.";
    } else if (err?.status === 401) {
      errorMsg = "There's an authentication issue with my AI service. Jonathan will need to check the API key.";
    } else if (err?.message?.includes('context') || err?.message?.includes('token')) {
      errorMsg = "That conversation got too long for me to process. Let me start fresh \u2014 please ask your question again.";
      // Shrink the replayed window and fold the rest into the summary. Never
      // delete the stored history here — Beverly's long-term memory must not
      // be a casualty of one overlong message.
      resetLiveWindow(chatId).catch((e) => console.error(`[MEMORY] reset: ${e.message}`));
    } else {
      errorMsg = "Sorry, I hit an error processing that. Please try again.";
    }
    try {
      if (channel === 'whatsapp') {
        await sendWhatsApp(chatId, errorMsg);
      } else {
        await sendTelegram(chatId, errorMsg);
      }
    } catch (sendErr) {
      console.error(`[ERROR] Failed to send error message to ${chatId}:`, sendErr?.message || sendErr);
    }
  }
}


// ─── WhatsApp Sending ─────────────────────────────────────
// Strip markdown so TTS reads clean prose (Sam has no stripMarkdown util).
function stripForVoice(text) {
  return String(text || "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Send an OGG/Opus buffer as a WhatsApp voice note (media upload + audio msg).
async function sendWhatsAppVoice(to, oggBuffer) {
  const dest = String(to).replace(/^wa_/, ""); // handleMessage keys WA chats as wa_<number>
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("file", new Blob([oggBuffer], { type: "audio/ogg" }), "sam.ogg");
  const up = await fetch(`https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_NUMBER_ID}/media`, {
    method: "POST", headers: { Authorization: `Bearer ${WA_ACCESS_TOKEN}` }, body: form,
  });
  const uj = await up.json();
  if (!up.ok || !uj.id) throw new Error(`media upload failed: ${up.status} ${JSON.stringify(uj).slice(0, 150)}`);
  const send = await fetch(`https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WA_ACCESS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: dest, type: "audio", audio: { id: uj.id } }),
  });
  if (!send.ok) throw new Error(`audio send failed: ${send.status} ${(await send.text()).slice(0, 150)}`);
}

// Synth text → WhatsApp voice note, fully guarded (never throws to the caller).
async function sendVoiceReply(to, text) {
  try {
    const ogg = await synthesizeWhatsappVoice(stripForVoice(text));
    if (ogg) { await sendWhatsAppVoice(to, ogg); console.log(`[VOICE] Sam voice sent to ${to} (${ogg.length}b)`); }
    else console.warn("[VOICE] synthesis returned null — text only");
  } catch (e) { console.error("[VOICE] Sam voice reply failed:", e.message); }
}

/**
 * Send a WhatsApp text, chunked to Meta's 4096-char message limit.
 *
 * Returns { ok, code, error } rather than throwing, and callers that ignore
 * the return value behave exactly as before. The return value matters for
 * PROACTIVE sends: Meta only allows free-form messages within 24 hours of the
 * recipient's last inbound message (error code 131047 outside it), so a
 * morning briefing to a Beverly who went quiet yesterday is rejected — and
 * this function used to swallow that rejection into a console line nobody
 * reads. sendProactiveToBeverly() now uses the result to fall back and alert.
 */
async function sendWhatsApp(to, text) {
  const dest = String(to).replace(/^wa_/, ""); // handleMessage keys WA chats as wa_<number>
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    chunks.push(remaining.substring(0, 4000));
    remaining = remaining.substring(4000);
  }
  const result = { ok: true, code: null, error: null };
  for (const chunk of chunks) {
    try {
      await fetchJSON(
        `https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_NUMBER_ID}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${WA_ACCESS_TOKEN}`,
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: dest,
            type: 'text',
            text: { body: chunk },
          }),
        }
      );
    } catch (err) {
      console.error('WhatsApp send error:', err.message);
      result.ok = false;
      result.error = String(err.message || err).slice(0, 300);
      // Meta's error shape: { error: { code, message, ... } }
      result.code = err.body?.error?.code ?? err.statusCode ?? null;
    }
  }
  return result;
}

// ─── Upstream health pings (used by /healthz/deep + daily self-test) ─────────
// Each ping is independently timeout-bounded and returns a structured result.
// Promise.all in /healthz/deep runs them in parallel so one slow upstream
// cannot block detection of another. Failures are returned, not thrown — the
// caller decides aggregate status.

async function pingClaude() {
  const t = Date.now();
  try {
    // 10-token max response keeps the cost near zero (~$0.0001 per call) and
    // forces the request to complete in a single round-trip.
    const r = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      ...CLAUDE_THINKING,
      max_tokens: 10,
      messages: [{ role: 'user', content: 'pong' }],
    });
    return { ok: true, wallMs: Date.now() - t, model: r.model };
  } catch (err) {
    return { ok: false, wallMs: Date.now() - t, error: String(err.message || err).slice(0, 200) };
  }
}

async function pingMsGraph() {
  const t = Date.now();
  try {
    const token = await msGraphAuth();
    return { ok: !!token, wallMs: Date.now() - t };
  } catch (err) {
    return { ok: false, wallMs: Date.now() - t, error: String(err.message || err).slice(0, 200) };
  }
}

async function pingFirefish() {
  const t = Date.now();
  try {
    const token = await firefishAuth();
    return { ok: !!token, wallMs: Date.now() - t };
  } catch (err) {
    return { ok: false, wallMs: Date.now() - t, error: String(err.message || err).slice(0, 200) };
  }
}

async function pingOdoo() {
  const t = Date.now();
  try {
    const uid = await odooGetUid();
    return { ok: !!uid, wallMs: Date.now() - t, uid };
  } catch (err) {
    return { ok: false, wallMs: Date.now() - t, error: String(err.message || err).slice(0, 200) };
  }
}

// Verifies the OpenRouter key AND that the configured Hermes model id is
// actually accepted — a wrong model id is the likeliest misconfiguration here
// and it fails soft, so without this check the only symptom is a quietly
// higher Claude bill.
async function pingHermes() {
  const t = Date.now();
  try {
    if (!routerEnabled()) {
      return { ok: true, skipped: true, wallMs: 0, note: 'OPENROUTER_API_KEY not set — all work runs on Claude' };
    }
    const reply = await hermes('Reply with the single word: pong', { maxTokens: 8 });
    if (!reply) {
      return { ok: false, wallMs: Date.now() - t, error: 'no response — check the key and HERMES_MODEL' };
    }
    return { ok: true, wallMs: Date.now() - t, model: process.env.HERMES_MODEL || 'nousresearch/hermes-3-llama-3.1-70b' };
  } catch (err) {
    return { ok: false, wallMs: Date.now() - t, error: String(err.message || err).slice(0, 200) };
  }
}

// A live quote proves the Finnhub key works. Finnhub answers an unknown or
// unauthorised symbol with an all-zero payload rather than an error status, so
// a zero price is treated as a failure, not as data.
async function pingMarketData() {
  const t = Date.now();
  try {
    if (!mkt.marketEnabled()) {
      return { ok: true, skipped: true, wallMs: 0, note: 'FINNHUB_API_KEY not set — no quotes or portfolio valuation' };
    }
    const q = await mkt.getQuote('AAPL');
    if (!q || !q.price) {
      return { ok: false, wallMs: Date.now() - t, error: 'no price returned — check the key or the rate limit' };
    }
    return { ok: true, wallMs: Date.now() - t, sample: `AAPL ${q.price}` };
  } catch (err) {
    return { ok: false, wallMs: Date.now() - t, error: String(err.message || err).slice(0, 200) };
  }
}

async function pingWhatsApp() {
  const t = Date.now();
  try {
    if (!WA_ACCESS_TOKEN || !WA_PHONE_NUMBER_ID) {
      return { ok: false, wallMs: Date.now() - t, error: 'WA env not configured' };
    }
    // GET /<phone_number_id> returns the business profile. 401 surfaces token
    // expiry — the suspected next silent-failure mode (60-day Meta user tokens).
    const res = await fetch(
      `https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_NUMBER_ID}?fields=display_phone_number`,
      {
        headers: { Authorization: `Bearer ${WA_ACCESS_TOKEN}` },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) {
      const body = await res.text();
      return {
        ok: false,
        wallMs: Date.now() - t,
        status: res.status,
        error: body.slice(0, 200),
      };
    }
    return { ok: true, wallMs: Date.now() - t };
  } catch (err) {
    return { ok: false, wallMs: Date.now() - t, error: String(err.message || err).slice(0, 200) };
  }
}

// ─── Routes ───────────────────────────────────────────────────────────────────

app.get("/", (req, res) => {
  // Kept cheap and unauthenticated so Railway healthchecks + the every-5-min
  // milo-api Sam monitor can poll it without cost. Deep upstream tests live
  // at /healthz/deep behind HEALTH_TOKEN.
  res.json({
    status: "ok",
    bot: "Sam TRC (Telegram + WhatsApp)",
    version: "2.0.0",
    uptime: process.uptime(),
  });
});

app.get("/healthz/deep", async (req, res) => {
  // Optional shared-secret guard. If HEALTH_TOKEN is unset, endpoint is open
  // (acceptable on a private Railway URL but milo-api self-test should always
  // pass the token so we can lock down later without breaking the cron).
  const expected = process.env.HEALTH_TOKEN;
  if (expected) {
    const provided = req.get("x-health-token") || req.query.token;
    if (provided !== expected) {
      return res.status(401).json({ status: "unauthorised" });
    }
  }
  const startedAt = Date.now();
  const [claude, msGraph, firefish, odoo, whatsapp, hermesRouter, marketData] = await Promise.all([
    pingClaude(),
    pingMsGraph(),
    pingFirefish(),
    pingOdoo(),
    pingWhatsApp(),
    pingHermes(),
    pingMarketData(),
  ]);
  const components = { claude, msGraph, firefish, odoo, whatsapp, hermesRouter, marketData };
  const allOk = Object.values(components).every((c) => c.ok);
  logEvent("HEALTHZ_DEEP", {
    status: allOk ? "ok" : "degraded",
    wallMs: Date.now() - startedAt,
    claude: claude.ok ? "ok" : "FAIL",
    msGraph: msGraph.ok ? "ok" : "FAIL",
    firefish: firefish.ok ? "ok" : "FAIL",
    odoo: odoo.ok ? "ok" : "FAIL",
    whatsapp: whatsapp.ok ? "ok" : "FAIL",
    hermes: hermesRouter.skipped ? "off" : (hermesRouter.ok ? "ok" : "FAIL"),
    market: marketData.skipped ? "off" : (marketData.ok ? "ok" : "FAIL"),
  });
  // Storage is critical once configured — a Sam that silently stopped
  // remembering is worse than one that reports itself degraded.
  const dbConfigured = Boolean(process.env.DATABASE_URL);
  const dbOk = !dbConfigured || dbAvailable();
  const overallOk = allOk && dbOk;

  res.status(overallOk ? 200 : 503).json({
    status: overallOk ? "ok" : "degraded",
    bot: "Sam TRC",
    wallMs: Date.now() - startedAt,
    components,
    // Optional subsystems. Absent config is a deliberate state, not a fault,
    // so these do not fail the check unless configured and broken.
    subsystems: {
      storage: { configured: dbConfigured, status: dbStatus() },
      memory: memoryStats(),
      hermesRouter: routerStats(),
      marketData: { configured: mkt.marketEnabled() },
      trading212: { configured: fin.t212Enabled(), access: "read-only" },
      gordon: { configured: gordonEnabled(), access: "outbound alerts only" },
      tools: SAM_TOOLS.length,
    },
  });
});

// What Sam can currently do, and what is switched off for want of a key.
// Handy when Jonathan asks "why isn't Sam doing X".
app.get("/healthz/capabilities", (req, res) => {
  const expected = process.env.HEALTH_TOKEN;
  if (expected) {
    const provided = req.get("x-health-token") || req.query.token;
    if (provided !== expected) return res.status(401).json({ status: "unauthorised" });
  }
  res.json({
    bot: "Sam TRC",
    principal: "Beverly Cutajar Shaw",
    tools: SAM_TOOLS.length,
    toolDomains: Object.fromEntries(
      Object.entries(TOOL_DOMAIN).map(([d, names]) => [d, names.length]),
    ),
    capabilities: {
      durableMemory: dbAvailable(),
      openItemTracking: dbAvailable(),
      relationshipTracking: dbAvailable(),
      portfolioTracking: dbAvailable(),
      tradeJournal: dbAvailable(),
      investmentProjections: true,          // pure maths, no dependencies
      marketData: mkt.marketEnabled(),
      trading212Import: fin.t212Enabled(),
      statementImport: routerEnabled() && dbAvailable(),
      tokenRouting: routerEnabled(),
      gordonAlerts: gordonEnabled(),
      tradeExecution: false,                // deliberate and permanent
    },
    notes: {
      tradeExecution: "Sam has no order-placement path by design. Beverly executes in her own broker.",
      financialAdvice: "Analysis and information only, never regulated advice.",
    },
  });
});

app.post("/webhook", async (req, res) => {
  res.sendStatus(200);

  try {
    const update = req.body;
    if (!update.message?.text) return;

    const chatId = update.message.chat.id;
    const userId = update.message.from.id.toString();
    const userName = update.message.from.first_name || "Unknown";
    const text = update.message.text;

    if (text === "/start") {
      await sendTelegram(chatId, "Morning, Beverly. Sam here. What do you need?");
      return;
    }

    if (ALLOWED_USERS.length > 0 && !ALLOWED_USERS.includes(userId)) {
      console.log(`Blocked message from unauthorized user: ${userId} (${userName})`);
      await sendTelegram(chatId, "This bot is restricted to authorised users.");
      return;
    }

    await handleMessage(chatId, text, userName, 'telegram');
  } catch (err) {
    console.error("Webhook error:", err);
  }
});

app.get("/set-webhook", async (req, res) => {
  const host = process.env.RAILWAY_PUBLIC_DOMAIN || req.hostname;
  const webhookUrl = `https://${host}/webhook`;

  try {
    const result = await fetchJSON(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/setWebhook`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: webhookUrl,
          allowed_updates: ["message"],
        }),
      }
    );
    console.log("Webhook set:", result);
    res.json({ ok: true, webhook: webhookUrl, result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});


// ─── WhatsApp Webhook Verification (GET) ────────────────────────────────────────────────────────────
// One-time setup: register Sam's nudge template with Meta, using Sam's own
// credentials. Jonathan cannot create it by hand any more (no direct access to
// Sam), and this session cannot reach Business Manager — so Sam does it
// himself. Requires the access token to carry whatsapp_business_management;
// if it only has whatsapp_business_messaging, Meta refuses and the response
// says so, in which case the template must be created once in Business
// Manager (WhatsApp Manager -> Message templates) with the same name/body.
//
//   curl -X POST -H "x-health-token: $HEALTH_TOKEN" https://<sam>/admin/register-template
//
// On success Meta returns PENDING; UTILITY templates usually approve within
// minutes. Then set WA_TEMPLATE_NAME=sam_briefing_ready on the service.
app.post('/admin/register-template', async (req, res) => {
  const expected = process.env.HEALTH_TOKEN;
  if (expected) {
    const provided = req.get('x-health-token') || req.query.token;
    if (provided !== expected) return res.status(401).json({ status: 'unauthorised' });
  }
  if (!WA_ACCESS_TOKEN) return res.status(400).json({ error: 'WA_ACCESS_TOKEN not set' });
  if (!WA_WABA_ID) {
    return res.status(400).json({
      error: 'WA_WABA_ID not set',
      hint: 'The WhatsApp Business Account id. Meta Business Settings -> Accounts -> WhatsApp Accounts, or the id in the WhatsApp Manager URL. Set it on the Railway service and retry.',
    });
  }
  const template = {
    name: 'sam_briefing_ready',
    language: 'en',
    category: 'UTILITY',
    components: [{
      type: 'BODY',
      text: 'Good morning Beverly. Your update from Sam is ready — reply to this message and I will send it straight over.',
    }],
  };
  try {
    const meta = await fetchJSON(
      `https://graph.facebook.com/${WA_API_VERSION}/${WA_WABA_ID}/message_templates`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WA_ACCESS_TOKEN}` },
        body: JSON.stringify(template),
      },
    );
    logEvent('TEMPLATE_REGISTERED', { name: template.name, status: meta.status || 'submitted' });
    res.json({
      ok: true,
      submitted: template.name,
      meta,
      next: `Once Meta approves (status APPROVED in WhatsApp Manager), set WA_TEMPLATE_NAME=${template.name} on the Railway service and redeploy.`,
    });
  } catch (err) {
    logEvent('TEMPLATE_REGISTER_FAIL', { error: String(err.message || err).slice(0, 200) });
    res.status(502).json({
      ok: false,
      error: String(err.message || err).slice(0, 400),
      hint: err.body?.error?.code === 200 || /permission/i.test(String(err.message))
        ? 'The access token lacks whatsapp_business_management. Create the template manually in WhatsApp Manager -> Message templates with the exact name and body from this endpoint\'s source, then set WA_TEMPLATE_NAME.'
        : 'Check WA_WABA_ID and the access token, then retry.',
    });
  }
});

app.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === WA_VERIFY_TOKEN) {
    console.log('WhatsApp webhook verified');
    res.status(200).send(challenge);
  } else {
    console.log('WhatsApp webhook verification failed');
    res.sendStatus(403);
  }
});

// ─── WhatsApp Incoming Messages (POST) ────────────────────────────────────────────────────────────────
const processedWaMessages = new Map(); // messageId -> timestamp
// Clean up old message IDs every 5 minutes (keep last 10 min only)
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  let cleaned = 0;
  for (const [id, ts] of processedWaMessages) {
    if (ts < cutoff) { processedWaMessages.delete(id); cleaned++; }
  }
  if (cleaned > 0) console.log(`[DEDUP] Cleaned ${cleaned} expired message IDs, ${processedWaMessages.size} remaining`);
}, 5 * 60 * 1000);

app.post('/whatsapp', async (req, res) => {
  res.sendStatus(200);

  try {
    const body = req.body;
    if (body.object !== 'whatsapp_business_account') return;

    const entry = body.entry?.[0];
    const changes = entry?.changes?.[0];
    const value = changes?.value;

    if (!value?.messages || value.statuses) return;

    const message = value.messages[0];
    const contact = value.contacts?.[0];

    if (processedWaMessages.has(message.id)) return;
    processedWaMessages.set(message.id, Date.now());

    const senderNumber = message.from;
    const senderName = contact?.profile?.name || 'Unknown';
    const messageType = message.type;

    if (ALLOWED_WA_NUMBERS.length > 0 && !ALLOWED_WA_NUMBERS.includes(senderNumber)) {
      console.log(`WhatsApp: blocked message from ${senderNumber} (${senderName})`);
      await sendWhatsApp(senderNumber, 'This bot is restricted to authorised users.');
      return;
    }

    // Her inbound message just reopened Meta's 24-hour window — deliver
    // anything that was rejected while it was closed, before answering her,
    // so the missed briefing reads in order.
    await flushPendingProactive(senderNumber);

      // Mark message as read (blue ticks)
      try {
        await fetch(`https://graph.facebook.com/${WA_API_VERSION}/${WA_PHONE_NUMBER_ID}/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${WA_ACCESS_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: message.id })
        });
      } catch (e) { console.error("Read receipt error:", e.message); }

    if (messageType === 'text') {
      const text = message.text.body;
      console.log(`[WA] ${senderName} (${senderNumber}): ${text.substring(0, 100)}`);
      await handleMessage(`wa_${senderNumber}`, text, senderName, 'whatsapp');
    } else if (message.type === "audio") {
        // Voice message - download, transcribe with Groq Whisper, feed text to Claude
        try {
          const mediaId = message.audio.id;
          const mimeType = message.audio.mime_type || "audio/ogg";
          console.log(`[VOICE] Downloading voice message ${mediaId} (${mimeType}) from ${senderName}`);

          if (!process.env.GROQ_API_KEY) {
            console.error("[VOICE] GROQ_API_KEY not set");
            await sendWhatsApp(senderNumber, "Voice messages are not fully configured yet. Please send your message as text for now.");
            return;
          }

          const mediaInfoRes = await fetch(`https://graph.facebook.com/${WA_API_VERSION}/${mediaId}`, {
            headers: { Authorization: `Bearer ${WA_ACCESS_TOKEN}` },
          });
          const mediaInfo = await mediaInfoRes.json();

          if (!mediaInfo.url) {
            console.error("[VOICE] No download URL returned:", JSON.stringify(mediaInfo));
            await sendWhatsApp(senderNumber, "Sorry, I could not download that voice message. Could you try again or type your message instead?");
            return;
          }

          const audioRes = await fetch(mediaInfo.url, {
            headers: { Authorization: `Bearer ${WA_ACCESS_TOKEN}` },
            signal: AbortSignal.timeout(30000), // 30s timeout
          });

          if (!audioRes.ok) {
            console.error(`[VOICE] Audio download failed: ${audioRes.status}`);
            await sendWhatsApp(senderNumber, "Sorry, I could not process that voice message. Please try again or send a text message.");
            return;
          }

          const audioBuffer = Buffer.from(await audioRes.arrayBuffer());
          console.log(`[VOICE] Downloaded ${(audioBuffer.length / 1024).toFixed(1)}KB audio from ${senderName}`);

          const ext = mimeType.includes("ogg") ? "ogg" : mimeType.includes("mp4") ? "m4a" : "ogg";
          const formData = new FormData();
          formData.append("file", new Blob([audioBuffer], { type: mimeType }), `voice.${ext}`);
          formData.append("model", "whisper-large-v3-turbo");
          formData.append("language", "en");
          formData.append("response_format", "text");

          const transcribeRes = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
            method: "POST",
            headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
            body: formData,
            signal: AbortSignal.timeout(30000), // 30s timeout
          });

          if (!transcribeRes.ok) {
            const errBody = await transcribeRes.text();
            console.error(`[VOICE] Groq transcription failed: ${transcribeRes.status} - ${errBody}`);
            await sendWhatsApp(senderNumber, "Sorry, I could not understand that voice message. Could you try again or type your message?");
            return;
          }

          const transcript = (await transcribeRes.text()).trim();
          console.log(`[VOICE] Transcribed (${transcript.length} chars): "${transcript.substring(0, 100)}..."`);

          if (!transcript || transcript.length < 2) {
            await sendWhatsApp(senderNumber, "I received your voice message but could not make out the words. Could you try again or type your message?");
            return;
          }

          console.log(`[WA] ${senderName} (${senderNumber}) [voice]: ${transcript.substring(0, 100)}`);
          await handleMessage(`wa_${senderNumber}`, `[Voice message] ${transcript}`, senderName, 'whatsapp');

        } catch (err) {
          console.error("[VOICE] Error processing voice message:", err.message);
          await sendWhatsApp(senderNumber, "Sorry, I had trouble processing that voice message. Could you type your message instead?");
        }
      } else if (messageType === 'image' || messageType === 'document') {
      await sendWhatsApp(senderNumber,
        `I received a ${messageType} but can't view attachments yet. Could you describe what's in it?`);
    }
  } catch (err) {
    console.error('WhatsApp webhook error:', err);
  }
});

app.get("/test-scopes", async (_req, res) => {
  const scopes = [
    "candidatesAPI-read",
    "companiesAPI-read", 
    "jobsAPI-read",
    "placementdetailsAPI-read",
    "actionsAPI-read",
    "advertsAPI-read",
    "contactsAPI-read",
    "candidatesAPI-write",
    "contactsAPI-write",
    "companiesAPI-write",
    "jobsAPI-write",
    "placementdetailsAPI-write",
  ];
  const results = {};
  for (const scope of scopes) {
    try {
      const params = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: FIREFISH_CLIENT_ID,
        client_secret: FIREFISH_CLIENT_SECRET,
        scope,
      });
      const r = await fetchJSON("https://api.firefishsoftware.com/authorization/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
        body: params.toString(),
      });
      results[scope] = r.access_token ? "OK" : JSON.stringify(r).substring(0, 80);
    } catch (e) {
      results[scope] = "ERROR: " + e.message.substring(0, 80);
    }
  }
  // Also try with NO scope at all
  try {
    const params2 = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: FIREFISH_CLIENT_ID,
      client_secret: FIREFISH_CLIENT_SECRET,
    });
    const r2 = await fetchJSON("https://api.firefishsoftware.com/authorization/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
      body: params2.toString(),
    });
    results["NO_SCOPE"] = r2.access_token ? "OK" : JSON.stringify(r2).substring(0, 80);
  } catch (e) {
    results["NO_SCOPE"] = "ERROR: " + e.message.substring(0, 80);
  }
  res.json(results);
});

app.get("/debug", async (req, res) => {
  const results = { firefish: null, odoo: null };

  // Test Firefish — raw auth response for debugging
  try {
    const params = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: FIREFISH_CLIENT_ID,
      client_secret: FIREFISH_CLIENT_SECRET,
    
    scope: "candidatesAPI-read companiesAPI-read jobsAPI-read actionsAPI-read advertsAPI-read candidatesAPI-write placementdetailsAPI-read",});
    const rawAuth = await fetchJSON("https://api.firefishsoftware.com/authorization/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json" },
      body: params.toString(),
    });
    const rawKeys = typeof rawAuth === "object" ? Object.keys(rawAuth) : ["(not an object: " + typeof rawAuth + ")"];
    const token = rawAuth.access_token || rawAuth.AccessToken || rawAuth.token || rawAuth.Token || (typeof rawAuth === "string" ? rawAuth : null);
    results.firefish = { status: "ok", response_keys: rawKeys, token_preview: token ? String(token).substring(0, 10) + "..." : "none" };
    if (token) {
      try {
        const jobs = await fetchJSON("https://api.firefishsoftware.com/api/v1.1/jobs/search?status=Open&limit=5", {
          headers: { Authorization: `Bearer ${token}` },
        });
        results.firefish.raw_type = typeof jobs;
        results.firefish.raw_isArray = Array.isArray(jobs);
        results.firefish.raw_keys = typeof jobs === "object" && !Array.isArray(jobs) ? Object.keys(jobs).slice(0, 10) : "N/A";
        results.firefish.raw_preview = JSON.stringify(jobs).substring(0, 200);
        const jobList = Array.isArray(jobs) ? jobs : jobs.Results || jobs.data || [];
        results.firefish.jobs_returned = jobList.length;
        if (jobList.length > 0) results.firefish.first_job = jobList[0].Title || jobList[0].JobTitle || "unknown";
        // Also try v1.1
        try {
          const v11jobs = await fetchJSON("https://api.firefishsoftware.com/api/v1.1/jobs/search", {
            headers: { Authorization: `Bearer ${token}` },
          });
          results.firefish.v11_type = typeof v11jobs;
          results.firefish.v11_keys = typeof v11jobs === "object" && !Array.isArray(v11jobs) ? Object.keys(v11jobs).slice(0, 10) : "array:" + (Array.isArray(v11jobs) ? v11jobs.length : "N/A");
          results.firefish.v11_preview = JSON.stringify(v11jobs).substring(0, 200);
        } catch(v11e) { results.firefish.v11_error = v11e.message.substring(0, 100); }
      } catch (jobErr) {
        results.firefish.jobs_error = jobErr.message;
      }
    }
  } catch (err) {
    results.firefish = { status: "error", message: err.message };
  }

  // Test Odoo
  try {
    const uid = await odooGetUid();
    results.odoo = { status: "auth_ok", uid, db: ODOO_DB, url: ODOO_URL, login: ODOO_LOGIN || "not set" };
    try {
      const opps = await odooRPC("crm.lead", "search_read", [[["type", "=", "opportunity"]]], { fields: ["name"], limit: 3 });
      results.odoo.opportunities_returned = opps.length;
      if (opps.length > 0) results.odoo.first_opp = opps[0].name;
    } catch (rpcErr) {
      results.odoo.rpc_error = rpcErr.message;
    }
  } catch (err) {
    results.odoo = { status: "error", message: err.message, db: ODOO_DB, url: ODOO_URL, login: ODOO_LOGIN || "not set" };
  }

  res.json(results);
});

app.get("/webhook-info", async (req, res) => {
  try {
    const result = await fetchJSON(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getWebhookInfo`
    );
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

// Startup validation
if (!ANTHROPIC_API_KEY) { console.error("FATAL: ANTHROPIC_API_KEY not set. Exiting."); process.exit(1); }
if (!TELEGRAM_TOKEN && !WA_ACCESS_TOKEN) { console.error("FATAL: Neither TELEGRAM_TOKEN nor WA_ACCESS_TOKEN set. Exiting."); process.exit(1); }

// Storage comes up BEFORE we accept traffic.
//
// app.listen() starts serving the moment it is called, so initialising inside
// its callback leaves a window where /healthz/capabilities reports durable
// memory as unavailable when it is merely not ready yet. A platform
// healthcheck landing in that window sees a degraded deploy, and Sam would
// answer his first message with no memory attached.
//
// This is bounded, not a hang risk: initDb() swallows its own errors and the
// pool carries a 10s connect timeout, so an unreachable database delays boot
// briefly and then Sam serves memory-only exactly as before.
const dbUp = await initDb();

app.listen(PORT, () => {
  console.log(`Sam TRC bot running on port ${PORT}`);
  console.log(`Firefish: ${FIREFISH_CLIENT_ID ? "configured" : "NOT SET"}`);
  console.log(`Odoo: ${ODOO_API_KEY ? "configured" : "NOT SET"} (db=${ODOO_DB}, login=${ODOO_LOGIN || "not set"})`);
  console.log(`Claude: ${ANTHROPIC_API_KEY ? "configured" : "NOT SET"}`);
  console.log(`Telegram: ${TELEGRAM_TOKEN ? "configured" : "NOT SET"}`);
  console.log(`WhatsApp: ${WA_ACCESS_TOKEN ? 'configured' : 'NOT SET'} (Phone ID: ${WA_PHONE_NUMBER_ID || 'NOT SET'})`);
  console.log(`Microsoft 365: ${MS_CLIENT_ID ? 'configured' : 'NOT SET'} (Email: ${BEVERLY_EMAIL})`);
  // Structured boot event — operator can grep `[BOOT]` to count restarts per
  // hour/day and spot crash loops in Railway log search. Frequent BOOT lines
  // = trouble even if the every-5-min health monitor never alerted.
  console.log(`Postgres: ${process.env.DATABASE_URL ? 'configured' : 'NOT SET — memory will not survive restarts'}`);
  console.log(`Hermes router: ${routerEnabled() ? 'enabled' : 'NOT SET — everything runs on Claude'}`);
  console.log(`Market data: ${mkt.marketEnabled() ? 'configured' : 'NOT SET'}`);
  console.log(`Trading 212: ${fin.t212Enabled() ? 'configured (read-only)' : 'NOT SET'}`);
  console.log(`Gordon: ${gordonEnabled() ? 'configured' : 'NOT SET — ops alerts stay on ADMIN_TELEGRAM_CHAT_IDS only'}`);

  // Proactive cadence: morning brief, Friday debrief, chases, relationship
  // checks, meeting prep, watchlist alerts. Storage is already up by here, so
  // the first tick can read its dedupe keys.
  startBeverlyProactive();

  logEvent('BOOT', {
    bootedAtIso: new Date().toISOString(),
    port: PORT,
    model: CLAUDE_MODEL,
    adminAlertChats: ADMIN_TELEGRAM_CHAT_IDS.length,
    miloWatchdogTarget: MILO_HEALTH_URL,
    db: dbUp ? 'ready' : 'memory-only',
    hermes: routerEnabled(),
    market: mkt.marketEnabled(),
    tools: SAM_TOOLS.length,
  });
});
