// agent-hub's door: takes one decision the owner made at the hub's desk and prints
// one JSON line, {"accepted": true|false, "reason": "..."}.
// Usage: npm run hub:decide -- '{"requestId":"REQ-002","choice":"approve"}'
//        npm run hub:decide -- '{"requestId":"REQ-005","choice":"reject","note":"Too late."}'
// Reads and writes APPROVAL_DESK_DB when it is set, otherwise data/approval-desk.db.
// A printed answer, yes or no, exits 0. Anything else exits 1, and the hub treats
// that as the door being down.
import { existsSync } from "node:fs";
import { DB_PATH, openDatabase } from "../lib/db.ts";
import { decideForHub, type HubAnswer } from "../lib/hub-door.ts";

function fail(reason: string): never {
  const answer: HubAnswer = { accepted: false, reason };
  console.log(JSON.stringify(answer));
  process.exit(1);
}

const path = process.env.APPROVAL_DESK_DB ?? DB_PATH;
// Opening a missing file would quietly create an empty database.
if (!existsSync(path)) fail(`approval-desk has no database at ${path}. Run npm run seed first.`);

let sent: unknown;
try {
  sent = JSON.parse(process.argv[2] ?? "");
} catch {
  const answer: HubAnswer = { accepted: false, reason: "The decision must be one JSON argument" };
  console.log(JSON.stringify(answer));
  process.exit(0);
}

const db = openDatabase(path);
try {
  console.log(JSON.stringify(decideForHub(db, sent)));
} catch (error) {
  fail(`approval-desk couldn't take the decision: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  db.close();
}
