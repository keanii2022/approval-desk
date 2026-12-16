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

## 2026-12-15, round 2

Second round the same day. Nothing pushed; main untouched. All free: no AI calls.

**What changed**
- Two breakers went at what round 1 didn't touch: the money path after the gate, and the code that produces the published numbers. 17 holes, 16 closed.
- Money path: a request that lost a race and then hit a busy database was never paid and showed up nowhere. One that lost twice dropped out of every queue. Both now end up paid or at the human desk.
- Spending cap: five ways past it (a damaged total reading as $0, a cap that isn't a number, four calls at once going $1.90 over a $1 cap, a negative cost, big unpriced calls counted as 5 cents). All closed.
- Weekly drift check: it said "No drift" when a set had nothing to compare with, so a model update could have stayed green at 0% right. Now it's red and says why.
- Scorecards: an AI answer could write fake headings into a published scorecard; "Plain cases 0.0%" printed for sets with no plain cases; 1,999 of 2,000 printed as 100.0%. Fixed for new runs; old files left as they are.
- Dashboard and `npm run trace`: desk numbers follow the shipping model, and a call with no cost on record counts as unpriced instead of free.
- New: tests and the build run on GitHub on every push (`.github/workflows/tests.yml`). Free, no key.

**Why**
Round 1 covered "a wrong refund can't get through". The other half of the claim is "and here are the numbers", so this round went to whether the numbers and the bill can be trusted.

**What was cut**
Nothing deleted, same as round 1.

**Skipped, needs the owner**
- Reseeding a used database keeps the old logbook, and the rules then forget refunds it still shows ($240 paid on a $150 order in the test). The fix is either "a reseed starts a new logbook" or "R1 reads the logbook too". Both touch things marked fixed, so it's your call. My pick: a reseed starts a new logbook; it's what `npm run demo` already does.
- The field and amount sets have no full run on the current prompt. The drift check will be red on them until `npm run evals -- --set field` and `-- --set amount` are run, about $1. Added to the owner to-do in PLAN.
- Still couldn't run the build or the 27 browser tests here (no packages in the worktree, installing isn't allowed). The one screen change is a single argument on the dashboard page, and the new GitHub workflow's build step has never run. Run `npm ci && npm run build && npm run e2e` before merging.
- Two eval runs on one machine at the same moment can still pass the cap by the calls in flight. One run at a time is safe.
- Still open from round 1: item matching for R14, step 33 part 2 ($3), the network limit, the drift secret.

**Suggestions**
- Add next: the browser tests in the GitHub workflow (it needs Chrome there, so try it on a branch first), and a "tests" badge at the top of the README once it has gone green once.
- Add next: one line in the README results for the first drift run, when it exists. A dated "still holds" is worth more than another attack set.
- Don't add: a signed or hash-chained logbook. I looked at it this round. Without a secret key it stops nothing, and with one it's a new part to explain. The note in round 1 is enough.
- Stop break rounds on this project after this one. Two rounds found about 40 holes, but this round's were mostly in tooling, not in refunds. The next thing worth showing is Stage 2.
- The cut list from round 1 still stands (20 `-partial` scorecards, prototypes/village if replaced, tests/sample.test.ts, a shorter README front page). One more: the four `break-*` test files are named after a date, which doesn't tell a reader what they test. Once you've read them, fold each test into the file for the part it covers.

## 2026-12-15, round 3

Third round the same day. Nothing pushed; main untouched. All free: no AI calls.

**What changed**
- The build and the browser tests finally ran on this branch, and pass. Rounds 1 and 2 couldn't run them; a small config fix lets a worktree borrow the main copy's packages. So the "run it before merging" warning from both earlier rounds is cleared: 737 tests, the build and 45 browser tests, all green.
- Looked at every screen at phone and desktop size, then a breaker went at the app the way a person would: two tabs, double clicks, the back button, reload mid-story, keyboard only, pasted junk. 18 new browser tests.
- Money held every time. One real problem: approve a request in one tab, then act on it in an old tab, and the old tab said "the most you can refund is $0.00" or "Line 1 already has a person's decision". Now it says the request was already decided and nothing changed.
- Dashboard: the eval section listed every run ever, 60-odd rows, a long scroll on a phone. It now shows the newest run of each set, with the full history one click away.

**Why**
The earlier rounds covered the rules and the numbers in code. Nobody had used the thing in a browser on this branch, and that's how you and any visitor judge it.

**What was cut**
Nothing deleted. The dashboard run list is folded, not removed.

**Skipped, needs the owner**
- Browser tests on GitHub. I can't push, so I can't see it go green there, and a red X on a public repo is worse than no check. Try it on a branch after merging.
- Everything still open from rounds 1 and 2: item matching for R14, step 33 part 2 ($3), reseed keeping the old logbook, the field and amount runs ($1), the network limit, the drift secret.

**Suggestions**
- Merge this branch. Three rounds are stacked on it and all of it is now tested end to end. Each further round makes it harder to review.
- This was the last useful break round. Round 1 found 20-odd holes, round 2 found 17, this one found 1, and it was wording. Next thing worth your time is the yes/no on item matching, then Stage 2.
- Add next, small: on a phone the dashboard's Customers and Orders tables are still about 60 rows of scrolling before the human desk. The same fold would fit: keep the totals, fold the tables.
- Add next, small: how many tries a visitor has left only shows inside the Inbox. One line under "The Inbox" on the front page would tell them before they open it.
- The cut list from rounds 1 and 2 still stands (20 `-partial` scorecards, prototypes/village if replaced, tests/sample.test.ts, a shorter README front page, the `break-*` test files folded into the part they test). Folding the dashboard list hides the partial runs on screen, but they still sit in evals/.
