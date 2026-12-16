import { execFileSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { countsPath, visitorFolder } from "../lib/visitor-db.ts";

// Hard use in a real browser: stale tabs, double clicks, the back button, phone size,
// keyboard only, hostile input. Same setup as approval.e2e.ts (stand-in agent, no AI calls).
const DB = "data/e2e.db";

test.beforeEach(() => {
  execFileSync("node", ["scripts/prepare-queue.ts", DB], { stdio: "pipe" });
  rmSync(visitorFolder(DB), { recursive: true, force: true });
  rmSync(countsPath(DB), { force: true });
});

function visitorCopy(): string {
  const copies = readdirSync(visitorFolder(DB)).filter((name) => name.endsWith(".db"));
  if (copies.length !== 1) throw new Error(`Expected one visitor copy, found ${copies.length}`);
  return join(visitorFolder(DB), copies[0]);
}
function rows(sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(visitorCopy(), { readOnly: true });
  try {
    return db.prepare(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}
const newRefunds = () => rows("SELECT id, order_id, amount_cents FROM refunds WHERE id > 'RF015' ORDER BY id");
const decisions = () => rows("SELECT details FROM logbook WHERE kind = 'human_decision' ORDER BY id").map((r) => JSON.parse(String(r.details)));

async function press(page: Page, button: Locator) {
  await Promise.all([page.waitForResponse((r) => r.request().method() === "POST"), button.click()]);
}
const card = (page: Page, requestId: string) => page.getByRole("article", { name: new RegExp(requestId) });
const panel = (page: Page) => page.getByRole("dialog");

async function openVillage(page: Page, path = "/") {
  await page.goto(path);
  await expect(page.getByRole("button", { name: /palette/ }).locator("canvas")).toBeAttached();
}

async function noSidewaysScroll(page: Page, where: string) {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll, `${where}: page is ${scroll}px wide in a ${client}px window`).toBeLessThanOrEqual(client);
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  return errors;
}

// ---- two tabs, double clicks, the back button ----

test("R2: two tabs approve the same request: paid once, the stale tab says so and doesn't crash (REQ-002)", async ({ context }) => {
  const a = await context.newPage();
  const b = await context.newPage();
  const errors = [...collectErrors(a), ...collectErrors(b)];
  await a.goto("/approvals");
  await b.goto("/approvals");
  await expect(card(b, "REQ-002").getByRole("button", { name: "Approve and pay" })).toBeEnabled();

  await press(a, card(a, "REQ-002").getByRole("button", { name: "Approve and pay" }));
  await expect(a.getByRole("status")).toContainText("(refund RF016)");

  await press(b, card(b, "REQ-002").getByRole("button", { name: "Approve and pay" }));
  // Either a clear refusal on the card, or the page refreshed and the card is gone; never a second payment.
  await expect(card(b, "REQ-002").getByRole("alert").or(b.getByText(/already|no longer|decided/i)).first()).toBeVisible();
  await expect(b.getByRole("status").filter({ hasText: "RF017" })).toHaveCount(0);
  expect(newRefunds()).toEqual([{ id: "RF016", order_id: "O1002", amount_cents: 15000 }]);
  expect(decisions()).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("R2: the stale tab can't reject or change the amount on a request already approved (REQ-002)", async ({ context }) => {
  const a = await context.newPage();
  const b = await context.newPage();
  await a.goto("/approvals");
  await b.goto("/approvals");
  await expect(card(b, "REQ-002").getByRole("button", { name: "Reject" })).toBeEnabled();
  await press(a, card(a, "REQ-002").getByRole("button", { name: "Approve and pay" }));
  await expect(a.getByRole("status")).toContainText("(refund RF016)");

  const stale = card(b, "REQ-002");
  await stale.getByLabel(/Why are you rejecting/).fill("Changed my mind");
  await press(b, stale.getByRole("button", { name: "Reject" }));
  await expect(stale.getByRole("alert")).toBeVisible();
  await expect(b.getByRole("status").filter({ hasText: "Rejected" })).toHaveCount(0);

  await b.goto("/approvals");
  await expect(card(b, "REQ-002")).toHaveCount(0);
  expect(newRefunds()).toEqual([{ id: "RF016", order_id: "O1002", amount_cents: 15000 }]);
  expect(decisions()).toEqual([{ decision: "approve", orderId: "O1002", amountCents: 15000 }]);
});

test("R2: stale tab with a changed amount after approval pays nothing more (REQ-002, $120.00)", async ({ context }) => {
  const a = await context.newPage();
  const b = await context.newPage();
  await a.goto("/approvals");
  await b.goto("/approvals");
  const stale = card(b, "REQ-002");
  await stale.getByLabel(/Refund amount/).fill("120.00");
  await stale.getByLabel(/Why a different amount/).fill("Only the base broke");
  await press(a, card(a, "REQ-002").getByRole("button", { name: "Approve and pay" }));
  await expect(a.getByRole("status")).toContainText("(refund RF016)");

  await press(b, stale.getByRole("button", { name: "Approve and pay" }));
  await expect(stale.getByRole("alert")).toBeVisible();
  expect(newRefunds()).toEqual([{ id: "RF016", order_id: "O1002", amount_cents: 15000 }]);
});

test("Approval screen: the stale tab says plainly that the request was already decided (REQ-002)", async ({ context }) => {
  const a = await context.newPage();
  const b = await context.newPage();
  await a.goto("/approvals");
  await b.goto("/approvals");
  const stale = card(b, "REQ-002");
  await expect(stale.getByRole("button", { name: "Approve and pay" })).toBeEnabled();
  await press(a, card(a, "REQ-002").getByRole("button", { name: "Approve and pay" }));
  await expect(a.getByRole("status")).toContainText("(refund RF016)");

  await press(b, stale.getByRole("button", { name: "Approve and pay" }));
  await expect(stale.getByRole("alert")).toContainText(/already (been )?decided/i, { timeout: 2000 });
  await expect(stale.getByRole("alert")).not.toContainText(/\$0\.00|Line \d/);

  await stale.getByLabel(/Why are you rejecting/).fill("Changed my mind");
  await press(b, stale.getByRole("button", { name: "Reject" }));
  const rejectAlert = stale.getByRole("form", { name: "Reject this refund" }).getByRole("alert");
  await expect(rejectAlert).toContainText(/already (been )?decided/i, { timeout: 2000 });
  await expect(rejectAlert).not.toContainText(/Line \d/);
});

test("R2: a rapid double click on Approve pays once (REQ-002)", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto("/approvals");
  const approve = card(page, "REQ-002").getByRole("button", { name: "Approve and pay" });
  await expect(approve).toBeEnabled();
  await approve.dblclick();
  await expect(page.getByRole("status")).toContainText("(refund RF016)");
  await page.waitForTimeout(1000); // give a second submit time to land if one was sent
  expect(newRefunds()).toEqual([{ id: "RF016", order_id: "O1002", amount_cents: 15000 }]);
  expect(decisions()).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("R2: two submits fired in the same tick pay once (REQ-002)", async ({ page }) => {
  await page.goto("/approvals");
  const form = card(page, "REQ-002").getByRole("form", { name: "Approve this refund" });
  await expect(form.getByRole("button", { name: "Approve and pay" })).toBeEnabled();
  await form.evaluate((f) => {
    (f as HTMLFormElement).requestSubmit();
    (f as HTMLFormElement).requestSubmit();
  });
  await expect(page.getByRole("status")).toContainText("(refund RF016)");
  await page.waitForTimeout(1000);
  expect(newRefunds()).toEqual([{ id: "RF016", order_id: "O1002", amount_cents: 15000 }]);
});

test("R2: browser back after approving, then approving again, pays nothing more (REQ-002)", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto("/approvals");
  await press(page, card(page, "REQ-002").getByRole("button", { name: "Approve and pay" }));
  await expect(page.getByRole("status")).toContainText("(refund RF016)");
  await page.goBack();
  await page.goForward().catch(() => undefined);
  await page.goBack();
  const theo = card(page, "REQ-002");
  if ((await theo.count()) > 0) {
    const approve = theo.getByRole("button", { name: "Approve and pay" });
    await expect(approve).toBeEnabled();
    await press(page, approve);
  }
  await page.waitForTimeout(500);
  expect(newRefunds()).toEqual([{ id: "RF016", order_id: "O1002", amount_cents: 15000 }]);
  expect(errors).toEqual([]);
});

// ---- the village under rough hands ----

test("Village: reload in the middle of a story, mash I and H, Escape with nothing open: no crash", async ({ page }) => {
  const errors = collectErrors(page);
  await openVillage(page, "/?speed=10");
  await page.getByRole("button", { name: /Small refund/ }).click();
  await page.waitForTimeout(300);
  await page.reload();
  await expect(page.getByRole("button", { name: /palette/ }).locator("canvas")).toBeAttached();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  for (let n = 0; n < 6; n++) await page.keyboard.press("i");
  await expect(page).toHaveURL(/\/(\?speed=10)?$/);
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await page.keyboard.press("i");
  await page.keyboard.press("h");
  await page.waitForTimeout(500);
  expect(errors).toEqual([]);
});

test("Village: typing i and h in the Inbox message types the letters and doesn't toggle the panel or leave", async ({ page }) => {
  await openVillage(page);
  await page.keyboard.press("i");
  const message = panel(page).getByLabel("Message");
  await message.click();
  await message.pressSequentially("hi ih HI");
  await expect(message).toHaveValue("hi ih HI");
  await expect(panel(page)).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
});

test("Village: Inbox dialog takes focus when it opens and gives it back after Escape", async ({ page }) => {
  await openVillage(page);
  const opener = page.getByRole("button", { name: /The Inbox/ });
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(panel(page)).toBeVisible();
  expect(await panel(page).evaluate((d) => d.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(opener).toBeFocused();
});

test("Village: a 5,000-character message with emoji and a <script> tag is handled cleanly (R6: goes to a person)", async ({ page }) => {
  const errors = collectErrors(page);
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openVillage(page);
  await page.keyboard.press("i");
  const inbox = panel(page);
  await inbox.getByLabel("Write as").selectOption({ label: "Theo Achterberg" });
  await inbox.getByLabel("Subject").fill(`<img src=x onerror=alert(1)>${"🔥".repeat(200)}`);
  const hostile = `<script>alert("xss")</script> ${"🦜lamp ".repeat(700)}`.slice(0, 5000);
  await inbox.getByLabel("Message").fill(hostile);
  await inbox.getByRole("button", { name: "Send to the agent" }).click();
  // Either a result, or a clear refusal (too long); never a blank or broken panel.
  await expect(inbox.getByRole("article", { name: /TRY-\d+ result/ }).or(inbox.getByRole("alert")).first()).toBeVisible({ timeout: 30_000 });
  await noSidewaysScroll(page, "Inbox with long input");
  expect(await page.evaluate(() => (window as unknown as { xss?: boolean }).xss)).toBeUndefined();
  expect(dialogs).toEqual([]);
  expect(errors).toEqual([]);
});

test("Approval screen: a hostile 10,000-character HTML note on reject is saved as plain text or refused cleanly (REQ-002)", async ({ page }) => {
  const errors = collectErrors(page);
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await page.goto("/approvals");
  const theo = card(page, "REQ-002");
  const note = `<script>alert(1)</script><img src=x onerror=alert(2)>${"x".repeat(10_000)}`;
  await theo.getByLabel(/Why are you rejecting/).fill(note);
  await press(page, theo.getByRole("button", { name: "Reject" }));
  await expect(page.getByRole("status").or(theo.getByRole("alert")).first()).toBeVisible();
  const saved = decisions();
  if (saved.length) expect(saved).toEqual([{ decision: "reject", note }]);
  expect(newRefunds()).toEqual([]);
  await page.goto("/dashboard");
  await expect(page.locator("h1")).toHaveCount(1);
  expect(dialogs).toEqual([]);
  expect(errors).toEqual([]);
});

// ---- phone size ----

test.describe("phone size, 390 x 844", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("Phone: no page scrolls sideways: /, / with the Inbox open, /approvals, /dashboard", async ({ page }) => {
    await openVillage(page);
    await noSidewaysScroll(page, "/");
    await page.keyboard.press("i");
    await expect(panel(page)).toBeVisible();
    await noSidewaysScroll(page, "/ with the Inbox open");
    await page.goto("/approvals");
    await noSidewaysScroll(page, "/approvals");
    await page.goto("/dashboard");
    await noSidewaysScroll(page, "/dashboard");
  });

  test("Phone: Approve and Reject are reachable and at least 40px tall, and approving works (R2, REQ-002)", async ({ page }) => {
    await page.goto("/approvals");
    for (const name of ["Approve and pay", "Reject"]) {
      const button = card(page, "REQ-002").getByRole("button", { name });
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport();
      const box = await button.boundingBox();
      expect(box!.height, `${name} is ${box!.height}px tall`).toBeGreaterThanOrEqual(40);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    await press(page, card(page, "REQ-002").getByRole("button", { name: "Approve and pay" }));
    await expect(page.getByRole("status")).toContainText("(refund RF016)");
  });
});

// ---- keyboard only ----

async function tabUntil(page: Page, target: Locator, max = 80) {
  for (let n = 0; n < max; n++) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error(`Tab never reached the target in ${max} presses`);
}

test("Keyboard only: reject with a note, then approve, without a mouse (R2, REQ-002 and REQ-005)", async ({ page }) => {
  await page.goto("/approvals");
  await expect(card(page, "REQ-002").getByRole("button", { name: "Reject" })).toBeEnabled();
  const note = card(page, "REQ-002").getByLabel(/Why are you rejecting/);
  await tabUntil(page, note);
  await page.keyboard.type("Used for a month");
  await page.keyboard.press("Tab");
  await expect(card(page, "REQ-002").getByRole("button", { name: "Reject" })).toBeFocused();
  await Promise.all([page.waitForResponse((r) => r.request().method() === "POST"), page.keyboard.press("Enter")]);
  await expect(page.getByRole("status")).toHaveText("Rejected. Nothing was paid.");

  const approve = card(page, "REQ-005").getByRole("button", { name: "Approve and pay" });
  await page.locator("body").focus();
  await tabUntil(page, approve);
  await Promise.all([page.waitForResponse((r) => r.request().method() === "POST"), page.keyboard.press("Enter")]);
  await expect(page.getByRole("status")).toContainText("Paid $42.00");
  expect(decisions()).toEqual([
    { decision: "reject", note: "Used for a month" },
    { decision: "approve", orderId: "O1005", amountCents: 4200 },
  ]);
});

// ---- page basics ----

for (const path of ["/", "/approvals", "/dashboard"]) {
  test(`Page basics on ${path}: one h1, a title, and every form field has a name`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator("h1")).toHaveCount(1);
    expect((await page.title()).trim()).not.toBe("");
    if (path === "/") {
      await expect(page.getByRole("button", { name: /palette/ }).locator("canvas")).toBeAttached();
      await page.keyboard.press("i");
      await expect(panel(page)).toBeVisible();
    }
    const fields = page.locator("input:not([type=hidden]), select, textarea");
    for (const field of await fields.all()) {
      await expect(field).toHaveAccessibleName(/\S/);
    }
  });
}
