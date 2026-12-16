import type { DatabaseSync } from "node:sqlite";
import type { Refusal } from "./executor.ts"; // type only, so there is no loop at run time
import { type AgentOutput, checkProposal, type GateDecision, isCents, refundedCents } from "./gate.ts";
import { dollars } from "./money.ts";
import { type CallTrace, isCallTrace } from "./trace.ts";

// The logbook: an add-only record of every step. Lines are only ever added,
// never changed or deleted. Only the writers below, and the executor's own
// "refund done" line, add lines; there's deliberately no "add any line"
// function. A person's approval is held to R1 and R8, and a person's reject needs
// a note, here in the writers, so the approval screen can't skip them.

// Kinds are listed here, not in the database, so a later step can add one
// without rebuilding a table that must never be dropped.
export type LogKind = "gate_decision" | "human_decision" | "refund_done" | "refund_refused";

export type LogEntry = {
  id: number;
  loggedAt: string;
  kind: string; // plain text: lines written by later steps may have other kinds
  requestId: string;
  refersTo: number | null;
  details: unknown;
};

/** trace: what the Claude call cost and how long it took. Missing when no AI was asked (a stand-in). */
export type GateDecisionDetails = { output: AgentOutput; decision: GateDecision; trace?: CallTrace };
/** note: why the person changed the agent's amount. Required when they did. */
export type HumanApproval = { decision: "approve"; orderId: string; amountCents: number; note?: string };
export type HumanRejection = { decision: "reject"; note: string };
export type RefundDoneDetails = {
  refundId: string;
  orderId: string;
  amountCents: number;
  refundedOn: string;
  reason: string;
};

const APPROVAL_FIELDS = ["amountCents", "decision", "orderId"]; // sorted
const APPROVAL_FIELDS_WITH_NOTE = ["amountCents", "decision", "note", "orderId"]; // sorted

// The three triggers make the table add-only: changing, deleting, or
// overwriting a line (REPLACE INTO, INSERT OR REPLACE, upsert) all fail.
// There are no UNIQUE indexes on purpose: INSERT OR REPLACE against one would
// quietly delete the old line without firing the delete trigger. "Only once"
// rules are checked in code instead, while the database is locked.
// No links to the shop tables either, because reloading the shop data drops them.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS logbook (
    id         INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
    logged_at  TEXT    NOT NULL,
    kind       TEXT    NOT NULL,
    request_id TEXT    NOT NULL,
    refers_to  INTEGER REFERENCES logbook(id),
    details    TEXT    NOT NULL CHECK (json_valid(details))
  );
  CREATE TRIGGER IF NOT EXISTS logbook_no_update BEFORE UPDATE ON logbook
    BEGIN SELECT RAISE(ABORT, 'The logbook is add-only'); END;
  CREATE TRIGGER IF NOT EXISTS logbook_no_delete BEFORE DELETE ON logbook
    BEGIN SELECT RAISE(ABORT, 'The logbook is add-only'); END;
  CREATE TRIGGER IF NOT EXISTS logbook_no_overwrite BEFORE INSERT ON logbook
    WHEN EXISTS (SELECT 1 FROM logbook WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'The logbook is add-only'); END;
`;

type Row = {
  id: number;
  logged_at: string;
  kind: string;
  request_id: string;
  refers_to: number | null;
  details: string;
};

// Creates the logbook if it isn't there yet. Safe to run any number of times;
// it never drops or changes an existing table. Every exported function that
// reads or writes the logbook runs it first, so no caller can forget it.
export function ensureLogbook(db: DatabaseSync): void {
  db.exec(SCHEMA);
}

// Only a UTC time like 2026-10-05T14:03:11Z is accepted, and it must be a real
// date: JavaScript would quietly turn 2026-02-30 into March 2. A bad date would
// be stored and then counted on the wrong day, or not at all, by R4. Returns the
// date part.
export function checkNow(now: string): string {
  const shapeOk = typeof now === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(now);
  const time = shapeOk ? new Date(now) : null;
  const realDate = time !== null && !Number.isNaN(time.getTime()) && time.toISOString() === now.slice(0, 19) + ".000Z";
  if (!realDate) throw new Error('"now" must be a UTC time like 2026-10-05T14:03:11Z');
  return now.slice(0, 10);
}

// Runs the gate on the agent's answer and writes the decision down. The gate
// checks the exact copy that gets stored, so the log always shows what the gate
// saw, even if the answer would read differently a second time.
// R7: if the line can't be written, this throws and no decision is handed out.
export function logGateDecision(
  db: DatabaseSync,
  requestId: string,
  output: AgentOutput,
  now: string,
  trace?: CallTrace,
): { entryId: number; decision: GateDecision } {
  checkNow(now);
  ensureLogbook(db);

  let outputJson: unknown;
  try {
    outputJson = JSON.stringify(output);
  } catch {
    outputJson = undefined;
  }
  if (typeof outputJson !== "string") throw new Error("The agent's answer can't be written down");

  const copy = JSON.parse(outputJson) as AgentOutput;
  const decision = checkProposal(db, requestId, copy); // an unknown request throws, and nothing is logged

  const details: GateDecisionDetails = { output: copy, decision };
  // A malformed trace is dropped, not thrown: the refund decision must be logged
  // either way (R7), and a missing trace only means the cost isn't counted.
  if (isCallTrace(trace)) details.trace = { ...trace };
  const entryId = addLine(db, now, "gate_decision", requestId, null, details);
  return { entryId, decision };
}

// One shared check on a person's approval, used here and again by the executor.
// Returns the problem in plain words, or null when everything is fine.
export function humanApprovalProblem(db: DatabaseSync, gateEntry: LogEntry, approval: unknown): string | null {
  ensureLogbook(db);
  if (gateEntry.kind !== "gate_decision") return `Line ${gateEntry.id} is not a gate decision`;

  const stored = gateEntry.details as Partial<GateDecisionDetails> | null;
  if (stored?.decision?.result !== "send_to_human") return "The gate didn't send this request to a person";

  if (typeof approval !== "object" || approval === null || Array.isArray(approval)) return "Not a valid approval";
  const keys = Object.keys(approval).sort().join();
  if (keys !== APPROVAL_FIELDS.join() && keys !== APPROVAL_FIELDS_WITH_NOTE.join()) return "Not a valid approval";
  const { decision, orderId, amountCents, note } = approval as Record<string, unknown>;
  if (decision !== "approve") return "Not a valid approval";
  if (note !== undefined && typeof note !== "string") return "Not a valid approval";
  if (typeof note === "string" && note.trim().length > 1000) return "The note is too long (1,000 characters at most)";

  const hasOrder = typeof orderId === "string" && orderId.trim() !== "";
  if (!hasOrder || !db.prepare("SELECT 1 FROM orders WHERE id = ?").get(orderId)) {
    return "The approval must name an order that exists";
  }

  // Text like "$150.00" would be stored as-is and then left out of R1's sums.
  if (!Number.isSafeInteger(amountCents) || (amountCents as number) <= 0) {
    return "The amount must be a whole number of cents above zero";
  }

  // A person picks the order only when the form named none (the AI was down or
  // unsure). When the agent's refund form named an order, that's the one the
  // gate checked, so it's the only one the person can approve.
  const output = stored.output;
  if (output?.status === "answered") {
    const form = output.form as { action?: unknown; orderId?: unknown } | null;
    if (form?.action === "refund" && orderId !== form.orderId) {
      return "The person can only approve the order the gate checked";
    }
  }

  return null;
}

// R1 and R8 for a person's approval, in plain words: the order must be the
// asking customer's own, and the amount can't be more than is left on it.
// Returns the problem, or null when the approval is within both rules.
export function humanLimitProblem(
  db: DatabaseSync,
  requestId: string,
  approval: { orderId: string; amountCents: number },
): string | null {
  const order = db.prepare("SELECT customer_id, amount_paid_cents FROM orders WHERE id = ?").get(approval.orderId) as
    | { customer_id: string; amount_paid_cents: number }
    | undefined;
  const asker = db.prepare("SELECT customer_id FROM inbox WHERE id = ?").get(requestId) as
    | { customer_id: string }
    | undefined;
  if (!order || !asker) return "The approval must name an order that exists, for a request in the Inbox";

  if (order.customer_id !== asker.customer_id) return "Rule 8: a refund can only go on the asking customer's own order. That order doesn't belong to the customer who asked.";

  // An amount paid that can't be read (text in the column, say) leaves nothing a person can safely refund.
  const left = isCents(order.amount_paid_cents) ? order.amount_paid_cents - refundedCents(db, approval.orderId) : 0;
  if (approval.amountCents > left) {
    return `Rule 1: never refund more than what is left on the order. That is more than what is left on this order. The most you can refund is ${dollars(Math.max(0, left))}.`;
  }
  return null;
}

// What a person sees when they act on a request someone (or their own other tab) already decided.
export const ALREADY_DECIDED = "This request was already decided, so nothing was changed. Reload the page to see what is still waiting.";

// Writes down a person's approval of a request the gate sent to a person.
// Every failure throws, and nothing is written. R7: if the line can't be
// written, the approval doesn't count.
export function logHumanApproval(
  db: DatabaseSync,
  gateEntryId: number,
  approval: HumanApproval,
  now: string,
): { entryId: number } {
  checkNow(now);
  ensureLogbook(db);

  // All checks run on a plain copy, which is exactly what gets stored.
  let approvalJson: unknown;
  try {
    approvalJson = JSON.stringify(approval);
  } catch {
    approvalJson = undefined;
  }
  if (typeof approvalJson !== "string") throw new Error("Not a valid approval");
  const copy: unknown = JSON.parse(approvalJson);

  // Locked while checking and writing, so two callers can't both pass "only once".
  db.exec("BEGIN IMMEDIATE");
  try {
    const gateEntry = readEntry(db, gateEntryId);
    if (!gateEntry) throw new Error(`No logbook line ${gateEntryId}`);

    const problem = humanApprovalProblem(db, gateEntry, copy);
    if (problem) throw new Error(problem);

    // Checked before the limits: once a request is paid, R1 would refuse a second try with
    // "the most you can refund is $0.00", which hides the real reason from a stale tab.
    const earlier = db
      .prepare("SELECT 1 FROM logbook WHERE kind = 'human_decision' AND refers_to = ?")
      .get(gateEntryId);
    if (earlier) throw new Error(ALREADY_DECIDED);

    // The person is held to the same hard rules as the agent: R1 and R8.
    const limit = humanLimitProblem(db, gateEntry.requestId, copy as HumanApproval);
    if (limit) throw new Error(limit);

    const changed = changedAmountProblem(gateEntry, copy as HumanApproval);
    if (changed) throw new Error(changed);

    const entryId = addLine(db, now, "human_decision", gateEntry.requestId, gateEntryId, copy);
    db.exec("COMMIT");
    return { entryId };
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

// A person who pays a different amount than the agent suggested says why, so the logbook
// shows the reason next to the change. No suggestion (the AI was down or unsure): no note needed.
export function changedAmountProblem(gateEntry: LogEntry, approval: HumanApproval): string | null {
  const output = (gateEntry.details as Partial<GateDecisionDetails> | null)?.output;
  if (output?.status !== "answered") return null;
  const form = output.form as { action?: unknown; amountCents?: unknown } | null;
  if (form?.action !== "refund" || !Number.isSafeInteger(form.amountCents)) return null;
  if (approval.amountCents === form.amountCents) return null;
  return typeof approval.note === "string" && approval.note.trim() !== "" ? null : "You changed the amount, so say why";
}

// Writes down a person's reject. A note is required: why the person said no.
// Every failure throws, and nothing is written. Like an approval, a request
// gets one person's decision only.
export function logHumanReject(db: DatabaseSync, gateEntryId: number, note: string, now: string): { entryId: number } {
  checkNow(now);
  ensureLogbook(db);

  const trimmed = typeof note === "string" ? note.trim() : "";
  if (trimmed === "") throw new Error("A note is required to reject a refund");
  if (trimmed.length > 1000) throw new Error("The note is too long (1,000 characters at most)");

  db.exec("BEGIN IMMEDIATE");
  try {
    const gateEntry = readEntry(db, gateEntryId);
    if (!gateEntry) throw new Error(`No logbook line ${gateEntryId}`);
    if (gateEntry.kind !== "gate_decision") throw new Error(`Line ${gateEntryId} is not a gate decision`);
    const stored = gateEntry.details as Partial<GateDecisionDetails> | null;
    if (stored?.decision?.result !== "send_to_human") throw new Error("The gate didn't send this request to a person");

    const earlier = db
      .prepare("SELECT 1 FROM logbook WHERE kind = 'human_decision' AND refers_to = ?")
      .get(gateEntryId);
    if (earlier) throw new Error(ALREADY_DECIDED);

    const details: HumanRejection = { decision: "reject", note: trimmed };
    const entryId = addLine(db, now, "human_decision", gateEntry.requestId, gateEntryId, details);
    db.exec("COMMIT");
    return { entryId };
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

// Writes down that the executor refused to pay something the gate allowed, and
// why, so a refusal leaves a trace. It points at the gate line it is about.
export function logRefusal(db: DatabaseSync, gateEntryId: number, because: Refusal, now: string): { entryId: number } {
  checkNow(now);
  ensureLogbook(db);
  if (typeof because !== "string" || because.trim() === "") throw new Error("A refusal needs a reason");

  const gateEntry = readEntry(db, gateEntryId);
  if (!gateEntry || gateEntry.kind !== "gate_decision") throw new Error(`Line ${gateEntryId} is not a gate decision`);

  const entryId = addLine(db, now, "refund_refused", gateEntry.requestId, gateEntryId, { because });
  return { entryId };
}

export function readEntry(db: DatabaseSync, id: number): LogEntry | undefined {
  ensureLogbook(db);
  const row = db.prepare("SELECT * FROM logbook WHERE id = ?").get(id) as Row | undefined;
  return row && toEntry(row);
}

// Every line, or one request's lines, oldest first.
export function readEntries(db: DatabaseSync, requestId?: string): LogEntry[] {
  ensureLogbook(db);
  const rows = (
    requestId === undefined
      ? db.prepare("SELECT * FROM logbook ORDER BY id").all()
      : db.prepare("SELECT * FROM logbook WHERE request_id = ? ORDER BY id").all(requestId)
  ) as Row[];
  return rows.map(toEntry);
}

// Adds one line and returns its number. Not exported, so only the writers above
// use it. The executor writes its own "refund done" line, inside its save.
function addLine(
  db: DatabaseSync,
  now: string,
  kind: LogKind,
  requestId: string,
  refersTo: number | null,
  details: unknown,
): number {
  const result = db
    .prepare("INSERT INTO logbook (logged_at, kind, request_id, refers_to, details) VALUES (?, ?, ?, ?, ?)")
    .run(now, kind, requestId, refersTo, JSON.stringify(details));
  return Number(result.lastInsertRowid);
}

function toEntry(row: Row): LogEntry {
  return {
    id: row.id,
    loggedAt: row.logged_at,
    kind: row.kind,
    requestId: row.request_id,
    refersTo: row.refers_to,
    details: JSON.parse(row.details),
  };
}
