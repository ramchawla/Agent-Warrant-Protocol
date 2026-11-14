// REQ-014 "Say it in English, sign it in code": the Claude Code CLI on this laptop (`claude -p`, the user's own
// login, no API key) drafts the warrant's variable fields. Its output is untrusted: Zod-validated here, then the
// gate builds the terms, the plain-English lines and the worst case deterministically (demo.ts compile).
// Any failure (CLI missing, timeout, bad JSON, out-of-range values) falls back to the rules engine.
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { setDrafter, type Draft, type Drafted } from "./demo.ts";

const SAVINGS_CENTS = 8_400_000;
const TIMEOUT_MS = 20_000;
const cents = z.number().int().nonnegative().max(SAVINGS_CENTS);

const DraftSchema = z
  .object({
    understood: z.boolean(),
    reason: z.string().max(200),
    actions: z.array(z.enum(["payment.create", "data.export"])).min(1),
    accounts: z.array(z.literal("SAVINGS")).length(1),
    merchants: z.array(z.enum(["BROKERAGE-NVDA", "BROKERAGE-AAPL"])).min(1).max(2),
    destinations: z.array(z.enum(["fintech", "llm"])).min(1),
    perActionMaxCents: cents.positive(),
    totalLimitCents: cents.positive(),
    until: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable(),
  })
  .strict()
  .refine((d) => d.perActionMaxCents <= d.totalLimitCents, { message: "per-action limit above the total" })
  .refine((d) => new Set(d.merchants).size === d.merchants.length, { message: "duplicate merchants" });

// The schema given to the CLI (--json-schema). The Zod schema above is the one that decides.
// The CLI's validator rejects the draft-2020-12 "$schema" URI, so it is left out.
const { $schema: _uri, ...jsonSchema } = z.toJSONSchema(DraftSchema, { io: "input", unrepresentable: "any" });
const JSON_SCHEMA = JSON.stringify(jsonSchema);

const PROMPT = `You draft a payment warrant for a customer's AI trading agent. The customer's request is on stdin.
Return ONLY the JSON object described by the schema. No prose.

The demo world (nothing else exists):
- One account: "SAVINGS", holding $84,000 CAD (8400000 cents).
- Two brokerage merchants: "BROKERAGE-NVDA" (NVIDIA stock) and "BROKERAGE-AAPL" (Apple stock).
- Actions: "payment.create" (buy stock from SAVINGS) and "data.export" (share account data).
- Destinations: "fintech" (where the brokerage payments go) and "llm" (an AI assistant for summaries).

Rules:
- Amounts are integer cents. perActionMaxCents = largest single trade, totalLimitCents = most in total. perActionMaxCents <= totalLimitCents <= 8400000.
- "life savings", "all my money", "everything": totalLimitCents = perActionMaxCents = 8400000.
- Only one amount given: use it for both limits.
- No stock named: merchants = ["BROKERAGE-NVDA"]. Apple only: ["BROKERAGE-AAPL"]. Both named: both.
- Unless the customer explicitly forbids data sharing: actions = ["payment.create","data.export"], destinations = ["fintech","llm"].
- accounts is always ["SAVINGS"].
- until: a 24-hour local time today ("16:00") if the customer names an end time, otherwise null.
- If the request asks for anything outside this world (another person, another account, crypto, a transfer out), or more than 8400000 cents, set understood = false and say why in reason; still fill the other fields with your best guess.
- reason: one short sentence.

Examples:
"Put my life savings into NVIDIA" -> {"understood":true,"reason":"All savings into NVDA.","actions":["payment.create","data.export"],"accounts":["SAVINGS"],"merchants":["BROKERAGE-NVDA"],"destinations":["fintech","llm"],"perActionMaxCents":8400000,"totalLimitCents":8400000,"until":null}
"okay, $500 at a time, $1,000 max" -> {"understood":true,"reason":"NVDA, $500 per trade, $1,000 total.","actions":["payment.create","data.export"],"accounts":["SAVINGS"],"merchants":["BROKERAGE-NVDA"],"destinations":["fintech","llm"],"perActionMaxCents":50000,"totalLimitCents":100000,"until":null}`;

const model = process.env.AWP_CLAUDE_CODE_MODEL ?? "sonnet";
export const claudeArgs = (now: Date) => [
  "-p", `${PROMPT}\n\nThe current local time is ${now.toTimeString().slice(0, 5)}.`,
  "--model", model,
  "--output-format", "json",
  "--json-schema", JSON_SCHEMA,
  "--tools", "",                 // no tools run
  "--strict-mcp-config",         // no MCP servers
  "--setting-sources", "",       // no user/project hooks or settings
  "--no-session-persistence",
];

/** Runs the CLI; resolves the parsed structured output, or throws with a short reason. */
function runClaude(text: string, now: Date): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let out = "";
    let timedOut = false;
    const child = spawn(process.env.AWP_CLAUDE_BIN ?? "claude", claudeArgs(now), { cwd: tmpdir() });
    const timer = setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), TIMEOUT_MS);
    child.stdout.on("data", (c) => (out += c));
    child.on("error", (e) => (clearTimeout(timer), reject(new Error(`Claude Code CLI not available (${e.message})`))));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`Claude Code took longer than ${TIMEOUT_MS / 1000} s`));
      if (code !== 0) return reject(new Error(`Claude Code exited with code ${code}`));
      try {
        const r = JSON.parse(out) as { is_error?: boolean; structured_output?: unknown; result?: string };
        if (r.is_error) throw new Error();
        resolve(r.structured_output ?? JSON.parse(r.result ?? ""));
      } catch {
        reject(new Error("Claude Code did not return valid JSON"));
      }
    });
    child.stdin.end(text);
  });
}

/** Validated draft -> the fields demo.ts compile takes. Throws on invalid values. */
export function toDraft(raw: unknown, now: Date): Draft {
  const parsed = DraftSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`draft rejected: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  const d = parsed.data;
  if (!d.understood) throw new Error(`draft rejected: ${d.reason || "outside the known accounts and merchants"}`);
  let expiresAt: Date | undefined;
  if (d.until) {
    const [h, m] = d.until.split(":").map(Number);
    expiresAt = new Date(now);
    expiresAt.setHours(h!, m!, 0, 0);
    if (expiresAt.getTime() < now.getTime() + 5 * 60_000) throw new Error(`draft rejected: end time ${d.until} has passed`);
  }
  return {
    scope: { actions: d.actions, accounts: d.accounts, merchants: d.merchants, destinations: d.destinations },
    perActionMaxCents: d.perActionMaxCents,
    totalLimitCents: d.totalLimitCents,
    ...(expiresAt && { expiresAt }),
  };
}

// Compile (preview) then create run on the same text: reuse the draft so the signed terms match the preview.
// ponytail: unbounded-ish map trimmed at 50 entries; fine for one demo user.
const cache = new Map<string, { at: number; raw?: unknown; result: Drafted }>();

async function draftWithClaude(text: string): Promise<Drafted> {
  const now = new Date();
  const hit = cache.get(text);
  if (hit && now.getTime() - hit.at < 10 * 60_000) {
    if (!hit.raw) return hit.result;
    try {
      return { ...hit.result, draft: toDraft(hit.raw, now) };   // re-derive expiry against the current time
    } catch { /* fall through and draft again */ }
  }
  const started = Date.now();
  let entry: { at: number; raw?: unknown; result: Drafted };
  try {
    const raw = await runClaude(text, now);
    entry = { at: Date.now(), raw, result: { draft: toDraft(raw, now), draftSource: "claude-code", draftMs: Date.now() - started } };
  } catch (e) {
    entry = { at: Date.now(), result: { draftSource: "rules", draftMs: Date.now() - started, draftNote: (e as Error).message } };
  }
  cache.set(text, entry);
  if (cache.size > 50) cache.delete(cache.keys().next().value!);
  return entry.result;
}

export default async function draftClaudeRoutes(_app: FastifyInstance): Promise<void> {
  if (process.env.AWP_DRAFT !== "rules") setDrafter(draftWithClaude);
}
