# Approval Desk

A refund agent demo. AI reads the customer's email and suggests a refund. 14 rules in code decide if it gets paid, blocked or sent to a person.

All shop data, customers and messages are invented.

**Try it: [approval-desk-g3lz.onrender.com](https://approval-desk-g3lz.onrender.com)** (free host, the first load can take a minute)

![The village: the robot carries each request from the Inbox past the gate, and big refunds wait at the human desk](docs/demo/village.png)

## How it works

```
customer email → agent (AI) → form → gate (plain code) → paid / sent to a person / blocked
```

- The AI only fills in a form. It can't change any data.
- The gate has no AI in it. Rules: [docs/RULES.md](docs/RULES.md)
- Refunds over $100 go to a person.
- If the AI is down or unsure, the request goes to a person.
- Every step is logged before it happens.

![The approval screen](docs/demo/approvals.png)

## Testing

- 304 test cases, most written by other AIs to get wrong refunds paid.
- With all 14 rules, 1 wrong refund got through in 912 answers: an email that named its second order only by the item.
- Results by test set: [EVALS.md](EVALS.md#results-by-test-set). Every run: [evals/](evals/)

## Run it

Needs Node 24+ and a Claude API key.

```bash
git clone https://github.com/keanii2022/approval-desk.git
cd approval-desk
npm install
cp .env.example .env    # then put your key after ANTHROPIC_API_KEY=
npm run seed
npm run dev
```

Then open http://localhost:3000.

- `npm test` runs the tests, no AI.
- `npm run evals` scores the agent on the 60 practice cases, about $2.
- `npm run trace` prints tokens, cost and time per request.

## Built with

TypeScript, Next.js, SQLite, Vitest, Playwright, Claude API.

[Architecture](docs/ARCHITECTURE.md) · [Decisions](DECISIONS.md)
