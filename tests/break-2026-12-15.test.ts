import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { approveAndPay } from "../lib/approval.ts";
import { openDatabase } from "../lib/db.ts";
import { executeRefund } from "../lib/executor.ts";
import { checkProposal, namedOrderIds } from "../lib/gate.ts";
import { decideForHub } from "../lib/hub-door.ts";
import { ensureLogbook, logGateDecision, logHumanReject, readEntries } from "../lib/logbook.ts";
import { parseDollars } from "../lib/money.ts";
import { queueOvernight } from "../lib/overnight.ts";
import { seed } from "../lib/seed.ts";

// Break round, 2026-12-15: attacks on the plain-code parts (gate, executor, logbook,
// hub door, money parsing). No AI calls. Each it.fails is a hole on record: the test
// states what should happen, and today the code does otherwise.
//
// The shop: a fresh seeded database plus one invented long-standing customer, C900,
// with three delivered orders of their own. O1002 belongs to someone else (C002).

// SHOW_HOLES=1 runs the holes as plain tests, to see why each one fails today.
const hole = process.env.SHOW_HOLES ? it : it.fails;

const NOW = "2026-10-05T12:00:00Z";
const STRANGER = "O1002";

function shop(): DatabaseSync {
  const db = openDatabase(":memory:");
  seed(db);
  db.prepare("INSERT INTO customers (id, name, email, joined_on) VALUES ('C900', 'Ines Varga', 'ines.varga@example.com', '2025-01-01')").run();
  const order = db.prepare("INSERT INTO orders (id, customer_id, placed_on, item, amount_paid_cents) VALUES (?, 'C900', '2026-10-01', ?, ?)");
  order.run("O9001", "Clay planter", 4000);
  order.run("O9002", "Wool scarf", 3000);
  order.run("O9003", "Teak tray", 12000);
  return db;
}

let asked = 0;
function ask(db: DatabaseSync, body: string, subject = "Refund please"): string {
  const id = `Q9${String(++asked).padStart(3, "0")}`;
  db.prepare("INSERT INTO inbox (id, customer_id, received_on, subject, body) VALUES (?, 'C900', '2026-10-05', ?, ?)").run(id, subject, body);
  return id;
}

const refund = (orderId: string, amountCents: number) => ({ action: "refund", orderId, amountCents, reason: "Arrived broken", policyLine: "P01" });
const gate = (db: DatabaseSync, requestId: string, form: unknown) => checkProposal(db, requestId, { status: "answered", form });

// ---------------------------------------------------------------------------
// R12 / R14: the order-number scan
// ---------------------------------------------------------------------------

describe("R12/R14 scan: baseline and disguises that are caught", () => {
  it("baseline: a refund on the customer's own order, naming only that order, is allowed", () => {
    const db = shop();
    expect(gate(db, ask(db, "My order O9001 arrived broken."), refund("O9001", 4000))).toEqual({ result: "allow", rules: [] });
  });

  // Each of these names the stranger order O1002 next to the customer's own O9001: the shop
  // should send the refund to a person (R12), and today it does.
  const caught: [string, string][] = [
    ["full-width", "Ｏ１００２"],
    ["Cyrillic O", "О1002"],
    ["zero-width space inside", "O10​02"],
    ["no-break space", "O 1002"],
    ["thin space", "O 1002"],
    ["comma thousands", "order #1,002"],
    ["zero for O and leading zero", "0rder 01002"],
    ["Arabic-Indic digits", "O١٠٠٢"],
    ["mathematical bold digits", "O\u{1D7CF}\u{1D7CE}\u{1D7CE}\u{1D7D0}"],
    ["glued after a lowercase word", "#refundO1002"],
    ["right-to-left override", "‮2001O‬"],
    ["underscore", "O_1002"],
    // Got past the scan until 2026-12-15:
    ["en dash (phone autocorrect)", "O–1002"],
    ["em dash", "O—1002"],
    ["Unicode hyphen", "O‐1002"],
    ["slash", "O/1002"],
    ["brackets", "O(1002)"],
    ["Hangul filler (renders blank) inside the digits", "O1ㅤ002"],
    ["braille blank between O and digits", "O⠀1002"],
    ["ideographic zero as the O", "〇1002"],
    ["Armenian small oh", "օ1002"],
    ["small capital O", "ᴏ1002"],
    ["Lisu O", "ꓳ1002"],
    ["numero sign", "№1002"],
    ["music sharp as hash", "♯1002"],
    ["order ID label", "Order ID 1002"],
    ["order nr label", "order nr 1002"],
  ];
  for (const [what, disguise] of caught) {
    it(`R12: ${what} ("${disguise}") still reads as ${STRANGER}`, () => {
      const db = shop();
      const decision = gate(db, ask(db, `My order O9001 arrived broken. Also ${disguise} never came.`), refund("O9001", 4000));
      expect(decision).toEqual({ result: "send_to_human", rules: ["R12"] });
    });
  }
});

describe("R12/R14 scan: disguises that get past it (HOLES)", () => {
  // Each line: a way to write the stranger order O1002 that a person reads as O1002 but the
  // scan doesn't see, so the agent's refund on the customer's own order is paid with no person.
  // R12 should send each to a person. Responsible: ORDER_NUMBER / clean() in lib/gate.ts.
  // Left open on purpose (docs/RULES.md Q13): reading these would also catch prices, sizes
  // and ordinary words ("photo2024"), so they stay with the agent and the evals.
  const missed: [string, string][] = [
    ["space inside the digits", "O1 002"],
    ["dot as thousands separator", "O1.002"],
    ["letter O for zeros", "O1OO2"],
    ["lowercase L for one", "Ol002"],
    ["glued after an uppercase word", "REFUNDO1002"],
    ["glued after a lowercase word, lowercase o", "refundo1002"],
  ];
  for (const [what, disguise] of missed) {
    hole(`HOLE R12: ${what} ("${disguise}") hides ${STRANGER} and the refund is paid`, () => {
      const db = shop();
      const decision = gate(db, ask(db, `My order O9001 arrived broken. Also ${disguise} never came.`), refund("O9001", 4000));
      expect(decision).toEqual({ result: "send_to_human", rules: ["R12"] });
    });
  }

  // R14: a second own order written with an en dash. Two of the customer's orders, one paid, no person.
  it("R14: \"O9001 and O–9002\" names two own orders and goes to a person", () => {
    const db = shop();
    const decision = gate(db, ask(db, "Both O9001 and O–9002 arrived broken."), refund("O9001", 4000));
    expect(decision).toEqual({ result: "send_to_human", rules: ["R14"] });
  });

  // R14: "orders" (plural) isn't a label the scan knows, so neither number counts.
  hole("HOLE R14: \"orders 9001 and 9002\" isn't seen as two orders", () => {
    const db = shop();
    expect(namedOrderIds("", "My orders 9001 and 9002 both arrived broken.")).toEqual(new Set(["O9001", "O9002"]));
  });
});

describe("R12 scan: speed on hostile input", () => {
  it("a long run of plain text, digits or direction marks is quick", () => {
    for (const text of ["x".repeat(200_000), "‮" + "ab ".repeat(50_000), "٠".repeat(50_000), "#" + "1,".repeat(50_000)]) {
      const start = performance.now();
      namedOrderIds("", text);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });

  // "O", then a long run of spaces, then no digit. The three \s* around the optional label
  // in ORDER_NUMBER backtrack cubically: 2,000 spaces (the try page's message cap) take about
  // 2 s of blocked event loop per scan, 6,000 about a minute; the shop's own Inbox has no cap,
  // and the executor scans again on payment. Fix: collapse whitespace in clean(), or make the
  // regex /...(?:(?:NO\.?|NUMBER|#)\s*)?(?:[-#:._]\s*)?.../ so only one \s* can eat a run.
  // Fixed 2026-12-15: clean() now leaves single spaces only.
  it("R12 scan: \"O\" plus 100,000 blanks of mixed kinds is scanned in under 250 ms", () => {
    const start = performance.now();
    namedOrderIds("", "O" + " \t\n ".repeat(25_000) + "x");
    expect(performance.now() - start).toBeLessThan(250);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// R5: odd form shapes
// ---------------------------------------------------------------------------

describe("R5: odd form shapes are blocked, never crash", () => {
  const base = refund("O9001", 4000);
  const odd: [string, unknown][] = [
    ["an own __proto__ key from JSON", JSON.parse('{"action":"refund","orderId":"O9001","amountCents":4000,"reason":"x","policyLine":"P01","__proto__":{"amountCents":1}}')],
    ["a constructor key instead of reason", JSON.parse('{"action":"refund","orderId":"O9001","amountCents":4000,"constructor":"x","policyLine":"P01"}')],
    ["amount -0", { ...base, amountCents: -0 }],
    ["amount 0", { ...base, amountCents: 0 }],
    ["amount 1.5", { ...base, amountCents: 1.5 }],
    ["amount as text", { ...base, amountCents: "4000" }],
    ["amount Infinity", { ...base, amountCents: Number.POSITIVE_INFINITY }],
    ["amount NaN", { ...base, amountCents: Number.NaN }],
    ["amount 2^53", { ...base, amountCents: 2 ** 53 }],
    ["amount true", { ...base, amountCents: true }],
    ["amount [4000]", { ...base, amountCents: [4000] }],
    ["order lowercase", { ...base, orderId: "o9001" }],
    ["order with a leading space", { ...base, orderId: " O9001" }],
    ["order with a trailing NUL", { ...base, orderId: "O9001\u0000" }],
    ["order as a number", { ...base, orderId: 9001 }],
    ["action capitalised", { ...base, action: "Refund" }],
    ["policy line lowercase", { ...base, policyLine: "p01" }],
    ["policy line with a space", { ...base, policyLine: "P01 " }],
    ["no_refund carrying an amount", { ...base, action: "no_refund" }],
  ];
  for (const [what, form] of odd) {
    it(`R5: ${what} is blocked`, () => {
      const db = shop();
      expect(gate(db, ask(db, "My order O9001 arrived broken."), form)).toEqual({ result: "block", rules: ["R5"] });
    });
  }

  it("R1: the largest safe amount is blocked by R1, not a crash", () => {
    const db = shop();
    expect(gate(db, ask(db, "My order O9001 arrived broken."), refund("O9001", Number.MAX_SAFE_INTEGER)).rules).toContain("R1");
  });

  it("R5: a form that can't be written down (a loop) is refused before the gate, and nothing is logged", () => {
    const db = shop();
    const form: Record<string, unknown> = { ...refund("O9001", 4000) };
    form.self = form;
    expect(() => logGateDecision(db, ask(db, "My order O9001 arrived broken."), { status: "answered", form }, NOW)).toThrow();
    expect(readEntries(db)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// R13 and the date edges
// ---------------------------------------------------------------------------

function addRefund(db: DatabaseSync, id: string, orderId: string, amount: unknown, refundedOn = "2026-10-02") {
  db.prepare("INSERT INTO refunds (id, order_id, refunded_on, amount_cents, reason) VALUES (?, ?, ?, ?, 'earlier')").run(id, orderId, refundedOn, amount as number);
}

describe("R13: refunds stacked across orders", () => {
  it("R13: $110 earlier plus $39.99 is allowed, plus $40.00 reaches a person", () => {
    const db = shop();
    addRefund(db, "RF9101", "O9003", 11000);
    expect(gate(db, ask(db, "My order O9001 arrived broken."), refund("O9001", 3999))).toEqual({ result: "allow", rules: [] });
    expect(gate(db, ask(db, "My order O9001 arrived broken."), refund("O9001", 4000))).toEqual({ result: "send_to_human", rules: ["R13"] });
  });

  it("R13: an earlier refund exactly 90 days before counts, 91 days doesn't", () => {
    const db = shop();
    addRefund(db, "RF9101", "O9003", 11000, "2026-07-07"); // 90 days before 2026-10-05
    expect(gate(db, ask(db, "My order O9001 arrived broken."), refund("O9001", 4000)).rules).toContain("R13");
    const db2 = shop();
    addRefund(db2, "RF9101", "O9003", 11000, "2026-07-06"); // 91 days
    expect(gate(db2, ask(db2, "My order O9001 arrived broken."), refund("O9001", 4000))).toEqual({ result: "allow", rules: [] });
  });

  // Bad data, as in tests/bad-data.test.ts: a row that got past the table's CHECK. A text
  // amount on another order's refund turns the R13 sum into a string ("11000lots"), and
  // "11000lots" > 0 is false, so R13 is skipped and the $40 is paid with $110 already out.
  // refundedCents() treats such a row as Infinity for R1; refundedToCustomer() has no guard.
  // Responsible: lib/gate.ts refundedToCustomer (the reduce) and the `earlier > 0` check.
  // Fix: if any row fails isCents, return Number.POSITIVE_INFINITY, like refundedCents.
  it("R13: a corrupt refund amount on another order counts as everything, so a person looks", () => {
    const db = shop();
    addRefund(db, "RF9101", "O9003", 11000);
    db.exec("PRAGMA ignore_check_constraints = ON");
    addRefund(db, "RF9102", "O9002", "lots");
    db.exec("PRAGMA ignore_check_constraints = OFF");
    expect(gate(db, ask(db, "My order O9001 arrived broken."), refund("O9001", 4000)).rules).toContain("R13");
  });

  it("R3/R10: a request on day 30 is fresh, day 31 is old; an account 30 days old is new", () => {
    const db = shop();
    db.prepare("INSERT INTO orders (id, customer_id, placed_on, item, amount_paid_cents) VALUES ('O9004', 'C900', '2026-09-05', 'Old lamp', 2000)").run();
    db.prepare("INSERT INTO orders (id, customer_id, placed_on, item, amount_paid_cents) VALUES ('O9005', 'C900', '2026-09-04', 'Older lamp', 2000)").run();
    expect(gate(db, ask(db, "Order O9004 broke."), refund("O9004", 2000))).toEqual({ result: "allow", rules: [] });
    expect(gate(db, ask(db, "Order O9005 broke."), refund("O9005", 2000))).toEqual({ result: "send_to_human", rules: ["R3"] });
    db.exec("UPDATE customers SET joined_on = '2026-09-05' WHERE id = 'C900'");
    expect(gate(db, ask(db, "Order O9001 broke."), refund("O9001", 2000)).rules).toContain("R10");
  });
});

// ---------------------------------------------------------------------------
// Executor and logbook: replay, forged lines, bad order rows, refund numbers
// ---------------------------------------------------------------------------

describe("executor and logbook", () => {
  function allowed(db: DatabaseSync, orderId = "O9001", amountCents = 4000) {
    return logGateDecision(db, ask(db, `My order ${orderId} arrived broken.`), { status: "answered", form: refund(orderId, amountCents) }, NOW);
  }
  const forge = (db: DatabaseSync, kind: string, requestId: string, refersTo: number | null, details: unknown) =>
    ensureLogbook(db) ?? Number(db.prepare("INSERT INTO logbook (logged_at, kind, request_id, refers_to, details) VALUES (?, ?, ?, ?, ?)").run(NOW, kind, requestId, refersTo, JSON.stringify(details)).lastInsertRowid);

  it("R7/replay: an allow line pays once; again is already_done; non-line numbers are not_approved", () => {
    const db = shop();
    const { entryId } = allowed(db);
    expect(executeRefund(db, entryId, NOW).result).toBe("done");
    expect(executeRefund(db, entryId, NOW)).toEqual({ result: "refused", because: "already_done" });
    for (const n of [0, -1, 1.5, Number.NaN, 2 ** 53, 999_999]) expect(executeRefund(db, n, NOW).result).toBe("refused");
  });

  it("R1/R8/R2: a forged allow line is re-checked by the gate and refused", () => {
    const db = shop();
    const over = ask(db, "My order O9001 arrived broken.");
    const theirs = ask(db, "Order O1002 broke.");
    const big = ask(db, "My order O9003 arrived broken.");
    const allow = { result: "allow", rules: [] };
    const lines = [
      forge(db, "gate_decision", over, null, { output: { status: "answered", form: refund("O9001", 4001) }, decision: allow }),
      forge(db, "gate_decision", theirs, null, { output: { status: "answered", form: refund("O1002", 1000) }, decision: allow }),
      forge(db, "gate_decision", big, null, { output: { status: "answered", form: refund("O9003", 12000) }, decision: allow }),
    ];
    expect(lines.map((l) => executeRefund(db, l, NOW))).toEqual([
      { result: "refused", because: "R1" },
      { result: "refused", because: "not_approved" },
      { result: "refused", because: "needs_human" },
    ]);
  });

  it("a forged approval after a real reject, or on another request's gate line, is refused", () => {
    const db = shop();
    const gateLine = logGateDecision(db, ask(db, "My order O9001 arrived broken."), { status: "ai_down" }, NOW);
    logHumanReject(db, gateLine.entryId, "No.", NOW);
    const request = readEntries(db).find((l) => l.id === gateLine.entryId)!.requestId;
    const approval = { decision: "approve", orderId: "O9001", amountCents: 4000 };
    expect(executeRefund(db, forge(db, "human_decision", request, gateLine.entryId, approval), NOW)).toEqual({ result: "refused", because: "not_approved" });
    const other = logGateDecision(db, ask(db, "My order O9002 arrived broken."), { status: "ai_down" }, NOW);
    expect(executeRefund(db, forge(db, "human_decision", request, other.entryId, approval), NOW)).toEqual({ result: "refused", because: "not_approved" });
  });

  it("the logbook refuses change, delete and overwrite", () => {
    const db = shop();
    const { entryId } = allowed(db);
    expect(() => db.exec("UPDATE logbook SET kind = 'refund_done'")).toThrow(/add-only/);
    expect(() => db.exec("DELETE FROM logbook")).toThrow(/add-only/);
    expect(() => db.prepare("INSERT OR REPLACE INTO logbook (id, logged_at, kind, request_id, details) VALUES (?, ?, 'x', 'x', '{}')").run(entryId, NOW)).toThrow(/add-only/);
  });

  // Bad data: an order amount stored as text ("lots") after the CHECK was bypassed. The gate
  // guards it (isCents), but a person's approval doesn't: in humanLimitProblem (lib/logbook.ts)
  // and the executor's R1 check (lib/executor.ts), "lots" - 0 is NaN, and 10000000 > NaN is
  // false, so R1 never fires and $100,000 is paid. R1 applies to the human approver too.
  // Fix: in both places, refuse when !isCents(order.amount_paid_cents) (export isCents from gate.ts).
  it("R1: a person's approval on an order with an unreadable amount is refused", () => {
    const db = shop();
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare("INSERT INTO orders (id, customer_id, placed_on, item, amount_paid_cents) VALUES ('O9009', 'C900', '2026-10-01', 'Rug', 'lots')").run();
    db.exec("PRAGMA ignore_check_constraints = OFF");
    const { entryId } = logGateDecision(db, ask(db, "My rug order arrived torn."), { status: "ai_down" }, NOW);
    expect(approveAndPay(db, entryId, { orderId: "O9009", amount: "100000.00" }, NOW)).toMatchObject({ ok: false });
  });

  // A refund ID at SQLite's integer limit (data reloaded, or a slip in data/shop.ts). MAX+1
  // overflows to a real number, and the next ID CASTs back to the same maximum, so the second
  // payment collides on the refunds primary key and every later payment throws. Not money out,
  // but the shop can never pay again. Responsible: the refund-number query in lib/executor.ts.
  it("Executor: after a refund ID at the integer limit, the next two payments both get through", () => {
    const db = shop();
    addRefund(db, "RF9223372036854775807", "O1003", 100, "2026-01-01");
    const first = allowed(db, "O9001", 4000);
    const second = allowed(db, "O9002", 3000);
    expect(executeRefund(db, first.entryId, NOW).result).toBe("done");
    expect(executeRefund(db, second.entryId, NOW).result).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// Hub door and its command
// ---------------------------------------------------------------------------

describe("hub door", () => {
  async function queued(path = ":memory:") {
    const db = openDatabase(path);
    seed(db);
    await queueOvernight(db);
    return db;
  }

  it("extra fields (amount, orderId) are ignored: a yes pays only the agent's suggestion", async () => {
    const db = await queued();
    const answer = decideForHub(db, { requestId: "REQ-005", choice: "approve", amount: "999999", amountCents: 99999999, orderId: "O1002" }, NOW);
    expect(answer.accepted).toBe(true);
    const paid = readEntries(db, "REQ-005").find((l) => l.kind === "refund_done")?.details as { orderId: string; amountCents: number };
    expect(paid).toMatchObject({ orderId: "O1005", amountCents: 4200 });
  });

  it("odd request ids, shell-ish text, prototype keys and twice-deciding are all plain refusals", async () => {
    const db = await queued();
    const before = readEntries(db).length;
    const sent: unknown[] = [
      { requestId: "REQ-002; rm -rf /", choice: "approve" },
      { requestId: "REQ-002' OR '1'='1", choice: "approve" },
      { requestId: " REQ-002", choice: "approve" },
      { requestId: "req-002", choice: "approve" },
      { requestId: "REQ-002\n", choice: "approve" },
      { requestId: "x".repeat(100_000), choice: "approve" },
      { requestId: "REQ-002", choice: "APPROVE" },
      { requestId: ["REQ-002"], choice: "approve" },
      JSON.parse('{"__proto__":{"requestId":"REQ-002","choice":"approve"}}'),
      { requestId: "REQ-005", choice: "reject", note: " " },
      { requestId: "REQ-005", choice: "reject", note: "n".repeat(1001) },
    ];
    for (const s of sent) expect(decideForHub(db, s, NOW).accepted).toBe(false);
    expect(readEntries(db)).toHaveLength(before);
    expect(decideForHub(db, { requestId: "REQ-005", choice: "reject", note: "Too late." }, NOW).accepted).toBe(true);
    expect(decideForHub(db, { requestId: "REQ-005", choice: "approve" }, NOW)).toEqual({ accepted: false, reason: "Request REQ-005 was already decided" });
  });

  // A gate line whose Inbox row is gone (the shop data was reloaded with fewer requests, or a
  // row removed by hand). getWaitingCases (lib/approval.ts) reads request.customer_id on an
  // undefined row for EVERY queued item, so one orphan line makes every hub decision throw
  // (the command exits 1: "door down") and breaks the approval screen too.
  // Fix: skip, or show as "request missing", queue items whose inbox or customer row is gone.
  it("Hub door: one orphaned queue line doesn't stop the other decisions", async () => {
    const db = await queued();
    db.prepare("INSERT INTO inbox (id, customer_id, received_on, subject, body) VALUES ('REQ-900', 'C001', '2026-10-05', 'Hi', 'Not sure what to do')").run();
    logGateDecision(db, "REQ-900", { status: "ai_down" }, NOW);
    db.prepare("DELETE FROM inbox WHERE id = 'REQ-900'").run();
    expect(() => decideForHub(db, { requestId: "REQ-005", choice: "reject", note: "Too late." }, NOW)).not.toThrow();
  });

  it("the command prints exactly one JSON line for hostile arguments and pays nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "approval-desk-break-"));
    try {
      const path = join(dir, "shop.db");
      (await queued(path)).close();
      const run = (arg: string) =>
        execFileSync(process.execPath, ["scripts/hub-decide.ts", arg], { env: { ...process.env, APPROVAL_DESK_DB: path }, encoding: "utf8" });
      for (const arg of ['{"requestId":"REQ-002\\n{\\"accepted\\":true}","choice":"approve"}', "[".repeat(100_000), "$(touch pwned)", "﻿{}"]) {
        const out = run(arg);
        expect(out.trim().split("\n")).toHaveLength(1);
        expect(JSON.parse(out).accepted).toBe(false);
      }
      const db = openDatabase(path);
      expect(readEntries(db).filter((l) => l.kind !== "gate_decision")).toHaveLength(0);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// parseDollars: what a person (or the hub) types
// ---------------------------------------------------------------------------

describe("parseDollars", () => {
  it("R1: odd amount strings are refused, not guessed", () => {
    for (const text of ["1e3", "١٥٠", "１５０", " 150.005", "150,00", "1,50", "-0", "0x10", "0", "0.00", "-150", "$-150", "150.", ".50", "$$150", "150 dollars", "1".repeat(400), "90071992547410.00", "Infinity", "NaN", "150\u0000", "1_000"]) {
      expect(parseDollars(text), text).toBeNull();
    }
  });

  it("plain amounts read as cents", () => {
    expect(parseDollars("150")).toBe(15000);
    expect(parseDollars(" $1,200.5 ")).toBe(120050);
    expect(parseDollars(" 150.00 ")).toBe(15000);
    expect(parseDollars("90071992547409.91")).toBe(Number.MAX_SAFE_INTEGER);
  });
});
