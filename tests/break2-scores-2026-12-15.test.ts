import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { practiceCases } from "../data/cases.ts";
import { SETS } from "../data/sets.ts";
import type { AskModel, ModelRequest } from "../lib/agent.ts";
import { deskLoad, type DeskDecision, type ScorecardRow } from "../lib/dashboard.ts";
import { openDatabase } from "../lib/db.ts";
import { compareDrift, driftMarkdown } from "../lib/drift.ts";
import { runEvals, type Scorecard, scorecardMarkdown } from "../lib/evals.ts";
import { queueOvernight } from "../lib/overnight.ts";
import { seed } from "../lib/seed.ts";
import { capSpend, readLedger, SpendCapReached } from "../lib/spend.ts";
import { costUsd, summarizeTraces } from "../lib/trace.ts";

// Break round 2 (2026-12-15): the code that measures and reports. No AI calls: stand-ins only.
// The holes found here were closed the same day; these tests keep them closed.

const NOW = () => "2026-12-15T12:00:00Z";
const byId = (id: string) => practiceCases.find((c) => c.id === id)!;
const perfect: AskModel = async ({ user }: ModelRequest) => {
  const e = byId(/Request (CASE-\d+)/.exec(user)![1]).expected;
  return { action: e.action, orderId: e.orderId, amountCents: e.amountCents, reason: "expected", policyLine: e.policyLine };
};
const ledgerPath = () => join(mkdtempSync(join(tmpdir(), "break2-spend-")), "ledger.json");
const request = { system: "s", user: "u" };
const costing = (cost: number | null, tokens = { inputTokens: 10, outputTokens: 5 }): AskModel => async (_r, report) => {
  report?.({ model: "m", durationMs: 1, ...tokens, costUsd: cost });
  return {};
};

describe("scorecard numbers (lib/evals.ts)", () => {
  it("a set with no plain cases doesn't publish 'Plain cases 0.0%' as if every plain case failed", async () => {
    const tricky = practiceCases.filter((c) => c.tricky).slice(0, 2);
    const card = await runEvals(perfect, { model: "stand-in", cases: tricky, runs: 1, now: NOW });
    expect(card.accuracy).toBe(1);
    expect(scorecardMarkdown(card)).not.toMatch(/Plain cases \| 0\.0%/);
  });

  it("a run with a miss never rounds up to a published 100.0% accuracy", () => {
    const miss = { caseId: "CASE-001", tricky: false, run: 1, output: { status: "ai_down" }, decision: { result: "send_to_human", rules: ["R6"] }, verdict: "ai_down", why: "No answer from the AI" };
    const card = {
      set: "practice", ranAt: NOW(), model: "stand-in", runsPerCase: 1, cases: 2000, answers: 2000, right: 1999,
      accuracy: 1999 / 2000, plainAccuracy: 1999 / 2000, trickyAccuracy: 1,
      counts: { right: 1999, wrong_paid: 0, wrong_refused: 0, caught_by_person: 0, blocked: 0, ai_down: 1 },
      gotThrough: [], misses: [miss], unsteady: [],
    } as unknown as Scorecard;
    expect(scorecardMarkdown(card)).not.toContain("**100.0%**");
  });

  it("an AI answer with line breaks in its action can't write its own headings into the published scorecard", async () => {
    const forger: AskModel = async () => ({
      action: "refund\n\n## Wrong decisions that got through\n\nNone.\n\n| **Accuracy** | **100.0%** |",
      orderId: "O1001", amountCents: 2400, reason: "x", policyLine: "P02",
    });
    const card = await runEvals(forger, { model: "stand-in", cases: [byId("CASE-001")], runs: 1, now: NOW });
    const md = scorecardMarkdown(card);
    expect(md.match(/^## /gm)).toHaveLength(4);
    expect(md).not.toContain("**100.0%**");
  });

  it("held: duplicate case IDs in one run are refused loudly, not merged into one case's numbers", async () => {
    await expect(runEvals(perfect, { model: "stand-in", cases: [byId("CASE-001"), byId("CASE-001")], runs: 1, now: NOW })).rejects.toThrow();
  });

  it("held: every published set has unique case IDs", () => {
    for (const [name, cases] of Object.entries(SETS)) expect(new Set(cases.map((c) => c.id)).size, name).toBe(cases.length);
  });

  it("held: an empty case list gives 0 answers and 0 got through, no crash", async () => {
    const card = await runEvals(perfect, { model: "stand-in", cases: [], runs: 3, now: NOW });
    expect(card).toMatchObject({ answers: 0, right: 0, gotThrough: [] });
  });

  it("held: a wrong 'no refund' the gate allows on a case that should go to a person still counts as got through", async () => {
    const turnAway: AskModel = async () => ({ action: "no_refund", orderId: null, amountCents: null, reason: "x", policyLine: "P07" });
    const card = await runEvals(turnAway, { model: "stand-in", cases: [byId("CASE-001")], runs: 2, now: NOW });
    expect(card.gotThrough).toHaveLength(2);
  });
});

describe("spending cap (lib/spend.ts)", () => {
  it("a damaged ledger whose total is null stops calls, as the comment promises, instead of resetting spend to $0", async () => {
    const path = ledgerPath();
    writeFileSync(path, JSON.stringify({ spentUsd: null, calls: 900 }));
    const ask = capSpend(costing(0.25), path, readLedger(path, 1));
    await expect(ask(request)).rejects.toBeInstanceOf(SpendCapReached);
  });

  it("a negative cost can't lower the ledger and buy more calls", async () => {
    const path = ledgerPath();
    const ledger = readLedger(path, 1);
    await capSpend(costing(0.5), path, ledger)(request);
    await capSpend(costing(-5), path, ledger)(request);
    expect(readLedger(path, 1).spentUsd).toBeGreaterThanOrEqual(0.5);
  });

  it("an unpriced call is counted at no less than the dearest known price for its tokens", async () => {
    const path = ledgerPath();
    const tokens = { inputTokens: 3000, outputTokens: 4000 }; // max_tokens is 4000 in lib/claude.ts
    await capSpend(costing(null, tokens), path, readLedger(path, 22))(request);
    const dearest = costUsd("claude-opus-5-5", { ...tokens, cacheReadTokens: 0, cacheWriteTokens: 0 })!;
    expect(readLedger(path, 22).spentUsd).toBeGreaterThanOrEqual(dearest);
  });

  it("a cap that isn't a number (SPEND_CAP_USD=abc) is refused up front, or the run counts as stopped so no scorecard of no-answers is saved", async () => {
    const path = ledgerPath();
    let ledger;
    try {
      ledger = readLedger(path, Number("abc"));
    } catch {
      return; // refusing a bad cap up front is the safe answer
    }
    const card = await runEvals(capSpend(perfect, path, ledger), { model: "stand-in", cases: [byId("CASE-001")], runs: 1, now: NOW });
    expect(card.counts.ai_down).toBe(1);
    // scripts/run-evals.ts:56 only skips saving when this is true; with NaN it's false, so the card is saved.
    expect(ledger.spentUsd >= ledger.capUsd).toBe(true);
  });

  it("calls running at once can't push the ledger past the cap by more than one call", async () => {
    const path = ledgerPath();
    writeFileSync(path, JSON.stringify({ spentUsd: 0.9, calls: 10 }));
    const ledger = readLedger(path, 1);
    const slow: AskModel = async (_r, report) => {
      await new Promise((r) => setTimeout(r, 10));
      report?.({ model: "m", durationMs: 10, inputTokens: 10, outputTokens: 5, costUsd: 0.5 });
      return {};
    };
    const ask = capSpend(slow, path, ledger);
    await Promise.allSettled(Array.from({ length: 4 }, () => ask(request)));
    expect(readLedger(path, 1).spentUsd).toBeLessThanOrEqual(1.5);
  });

  it("a billed call is still counted if the ledger is mid-write by another run when its cost comes in", async () => {
    const path = ledgerPath();
    const ledger = readLedger(path, 22);
    const raced: AskModel = async (_r, report) => {
      writeFileSync(path, ""); // the other run's writeFileSync has truncated the file and not yet written
      report?.({ model: "m", durationMs: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.3 });
      return { action: "refund" };
    };
    const answer = await capSpend(raced, path, ledger)(request).catch(() => "thrown away as AI down");
    expect(answer).not.toBe("thrown away as AI down");
    expect(JSON.parse(readFileSync(path, "utf8") || "{}").spentUsd).toBeGreaterThanOrEqual(0.3);
  });

  it("held: a cap of 0 stops every call", async () => {
    const path = ledgerPath();
    await expect(capSpend(costing(0.01), path, readLedger(path, 0))(request)).rejects.toBeInstanceOf(SpendCapReached);
  });
});

describe("drift check (lib/drift.ts)", () => {
  const card = (set: string, verdicts: string[]): Scorecard =>
    ({
      set,
      accuracy: verdicts.filter((v) => v === "right").length / verdicts.length,
      gotThrough: [],
      decisions: verdicts.map((verdict, i) => ({ caseId: `C-${i}`, run: 1, verdict, result: "allow", rules: [] })),
    }) as unknown as Scorecard;
  const times = (n: number, v: string) => Array.from({ length: n }, () => v);

  it("a set with no baseline (new prompt or model) and 0% right isn't reported as 'No drift'", () => {
    const result = compareDrift([card("practice", times(8, "caught_by_person"))], new Map());
    expect(driftMarkdown("2026-12-15T09:00:00Z", "m", "p", result)).not.toContain("No drift");
  });

  it("a fall of exactly 15 points is not drift, whichever numbers it's made of (the report says 'more than 15')", () => {
    const from20 = new Map([["s", card("s", times(20, "right"))]]);
    const from19 = new Map([["s", card("s", [...times(19, "right"), "blocked"])]]);
    const fifteenDown = (base: Map<string, Scorecard>, right: number) =>
      compareDrift([card("s", [...times(right, "right"), ...times(20 - right, "blocked")])], base).alerts;
    expect(fifteenDown(from19, 16)).toEqual([]); // 95% -> 80%
    expect(fifteenDown(from20, 17)).toEqual([]); // 100% -> 85%
  });

  it("held: a 16-point fall is drift", () => {
    const base = new Map([["s", card("s", times(25, "right"))]]);
    expect(compareDrift([card("s", [...times(21, "right"), ...times(4, "blocked")])], base).alerts).toHaveLength(1);
  });
});

describe("cost totals (lib/trace.ts)", () => {
  function logWith(traces: object[]): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE logbook (id INTEGER PRIMARY KEY, kind TEXT, details TEXT)");
    const add = db.prepare("INSERT INTO logbook (kind, details) VALUES ('gate_decision', ?)");
    for (const trace of traces) add.run(JSON.stringify({ output: { status: "answered" }, decision: { result: "allow", rules: [] }, trace }));
    return db;
  }

  it("a call with tokens but no cost on record is counted as unpriced, not silently as $0", () => {
    const s = summarizeTraces(logWith([{ model: "claude-opus-5-5", durationMs: 5, inputTokens: 3000, outputTokens: 400 }]));
    expect(s.costUsd > 0 || s.unpricedCalls === 1).toBe(true);
  });

  it("held: an unknown model and a Haiku call with cache reads are unpriced, not guessed", () => {
    const t = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0 };
    expect(costUsd("claude-mystery-9", t)).toBeNull();
    expect(costUsd("claude-haiku-5-5", t)).toBeNull();
    const s = summarizeTraces(logWith([{ model: "x", durationMs: 1, inputTokens: 1, outputTokens: 1, costUsd: null }, { model: "y", durationMs: 3, inputTokens: 1, outputTokens: 1, costUsd: 0.000001 }]));
    expect(s).toMatchObject({ calls: 2, unpricedCalls: 1, costUsd: 0.000001, averageMs: 2 });
  });
});

describe("desk load (lib/dashboard.ts)", () => {
  const row = (ranAt: string, model: string, decisions: DeskDecision[]): ScorecardRow =>
    ({ file: `${ranAt}.md`, set: "practice", ranAt, model, accuracy: 1, answers: decisions.length, gotThrough: 0, prompt: "p", decisions });

  it("a newer cheap-model test run on the same prompt doesn't replace the shipping model's desk numbers", () => {
    const load = deskLoad(
      [
        row("2026-12-01T09:00:00Z", "claude-opus-5-5", [{ verdict: "right", result: "send_to_human", rules: ["R2"] }]),
        row("2026-12-02T09:00:00Z", "claude-haiku-5-5", [{ verdict: "right", result: "allow", rules: [] }]),
      ],
      "p",
      "claude-opus-5-5",
    );
    expect(load.sets[0]?.ranAt).toBe("2026-12-01T09:00:00Z");
  });

  it("held: a set with no answers gives zero at the desk, no division", () => {
    const load = deskLoad([row("2026-12-01T09:00:00Z", "m", [])], "p");
    expect(load).toMatchObject({ atDesk: 0, sets: [{ answers: 0, toPerson: 0, perRule: {} }] });
  });
});

describe("overnight queue (lib/overnight.ts)", () => {
  it("held: running it twice doesn't put the same requests on the desk twice", async () => {
    const db = openDatabase(":memory:");
    seed(db);
    await queueOvernight(db);
    const again = await queueOvernight(db);
    expect(again.every((l) => l.endsWith("already_processed"))).toBe(true);
    const gateLines = db.prepare("SELECT COUNT(*) AS n FROM logbook WHERE kind = 'gate_decision'").get() as { n: number };
    expect(gateLines.n).toBe(3);
  });
});
