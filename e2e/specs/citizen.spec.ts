import { expect, test } from "@playwright/test";

/**
 * Citizen flow: onboarding → SOS hold-to-fire → delivery evidence →
 * safe check-in. Uses the real built bundle against the live API.
 */

const NAME = `E2E Citizen ${Date.now()}`;

async function onboard(page: import("@playwright/test").Page) {
  await page.goto("/");
  const nameInput = page.getByPlaceholder("e.g. Amar").first();
  if (await nameInput.isVisible().catch(() => false)) {
    await nameInput.fill(NAME);
    const boxes = page.getByRole("checkbox");
    const count = await boxes.count();
    for (let i = 0; i < count; i++) await boxes.nth(i).check();
    await page.getByRole("button", { name: "Join the mesh" }).click();
    // onboarding completes into the field home
    await expect(page.locator("button.sos-hold")).toBeVisible({ timeout: 20_000 });
  }
}

test("citizen can onboard, create an SOS by holding, and see delivery evidence", async ({
  page,
}) => {
  await onboard(page);
  const hold = page.locator("button.sos-hold");
  await expect(hold).toBeVisible({ timeout: 20_000 });

  // HOLD_MS is 1500 ms — press for 1700 ms to complete the hold
  const box = (await hold.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(1700);
  await page.mouse.up();

  // the active-SOS sheet opens with honest delivery evidence
  await expect(page.getByText("Emergency SOS active")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[aria-label="Delivery: Saved"]').first()).toBeVisible();
});

test("citizen can send a safe check-in and see it acknowledged locally", async ({ page }) => {
  await onboard(page);
  const checkin = page.getByRole("button", { name: "Mark safe" });
  await expect(checkin).toBeVisible({ timeout: 20_000 });
  await checkin.click();
  // the activity feed renders "<name> is safe" from the check-in evidence
  await expect(page.getByText(`${NAME} is safe`)).toBeVisible({ timeout: 15_000 });
});
