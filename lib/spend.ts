import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { AskModel } from "./agent.ts";
import { PRICES } from "./trace.ts";

// A spending cap for eval runs. Every real call's cost (from its trace) is added
// to a ledger file that lasts across runs; once the total reaches the cap, no
// more calls go out. The API account itself has no spend limit, so this is the
// only brake. Costs are our own maths from token counts, so the cap is set a
// little under the real limit.

// stopped: this run was refused a call. The scripts check it before saving a
// scorecard, because the refused answers never reached the AI.
export type Ledger = { capUsd: number; spentUsd: number; calls: number; stopped?: boolean };

export class SpendCapReached extends Error {
  constructor(ledger: Ledger) {
    super(`Spend cap reached: $${Number(ledger.spentUsd).toFixed(2)} of $${Number(ledger.capUsd).toFixed(2)}`);
  }
}

// A cap that isn't a number (SPEND_CAP_USD=abc) is refused here, before any call.
export function readLedger(path: string, capUsd: number): Ledger {
  if (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd < 0) {
    throw new Error(`The spend cap must be a number of dollars, got ${String(capUsd)}`);
  }
  const saved = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Ledger) : { spentUsd: 0, calls: 0 };
  return { capUsd, spentUsd: saved.spentUsd, calls: saved.calls };
}

// Written to a second file and renamed, so another run never reads a half-written ledger.
const save = (path: string, ledger: Ledger) => {
  const { capUsd, spentUsd, calls } = ledger;
  writeFileSync(`${path}.tmp`, JSON.stringify({ capUsd, spentUsd, calls }, null, 2) + "\n");
  renameSync(`${path}.tmp`, path);
};

const isAmount = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;

// True once the run can't go on: it was refused a call, or its total is at the cap or unreadable.
export const capReached = (ledger: Ledger): boolean =>
  ledger.stopped === true || !isAmount(ledger.spentUsd) || ledger.spentUsd >= ledger.capUsd;

// What a run of this many calls would likely cost: the ledger's own average per
// call, or the guess for this model if that's higher (a ledger full of cheap Haiku
// calls would otherwise make an Opus run look cheap).
export function projectedUsd(ledger: Ledger, calls: number, guessPerCall: number): number {
  const perCall = ledger.calls > 0 ? Math.max(ledger.spentUsd / ledger.calls, guessPerCall) : guessPerCall;
  return calls * perCall;
}

type Tokens = { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };

// The dearest listed price for these tokens, whatever model they were on.
function dearestUsd(tokens: Tokens): number {
  const prices = Object.values(PRICES);
  const input = Math.max(...prices.map((p) => p.input));
  const output = Math.max(...prices.map((p) => p.output));
  const count = (n: unknown) => (isAmount(n) ? n : 0);
  const prompt = count(tokens.inputTokens) + count(tokens.cacheReadTokens) + count(tokens.cacheWriteTokens) * 1.25;
  return (prompt * input + count(tokens.outputTokens) * output) / 1_000_000;
}

// Wraps the real call. Refuses before calling once the cap is reached. A call with
// no usable price (unknown model, a cost that isn't a number or is below zero) counts
// at the dearest listed price for its tokens, and never less than the fallback.
// reserveUsd: what one call still in flight is assumed to cost (about one full-length
// Opus answer). Calls going out at once wait while the ones in flight could reach the
// cap, so a burst can't overshoot it by more than one call.
export function capSpend(ask: AskModel, path: string, ledger: Ledger, fallbackCostUsd = 0.05, reserveUsd = 0.1): AskModel {
  // The file is re-read before every check and every add, so two runs going at once
  // share one total instead of overwriting each other's.
  const refresh = () => Object.assign(ledger, readLedger(path, ledger.capUsd));
  const inFlight = new Set<Promise<void>>();
  const refuse = () => {
    ledger.stopped = true;
    return new SpendCapReached(ledger);
  };

  return async (request, reportTrace) => {
    for (;;) {
      // A ledger that can't be read, or a total that isn't a number, can't be compared with the cap, so it stops calls too.
      try {
        refresh();
      } catch {
        throw refuse();
      }
      if (!isAmount(ledger.spentUsd) || !(ledger.spentUsd < ledger.capUsd)) throw refuse();
      if (inFlight.size === 0 || ledger.spentUsd + inFlight.size * reserveUsd < ledger.capUsd) break;
      await Promise.race(inFlight);
    }

    const call = ask(request, (trace) => {
      if (trace.inputTokens !== undefined) {
        try {
          refresh();
        } catch {
          // Unreadable right now. The call was billed either way, so it's added to the last total this run saw.
        }
        const cost = isAmount(trace.costUsd) ? trace.costUsd : Math.max(fallbackCostUsd, dearestUsd(trace));
        ledger.spentUsd = (isAmount(ledger.spentUsd) ? ledger.spentUsd : ledger.capUsd) + cost;
        ledger.calls = (isAmount(ledger.calls) ? ledger.calls : 0) + 1;
        save(path, ledger);
      }
      reportTrace?.(trace);
    });
    const settled: Promise<void> = call.then(
      () => undefined,
      () => undefined,
    );
    inFlight.add(settled);
    void settled.then(() => inFlight.delete(settled));
    return call;
  };
}
