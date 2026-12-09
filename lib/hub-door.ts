import type { DatabaseSync } from "node:sqlite";
import { approveAndPay, getWaitingCases, rejectRequest } from "./approval.ts";
import { readEntries } from "./logbook.ts";
import { utcNow } from "./pipeline.ts";

// agent-hub's way in. The hub carries the owner's decision here and approval-desk
// treats it exactly like a press on the approval screen: the same writers, the same
// rules, the same logbook lines, the same executor. Only the shop's own requests can
// be decided this way (a visitor's try is never the owner's to decide).

export type HubAnswer = { accepted: boolean; reason: string };

type HubDecision = { requestId: string; choice: "approve" | "reject"; note?: string };

function readHubDecision(sent: unknown): HubDecision | string {
  if (typeof sent !== "object" || sent === null || Array.isArray(sent)) return "The decision must be a JSON object";
  const { requestId, choice, note } = sent as Record<string, unknown>;
  if (typeof requestId !== "string" || requestId.trim() === "") return "The decision must name a requestId";
  if (choice !== "approve" && choice !== "reject") return 'The choice must be "approve" or "reject"';
  if (note !== undefined && typeof note !== "string") return "The note must be text";
  return { requestId, choice, ...(note !== undefined && { note }) };
}

const refused = (reason: string): HubAnswer => ({ accepted: false, reason });

function whyNotWaiting(db: DatabaseSync, requestId: string): string {
  const known = db.prepare("SELECT 1 FROM inbox WHERE id = ?").get(requestId);
  if (!known) return `approval-desk has no request ${requestId}`;
  const decided = readEntries(db, requestId).some((line) => line.kind === "human_decision");
  return decided ? `Request ${requestId} was already decided` : `Request ${requestId} isn't waiting for a person`;
}

/** `sent` is untrusted: whatever the hub passed on the command line, parsed as JSON. */
export function decideForHub(db: DatabaseSync, sent: unknown, now: string = utcNow()): HubAnswer {
  const decision = readHubDecision(sent);
  if (typeof decision === "string") return refused(decision);

  const waiting = getWaitingCases(db, null).find((c) => c.requestId === decision.requestId);
  if (!waiting) return refused(whyNotWaiting(db, decision.requestId));

  if (decision.choice === "reject") {
    const result = rejectRequest(db, waiting.gateEntryId, decision.note ?? "", now, null);
    return { accepted: result.ok, reason: result.message };
  }

  // The hub's button carries no order or amount, so a yes means the one the agent suggested.
  const amountCents = waiting.agent.suggestedAmountCents;
  if (waiting.suggestedOrderId === null || amountCents === null) {
    return refused("The agent suggested no order and amount for this request, so a person has to pick them on the approval screen");
  }
  const amount = (amountCents / 100).toFixed(2);
  const result = approveAndPay(db, waiting.gateEntryId, { orderId: waiting.suggestedOrderId, amount, note: decision.note }, now, null);
  return { accepted: result.ok, reason: result.message };
}
