import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

// Every visitor gets a private sandbox. A cookie holds a random visitor ID, and
// each tried request is owned by the visitor who typed it. Seeded REQ- requests
// belong to no one, so everyone sees them and local demos keep working.
//
// Ownership lives in its own table (created here if missing) so the seed schema
// stays as it is. The spending limits count tries in a separate table, try_counts,
// which the app keeps in one file shared by every visitor's copy of the shop
// (lib/visitor-db.ts). Both record the real UTC time of the try: the inbox date is
// the invented shop's calendar, which can't be used for spending limits.

export const VISITOR_COOKIE = "visitor";
export const VISITOR_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function newVisitorId(): string {
  return randomUUID();
}

// A cookie value is only trusted if it looks like an ID this app made.
export function readVisitorId(value: string | undefined): string | null {
  return value !== undefined && UUID.test(value) ? value : null;
}

export function ensureVisitorTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS try_owners (
    request_id TEXT PRIMARY KEY,
    visitor_id TEXT NOT NULL,
    tried_at TEXT NOT NULL
  )`);
}

export function recordTry(db: DatabaseSync, requestId: string, visitorId: string, triedAt: string): void {
  ensureVisitorTable(db);
  db.prepare("INSERT INTO try_owners (request_id, visitor_id, tried_at) VALUES (?, ?, ?)").run(requestId, visitorId, triedAt);
}

// Tried requests start with TRY-. Anything else is the shop's own and everyone sees it.
// A tried request with no owner on record is no one's, so no one sees it.
export function canSeeRequest(db: DatabaseSync, requestId: string, visitorId: string | null): boolean {
  if (!requestId.startsWith("TRY-")) return true;
  if (visitorId === null) return false;
  ensureVisitorTable(db);
  return Boolean(db.prepare("SELECT 1 FROM try_owners WHERE request_id = ? AND visitor_id = ?").get(requestId, visitorId));
}

/** networkHourly: tries per network address (IP) per hour, so clearing cookies can't use up the day. Defaults to 10. */
export type TryLimits = { enabled?: boolean; daily: number; visitorHourly: number; networkHourly?: number };

function limitFromEnv(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

export function tryLimits(env: Record<string, string | undefined> = process.env): TryLimits {
  return {
    // TRY_ENABLED=off is the owner's off switch for the live agent, no redeploy of code needed.
    enabled: !["off", "false", "0", "no"].includes((env.TRY_ENABLED ?? "").trim().toLowerCase()),
    daily: limitFromEnv(env.TRY_DAILY_LIMIT, 20),
    visitorHourly: limitFromEnv(env.TRY_VISITOR_HOURLY_LIMIT, 5),
    networkHourly: limitFromEnv(env.TRY_NETWORK_HOURLY_LIMIT, NETWORK_HOURLY_DEFAULT),
  };
}

export const SWITCHED_OFF_WORDS = "The live agent is switched off right now. The stories in the village still play.";
export const DAILY_LIMIT_WORDS = "The agent is done for today, come back tomorrow.";
export const HOURLY_LIMIT_WORDS = "That's all your tries for this hour. Come back in a bit.";
export const NETWORK_LIMIT_WORDS = "That's all the tries from your network for this hour. Come back in a bit.";
const NETWORK_HOURLY_DEFAULT = 10;

// The visitor's network address, from the host's forwarding header, kept only as a short
// one-way hash: enough to count tries, never the address itself. No header (local runs): null.
export function networkKey(forwardedFor: string | null | undefined): string | null {
  const ip = (forwardedFor ?? "").split(",")[0]?.trim();
  return ip ? createHash("sha256").update(`approval-desk:${ip}`).digest("hex").slice(0, 16) : null;
}

function ensureCountTable(counts: DatabaseSync): void {
  counts.exec("CREATE TABLE IF NOT EXISTS try_counts (visitor_id TEXT NOT NULL, tried_at TEXT NOT NULL, network TEXT)");
  // A counts file made before the network limit has no network column yet.
  const columns = counts.prepare("PRAGMA table_info(try_counts)").all() as { name: string }[];
  if (!columns.some((c) => c.name === "network")) counts.exec("ALTER TABLE try_counts ADD COLUMN network TEXT");
}

export function countTry(counts: DatabaseSync, visitorId: string, triedAt: string, network: string | null = null): void {
  ensureCountTable(counts);
  counts.prepare("INSERT INTO try_counts (visitor_id, tried_at, network) VALUES (?, ?, ?)").run(visitorId, triedAt, network);
}

function networkTriesThisHour(db: DatabaseSync, network: string, now: string): number {
  const hourAgo = new Date(Date.parse(now) - 60 * 60 * 1000).toISOString().slice(0, 19) + "Z";
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM try_counts WHERE network = ? AND tried_at > ?").get(network, hourAgo) as { n: number };
  return n;
}

function triedCounts(db: DatabaseSync, visitorId: string | null, now: string): { today: number; thisHour: number } {
  ensureCountTable(db);
  const { n: today } = db.prepare("SELECT COUNT(*) AS n FROM try_counts WHERE substr(tried_at, 1, 10) = ?").get(now.slice(0, 10)) as { n: number };
  if (visitorId === null) return { today, thisHour: 0 };
  const hourAgo = new Date(Date.parse(now) - 60 * 60 * 1000).toISOString().slice(0, 19) + "Z";
  const { n: thisHour } = db
    .prepare("SELECT COUNT(*) AS n FROM try_counts WHERE visitor_id = ? AND tried_at > ?")
    .get(visitorId, hourAgo) as { n: number };
  return { today, thisHour };
}

// Says in plain words why one more try isn't allowed right now, or null if it is.
// "A day" is the UTC calendar day; "an hour" is the last 60 minutes.
export function spendingProblem(
  db: DatabaseSync,
  visitorId: string,
  now: string,
  limits: TryLimits = tryLimits(),
  network: string | null = null,
): string | null {
  if (limits.enabled === false) return SWITCHED_OFF_WORDS;
  const tried = triedCounts(db, visitorId, now);
  if (tried.today >= limits.daily) return DAILY_LIMIT_WORDS;
  if (tried.thisHour >= limits.visitorHourly) return HOURLY_LIMIT_WORDS;
  if (network !== null && networkTriesThisHour(db, network, now) >= (limits.networkHourly ?? NETWORK_HOURLY_DEFAULT)) return NETWORK_LIMIT_WORDS;
  return null;
}

// How many more tries this visitor gets right now: the smaller of what's left today (for
// everyone) and what's left of their hour. A visitor with no cookie yet has a full hour.
export function triesLeft(db: DatabaseSync, visitorId: string | null, now: string, limits: TryLimits = tryLimits()): number {
  if (limits.enabled === false) return 0;
  const tried = triedCounts(db, visitorId, now);
  return Math.max(0, Math.min(limits.daily - tried.today, limits.visitorHourly - tried.thisHour));
}
