import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../lib/db.ts";
import { decideForHub } from "../lib/hub-door.ts";
import { readEntries } from "../lib/logbook.ts";
import { queueOvernight } from "../lib/overnight.ts";
import { seed } from "../lib/seed.ts";

// agent-hub's door. The overnight queue puts three requests in front of a person with
// no AI calls: REQ-002 ($150.00 suggested on O1002), REQ-005 ($42.00 on O1005) and
// REQ-018 (the AI was down, so nothing is suggested).

const NOW = "2026-10-05T12:00:00Z";

async function queuedDb(path = ":memory:"): Promise<DatabaseSync> {
  const db = openDatabase(path);
  seed(db);
  await queueOvernight(db);
  return db;
}

const kinds = (db: DatabaseSync, requestId: string) => readEntries(db, requestId).map((line) => line.kind);

describe("Door for agent-hub", () => {
  it("R2: an approval from the hub is written and paid exactly like one on the approval screen", async () => {
    const db = await queuedDb();
    const answer = decideForHub(db, { requestId: "REQ-002", choice: "approve" }, NOW);
    expect(answer).toMatchObject({ accepted: true, reason: expect.stringContaining("$150.00") });
    expect(kinds(db, "REQ-002")).toEqual(["gate_decision", "human_decision", "refund_done"]);
    const decision = readEntries(db, "REQ-002").find((l) => l.kind === "human_decision");
    expect(decision?.details).toMatchObject({ decision: "approve", orderId: "O1002", amountCents: 15000 });
  });

  it("a reject from the hub is written with its note, and nothing is paid", async () => {
    const db = await queuedDb();
    const answer = decideForHub(db, { requestId: "REQ-005", choice: "reject", note: "Too long after delivery." }, NOW);
    expect(answer).toEqual({ accepted: true, reason: "Rejected. Nothing was paid." });
    expect(kinds(db, "REQ-005")).toEqual(["gate_decision", "human_decision"]);
    expect(readEntries(db, "REQ-005").at(-1)?.details).toMatchObject({ decision: "reject", note: "Too long after delivery." });
  });

  it("a reject without a note is refused by the approval rules, and nothing is written", async () => {
    const db = await queuedDb();
    const answer = decideForHub(db, { requestId: "REQ-005", choice: "reject" }, NOW);
    expect(answer).toEqual({ accepted: false, reason: "A note is required to reject a refund" });
    expect(kinds(db, "REQ-005")).toEqual(["gate_decision"]);
  });

  it("R1: an approval the logbook's rules refuse comes back as a no, and nothing is written", async () => {
    const db = await queuedDb();
    // Another refund on O1002 since the gate's turn leaves less than the $150.00 suggested.
    db.prepare("INSERT INTO refunds (id, order_id, refunded_on, amount_cents, reason) VALUES ('RF900', 'O1002', '2026-10-01', 5000, 'test')").run();
    const answer = decideForHub(db, { requestId: "REQ-002", choice: "approve" }, NOW);
    expect(answer.accepted).toBe(false);
    expect(kinds(db, "REQ-002")).toEqual(["gate_decision"]);
  });

  it("a request with no suggested order and amount has to be approved on the approval screen", async () => {
    const db = await queuedDb();
    const answer = decideForHub(db, { requestId: "REQ-018", choice: "approve" }, NOW);
    expect(answer).toMatchObject({ accepted: false, reason: expect.stringContaining("approval screen") });
    expect(kinds(db, "REQ-018")).toEqual(["gate_decision"]);
  });

  it("an unknown request, one already decided, and one not waiting are each a plain no", async () => {
    const db = await queuedDb();
    expect(decideForHub(db, { requestId: "REQ-999", choice: "approve" }, NOW)).toEqual({
      accepted: false,
      reason: "approval-desk has no request REQ-999",
    });
    decideForHub(db, { requestId: "REQ-002", choice: "approve" }, NOW);
    expect(decideForHub(db, { requestId: "REQ-002", choice: "reject", note: "Changed my mind" }, NOW)).toEqual({
      accepted: false,
      reason: "Request REQ-002 was already decided",
    });
    expect(kinds(db, "REQ-002")).toEqual(["gate_decision", "human_decision", "refund_done"]);
    expect(decideForHub(db, { requestId: "REQ-001", choice: "approve" }, NOW)).toEqual({
      accepted: false,
      reason: "Request REQ-001 isn't waiting for a person",
    });
  });

  it("anything that isn't a decision is refused without touching the logbook", async () => {
    const db = await queuedDb();
    const before = readEntries(db).length;
    for (const sent of [null, [], "approve", { requestId: "REQ-002" }, { requestId: "REQ-002", choice: "pay" }, { requestId: "REQ-002", choice: "approve", note: 5 }]) {
      expect(decideForHub(db, sent, NOW).accepted).toBe(false);
    }
    expect(readEntries(db)).toHaveLength(before);
  });

  it("the command prints one JSON line and writes to the database it is pointed at", async () => {
    const dir = mkdtempSync(join(tmpdir(), "approval-desk-hub-door-"));
    try {
      const path = join(dir, "shop.db");
      (await queuedDb(path)).close();
      const run = (decision: string) =>
        execFileSync(process.execPath, ["scripts/hub-decide.ts", decision], { env: { ...process.env, APPROVAL_DESK_DB: path }, encoding: "utf8" });

      expect(JSON.parse(run('{"requestId":"REQ-002","choice":"approve"}'))).toMatchObject({ accepted: true });
      expect(JSON.parse(run('{"requestId":"REQ-002","choice":"approve"}'))).toEqual({ accepted: false, reason: "Request REQ-002 was already decided" });
      expect(JSON.parse(run("not json"))).toEqual({ accepted: false, reason: "The decision must be one JSON argument" });

      const db = openDatabase(path);
      expect(kinds(db, "REQ-002")).toEqual(["gate_decision", "human_decision", "refund_done"]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the command exits with an error when there is no database, so the hub sees the door as down", () => {
    const missing = join(tmpdir(), "approval-desk-no-such-dir", "none.db");
    expect(() =>
      execFileSync(process.execPath, ["scripts/hub-decide.ts", "{}"], { env: { ...process.env, APPROVAL_DESK_DB: missing }, stdio: "pipe" }),
    ).toThrow();
  });
});
