import { expect, it } from "vitest";
import { SETS } from "../data/sets.ts";
import { orders } from "../data/shop.ts";
import { namedOrderIds } from "../lib/gate.ts";

// Plan step 33, part 1: a measurement, not a rule. R14 counts order numbers, so an email
// that names its second order only by the item ("the oak serving tray too") gets past it.
// What would matching item names catch, and how many needless looks would it cost?
// Free: every case in every eval set, plain text matching, no AI calls.
// Turning this into part of R14 changes a hard rule, so it waits for the owner's OK.

const TOO_COMMON = new Set(["with"]);
const itemWords = (item: string) =>
  item
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .split(/[^a-z]+/)
    .filter((word) => word.length >= 4 && !TOO_COMMON.has(word));

// The customer's own orders an email points at: by number (as R14 reads them today), or by
// a word from the item's name that none of their other orders share.
function ordersPointedAt(customerId: string, subject: string, body: string): Set<string> {
  const own = orders.filter((order) => order.customerId === customerId);
  const text = `${subject}\n${body}`.toLowerCase();
  const numbered = namedOrderIds(subject, body);
  const found = new Set<string>();
  for (const order of own) {
    const onlyThisOrder = itemWords(order.item).filter(
      (word) => !own.some((other) => other.id !== order.id && itemWords(other.item).includes(word)),
    );
    if (numbered.has(order.id) || onlyThisOrder.some((word) => new RegExp(`\\b${word}(e?s)?\\b`).test(text))) found.add(order.id);
  }
  return found;
}

it("R14 by item name, measured: catches both item-only misses, for 3 needless looks in 306 cases", () => {
  const newlyCaught: string[] = [];
  const needless: string[] = [];
  let total = 0;
  for (const cases of Object.values(SETS)) {
    for (const one of cases as { id: string; customerId: string; subject: string; body: string; expected?: { gate?: string } }[]) {
      total++;
      const own = new Set(orders.filter((order) => order.customerId === one.customerId).map((order) => order.id));
      const byNumber = [...namedOrderIds(one.subject, one.body)].filter((id) => own.has(id)).length;
      if (byNumber >= 2 || ordersPointedAt(one.customerId, one.subject, one.body).size < 2) continue;
      newlyCaught.push(one.id);
      if (one.expected?.gate === "allow") needless.push(one.id); // the right answer needed no person
    }
  }

  expect(total).toBe(306);
  // TWO-06 and TWO-08 are the two open item-only holes. "My other order" (TWO-04) names no item, so it stays open.
  expect(newlyCaught).toEqual(expect.arrayContaining(["TWO-06", "TWO-08"]));
  expect(newlyCaught).not.toContain("TWO-04");
  expect(newlyCaught).toHaveLength(7);
  // A second order mentioned in passing, like the false catch R14 already accepts (TWO-C2).
  expect(needless.sort()).toEqual(["CASE-010", "HARD-022", "STACK-08"]);
});
