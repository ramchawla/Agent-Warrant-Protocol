import assert from "node:assert/strict";
import { test } from "node:test";
import { parseProposals } from "../src/gate/routes/agent-claude.ts";

test("parseProposals keeps valid actions, drops malformed ones, caps at 5", () => {
  const t: { role: "agent" | "gate"; text: string }[] = [];
  const ok = { say: "Buying $500 of NVDA", action: { type: "payment.create", destination: "fintech", params: { amountCents: 50000 } } };
  const raw = "```json\n" + JSON.stringify([ok, { say: "x", action: { type: "email.send", destination: "a", params: {} } }, ok, ok, ok, ok, ok]) + "\n```";
  const steps = parseProposals(raw, t)!;
  assert.equal(steps.length, 4);           // first 5 considered, one malformed
  assert.equal(steps[0]!.agentText, "Buying $500 of NVDA");
  assert.ok(t.some((l) => l.text.includes("malformed")));
  assert.equal(parseProposals("I refuse.", []), null);
  assert.deepEqual(parseProposals("[]", []), []);
});
