import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { AskModel } from "../lib/agent.ts";
import { approvedNotPaid, approveAndPay, getWaitingCases, retryPayment } from "../lib/approval.ts";
import { openDatabase } from "../lib/db.ts";
import { executeRefund } from "../lib/executor.ts";
import type { AgentOutput } from "../lib/gate.ts";
import { decideForHub } from "../lib/hub-door.ts";
import { ensureLogbook, logGateDecision, logHumanApproval, logHumanReject, readEntries } from "../lib/logbook.ts";
import { dollars } from "../lib/money.ts";
import { humanQueue, processRequest } from "../lib/pipeline.ts";
import { seed } from "../lib/seed.ts";

// Break round 2, 2026-12-15: the money path after the gate (approval, executor,
// pipeline requeue/resume, hub door, money). Stand-in agents only, no AI calls.
// Each test asserts the SAFE behavior. The holes found were closed the same day; the one
// left open is marked "fails" and waits on the owner.

const NOW = "2026-10-05T12:00:00Z";

function freshDb(): DatabaseSync {
  const db = openDatabase(":memory:");
  seed(db);
  ensureLogbook(db);
  return db;
}

const standIn = (form: unknown): AskModel => async () => form;
const refundForm = (orderId: string, amountCents: number) => ({
  action: "refund", orderId, amountCents, reason: "Arrived damaged", policyLine: "P02",
});
const unsureForm = (orderId: string | null, amountCents: number | null) => ({
  action: "unsure", orderId, amountCents, reason: "Can't tell", policyLine: "P13",
});
const answered = (form: unknown): AgentOutput => ({ status: "answered", form });

const refundsOn = (db: DatabaseSync, orderId: string) =>
  db.prepare("SELECT id, amount_cents FROM refunds WHERE order_id = ?").all(orderId) as { id: string; amount_cents: number }[];
const loggedPaidOn = (db: DatabaseSync, orderId: string) =>
  readEntries(db)
    .filter((l) => l.kind === "refund_done" && (l.details as { orderId: string }).orderId === orderId)
    .reduce((sum, l) => sum + (l.details as { amountCents: number }).amountCents, 0);

async function waitingGate(db: DatabaseSync, requestId: string, form: unknown): Promise<number> {
  const r = await processRequest(db, requestId, standIn(form), NOW);
  if (r.outcome !== "waiting_for_human") throw new Error(`expected waiting, got ${r.outcome}`);
  return r.gateEntryId;
}

// A connection that runs `onBegin(n)` before the n-th "BEGIN IMMEDIATE", to stage what
// another process does between two steps (or a busy database, by throwing).
function staged(db: DatabaseSync, onBegin: (n: number) => void): DatabaseSync {
  let begins = 0;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "exec") {
        return (sql: string) => {
          if (sql === "BEGIN IMMEDIATE") onBegin(++begins);
          return target.exec(sql);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("Pipeline requeue: a race loser that cleared, then hit a busy database", () => {
  // REQ-001 ($24 on O1001) is allowed. Between the gate line and payment another request
  // starts waiting on O1001 (R9), so the executor says needs_human. By the requeue the
  // other request was rejected, so the second gate line is "allow"; paying it hits a busy
  // database. pipeline.ts promises that running the request again pays it.
  async function setUp() {
    const db = freshDb();
    let other = 0;
    const racy = staged(db, (n) => {
      if (n === 2) other = logGateDecision(db, "REQ-018", answered(unsureForm("O1001", 100)), NOW).entryId;
      if (n === 3) logHumanReject(db, other, "Not this order", NOW);
      if (n === 4) throw new Error("database is locked");
    });
    await expect(processRequest(racy, "REQ-001", standIn(refundForm("O1001", 2400)), NOW)).rejects.toThrow("locked");
    return db;
  }

  it("R7: running the request again pays the allowed refund", async () => {
    const db = await setUp();
    const again = await processRequest(db, "REQ-001", standIn(refundForm("O1001", 2400)), NOW);
    expect(again.outcome).toBe("paid");
    expect(refundsOn(db, "O1001")).toHaveLength(1);
  });

  it("R7: the stranded allow line is at least visible to a person", async () => {
    const db = await setUp();
    await processRequest(db, "REQ-001", standIn(refundForm("O1001", 2400)), NOW);
    const seen = humanQueue(db).some((w) => w.requestId === "REQ-001") || approvedNotPaid(db).some((a) => a.requestId === "REQ-001");
    expect(seen || refundsOn(db, "O1001").length === 1).toBe(true);
  });

  it("R9: a second race loss pays nothing and waits for a person", async () => {
    const db = freshDb();
    let other = 0;
    const racy = staged(db, (n) => {
      if (n === 2) other = logGateDecision(db, "REQ-018", answered(unsureForm("O1001", 100)), NOW).entryId;
      if (n === 3) logHumanReject(db, other, "Not this order", NOW);
      if (n === 4) logGateDecision(db, "REQ-019", answered(unsureForm("O1001", 100)), NOW);
    });
    const r = await processRequest(racy, "REQ-001", standIn(refundForm("O1001", 2400)), NOW);
    expect(r.outcome).toBe("waiting_for_human");
    expect(refundsOn(db, "O1001")).toHaveLength(0);
  });

  it("R9: a request that loses the race twice still reaches a person", async () => {
    const db = freshDb();
    let other = 0;
    const racy = staged(db, (n) => {
      if (n === 2) other = logGateDecision(db, "REQ-018", answered(unsureForm("O1001", 100)), NOW).entryId;
      if (n === 3) logHumanReject(db, other, "Not this order", NOW);
      if (n === 4) logGateDecision(db, "REQ-019", answered(unsureForm("O1001", 100)), NOW);
    });
    await processRequest(racy, "REQ-001", standIn(refundForm("O1001", 2400)), NOW);
    expect(humanQueue(db).some((w) => w.requestId === "REQ-001")).toBe(true);
  });
});

describe("Shop data reloaded under a live logbook", () => {
  // `npm run seed` wipes refunds but keeps the logbook. O1002 ($150) was fully refunded
  // by a person; after the reload a new request on O1002 must still see that refund.
  // Open, the owner's call: should a reseed start a new logbook, or should R1 count the logbook too? See IMPROVEMENTS.md.
  it.fails("R1: a fully refunded order can't be paid again after a reseed (open: R1, R9 and R13 read only the refunds table)", async () => {
    const db = freshDb();
    const gate = await waitingGate(db, "REQ-002", refundForm("O1002", 15000));
    expect(approveAndPay(db, gate, { orderId: "O1002", amount: "150.00" }, NOW)).toMatchObject({ outcome: "paid" });

    seed(db);
    db.prepare("INSERT INTO inbox (id, customer_id, received_on, subject, body) VALUES ('REQ-900', 'C002', '2026-10-05', 'Lamp', 'The lamp flickers, refund please.')").run();
    await processRequest(db, "REQ-900", standIn(refundForm("O1002", 9000)), NOW);

    expect(loggedPaidOn(db, "O1002")).toBeLessThanOrEqual(15000);
  });
});

describe("Rows that change between queueing and payment", () => {
  it("R8: an order moved to another customer after the approval is refused at payment, retry too", async () => {
    const db = freshDb();
    const gate = await waitingGate(db, "REQ-002", refundForm("O1002", 15000));
    const { entryId } = logHumanApproval(db, gate, { decision: "approve", orderId: "O1002", amountCents: 15000 }, NOW);
    db.prepare("UPDATE orders SET customer_id = 'C001' WHERE id = 'O1002'").run();
    expect(executeRefund(db, entryId, NOW)).toEqual({ result: "refused", because: "R8" });
    expect(retryPayment(db, entryId, NOW)).toMatchObject({ outcome: "approved_not_paid" });
    expect(refundsOn(db, "O1002")).toHaveLength(0);
  });

  it("R1: an order whose amount paid was lowered after the approval is refused at payment", async () => {
    const db = freshDb();
    const gate = await waitingGate(db, "REQ-002", refundForm("O1002", 15000));
    const { entryId } = logHumanApproval(db, gate, { decision: "approve", orderId: "O1002", amountCents: 15000 }, NOW);
    db.prepare("UPDATE orders SET amount_paid_cents = 14999 WHERE id = 'O1002'").run();
    expect(executeRefund(db, entryId, NOW)).toEqual({ result: "refused", because: "R1" });
  });

  it("R8: a request whose Inbox row vanished can't be approved, and the screen and door don't crash", async () => {
    const db = freshDb();
    const gate = await waitingGate(db, "REQ-002", refundForm("O1002", 15000));
    db.prepare("DELETE FROM inbox WHERE id = 'REQ-002'").run();
    expect(() => getWaitingCases(db)).not.toThrow();
    expect(approveAndPay(db, gate, { orderId: "O1002", amount: "150" }, NOW)).toMatchObject({ ok: false });
    expect(decideForHub(db, { requestId: "REQ-002", choice: "approve" }, NOW).accepted).toBe(false);
    expect(refundsOn(db, "O1002")).toHaveLength(0);
  });
});

describe("Odd inputs on the money path", () => {
  it("Executor: -0, NaN, 1.5, Infinity and a numeric string as a line number pay nothing", async () => {
    const db = freshDb();
    const gate = await waitingGate(db, "REQ-002", refundForm("O1002", 15000));
    logHumanApproval(db, gate, { decision: "approve", orderId: "O1002", amountCents: 15000 }, NOW);
    for (const id of [-0, Number.NaN, 1.5, Infinity, "2" as unknown as number]) {
      expect(executeRefund(db, id, NOW)).toEqual({ result: "refused", because: "not_approved" });
    }
    expect(refundsOn(db, "O1002")).toHaveLength(0);
  });

  it("R6: a person can't approve the race loser's old 'allow' line, only the one waiting", async () => {
    const db = freshDb();
    let other = 0;
    const racy = staged(db, (n) => {
      if (n === 2) other = logGateDecision(db, "REQ-018", answered(unsureForm("O1001", 100)), NOW).entryId;
    });
    const r = await processRequest(racy, "REQ-001", standIn(refundForm("O1001", 2400)), NOW);
    expect(r.outcome).toBe("waiting_for_human");
    const allowLine = readEntries(db, "REQ-001").find((l) => l.kind === "gate_decision")!.id;
    expect(approveAndPay(db, allowLine, { orderId: "O1001", amount: "24" }, NOW)).toMatchObject({ ok: false });
    expect(other).toBeGreaterThan(0);
    expect(refundsOn(db, "O1001")).toHaveLength(0);
  });

  it("R1: hub JSON with amount strings, NaN-ish values and prototype keys still pays only the suggestion, once", async () => {
    const db = freshDb();
    await waitingGate(db, "REQ-002", refundForm("O1002", 12000));
    const sent = JSON.parse('{"requestId":"REQ-002","choice":"approve","amountCents":"1e9","amount":"NaN","__proto__":{"amountCents":99999},"constructor":{"prototype":{"x":1}}}');
    expect(decideForHub(db, sent, NOW).accepted).toBe(true);
    expect(decideForHub(db, sent, NOW).accepted).toBe(false);
    expect(refundsOn(db, "O1002").map((r) => r.amount_cents)).toEqual([12000]);
  });

  it("hub: a 1,001-character note is refused and nothing is written", async () => {
    const db = freshDb();
    await waitingGate(db, "REQ-002", refundForm("O1002", 15000));
    const before = readEntries(db).length;
    expect(decideForHub(db, { requestId: "REQ-002", choice: "approve", note: "x".repeat(1001) }, NOW).accepted).toBe(false);
    expect(readEntries(db).length).toBe(before);
  });

  it("money: -0 shows as $0.00, not -$0.00", () => {
    expect(dollars(-0)).toBe("$0.00");
  });
});
