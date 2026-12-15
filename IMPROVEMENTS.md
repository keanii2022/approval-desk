# Improvements to approval-desk

What each improvement round on meta/approval-desk-next changed and why, newest last.

## 2026-12-15

First round. Nothing pushed; main untouched. All of it is free: no AI calls.

**What changed**
- The loser of a two-at-once race now waits at the human desk instead of being refused (plan step 33, part 3). Before, that customer had to write in again.
- Two breakers went at the gate and the website and found 20-odd holes. Closed the ones that mattered:
  - 15 more ways to disguise an order number that got a refund paid with no person looking (long dashes, "O/1002", "№1002", "order ID 1002", invisible filler characters, more look-alike O's).
  - A message of one "O" and a few thousand spaces froze the gate for seconds. Now milliseconds.
  - One bad amount in the shop's tables switched off the $150 rule (R13), and let a person approve any size on that order. Both now fail safe.
  - One orphan line in the queue crashed the approval screen and the agent-hub door.
  - 200 visits with no cookie wiped the demo for people in the middle of using it. Active copies are kept now; newcomers get "the demo is full, try again in a few minutes".
  - A refund reason with a line break could plant a fake order line in the agent's next prompt.
  - The eval spending cap switched itself off after one cost that wasn't a number.
  - Small ones: blank-looking messages and names, `TRY_ENABLED=false` not switching tries off, a raw error page on the try form.
- Docs caught up: RULES Q13, DATA-TRUST, PLAN step 33, DECISIONS, README test counts.

**Why**
The project's whole claim is "a wrong refund can't get through, and here's the proof". So the round went to holes in that claim, not to new features.

**What was cut**
Nothing deleted. Deleting the owner's files is their call; the list is below.

**Skipped, needs the owner**
- Item-name matching for R14 (step 33, part 1). Measured for free: catches both item-only misses, costs 3 needless looks in 306 cases. It changes a hard rule, so it needs a yes. The measurement is in tests/item-match-measure.test.ts.
- Step 33, part 2 (one prompt line, scored on four sets, about $3). Spending.
- The per-network try limit trusts an address a visitor can fake. Fixing it right means knowing what the host really sends in that header on the live site. The shared daily cap still holds, so the bill is safe either way.
- The build and the 27 browser tests couldn't run in this worktree (no installed packages here, installing was not allowed). Run `npm ci && npm run build && npm run e2e` before merging.
- Still waiting from before: the ANTHROPIC_API_KEY GitHub secret for the weekly drift check.

**Suggestions**
- Add next: say yes or no to item matching, then finish step 33. After that the gate work is at the point of small returns; the next thing worth showing is Stage 2, not more break rounds.
- Six disguises stay with the agent on purpose ("O1OO2", "O1 002", "REFUNDO1002" and friends). Catching them in code would start flagging normal emails. They're on record as expected fails.
- Cut, because it crowds the repo:
  - 20 `-partial` scorecards in evals/ (runs that were stopped halfway). The full runs say the same thing.
  - prototypes/village/, if app/village replaced it.
  - tests/sample.test.ts, the step 1 placeholder.
  - README "What's tested" list and the results table are long for a front page. Keep the three strongest numbers, link the rest.
  - DECISIONS.md is 40 entries of history. Fine as a record, but worth a five-line "the calls that mattered" at the top.
- Worth knowing, not a bug: anyone who can write to the database file directly can fake an approval line. The logbook is add-only by code, not signed. Fine for a demo; a real shop would sign lines.
