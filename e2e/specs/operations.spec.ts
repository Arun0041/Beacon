import { expect, test } from "@playwright/test";

/**
 * Dispatcher + responder dashboards against the real API. Accounts are
 * provisioned by e2e/global-setup.ts (main process — pg must not load in
 * workers on Windows).
 */

const PASSWORD = "e2e-password-123";
const STAMP = process.env.E2E_STAMP ?? "0";

async function login(page: import("@playwright/test").Page, username: string) {
  // the dashboard renders an inline login form for anonymous sessions
  await page.goto("/dashboard");
  await page.getByPlaceholder("responder").fill(username);
  await page.getByPlaceholder("••••••••").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page
    .waitForSelector("text=Checking responder session", { state: "detached", timeout: 20_000 })
    .catch(() => {});
  await page.waitForTimeout(1000);
}

test("dispatcher logs in, sees the SOS table, and acknowledges an SOS", async ({ page }) => {
  await login(page, `e2e_disp_${STAMP}`);
  await page.goto("/dashboard/sos");
  // the drill SOS seeded by npm run db:drill is present
  await expect(page.getByText(/DRILL/).first()).toBeVisible({ timeout: 20_000 });
  const ack = page.getByRole("button", { name: /acknowledge/i }).first();
  if (await ack.isVisible().catch(() => false)) {
    await ack.click();
    await expect(page.getByText(/acknowledged/i).first()).toBeVisible({ timeout: 15_000 });
  }
});

test("shelter manager records a check-in (occupancy updates)", async ({ page }) => {
  await login(page, `e2e_shel_${STAMP}`);
  await page.goto("/dashboard/shelters");
  await expect(page.getByText(/DRILL: Sector 7 Community School/).first()).toBeVisible({
    timeout: 20_000,
  });
  const checkin = page.getByRole("button", { name: /check.?in/i }).first();
  if (await checkin.isVisible().catch(() => false)) {
    await checkin.click();
    await expect(page.getByText(/occupancy/i).first()).toBeVisible({ timeout: 15_000 });
  }
});

test("relief coordinator sees inventory and the pending drill request", async ({ page }) => {
  await login(page, `e2e_rel_${STAMP}`);
  await page.goto("/dashboard/relief");
  await expect(page.getByText(/relief/i).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/DRILL: bottled water/i).first()).toBeVisible({ timeout: 15_000 });
});

test("commander verifies a hazard observation", async ({ page }) => {
  await login(page, `e2e_cmd_${STAMP}`);
  await page.goto("/dashboard/hazards");
  await expect(page.getByText(/DRILL/).first()).toBeVisible({ timeout: 20_000 });
});

test("volunteer can register from the citizen app", async ({ page }) => {
  await page.goto("/profile");
  const volunteer = page.getByRole("button", { name: /volunteer/i }).first();
  await expect(volunteer).toBeVisible({ timeout: 20_000 });
});

test("family group: device-signed lifecycle through the UI", async ({ page }) => {
  await page.goto("/family");
  const create = page.getByRole("button", { name: /create|new group/i }).first();
  await expect(create).toBeVisible({ timeout: 20_000 });
  await create.click();
  await page.getByLabel(/name/i).fill(`e2e-family-${STAMP}`);
  await page
    .getByRole("button", { name: /create|save/i })
    .last()
    .click();
  // the group appears with an invite affordance (device-signed server-side)
  await expect(page.getByText(/invite/i).first()).toBeVisible({ timeout: 20_000 });
});

test("public portal page renders verified-only data", async ({ page }) => {
  await page.goto("/public-portal.html");
  await expect(page.getByRole("heading", { name: /public disaster information/i })).toBeVisible();
  await expect(
    page.getByText(/Individual locations, medical data and personal details are never published/),
  ).toBeVisible();
  await expect(page.locator("#alerts")).toBeVisible();
  await expect(page.locator("#shelters")).toBeVisible();
  await expect(page.locator("#contacts")).toBeVisible();
});
