import { test, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";

const at = "2026-12-26T14:10:00.000Z";
const command = {
  id: "commands:11111111-1111-4111-8111-111111111111",
  source: "commands",
  code: "evaluate",
  message: "SOLARMAN HTTP request failed or timed out",
  severity: "warning",
  active: false,
  occurredAt: at,
  lastSeenAt: at,
  resolvedAt: null,
  device: "test-inverter",
  executionId: "11111111-1111-4111-8111-111111111111",
};
const alert = {
  ...command,
  id: "alerts:22222222-2222-4222-8222-222222222222",
  source: "alerts",
  code: "telemetry_stale",
  message: null,
  severity: "warning",
  active: true,
  executionId: null,
};
const provider = {
  checkedAt: at,
  from: "2026-10-03T14:10:00.000Z",
  through: at,
  total: 1,
  limited: false,
  items: [
    {
      id: "7",
      name: "GridUnderVoltFault",
      code: "5",
      level: 2,
      lastTriggeredAt: at,
    },
  ],
};

async function signIn(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email address").fill(process.env.E2E_EMAIL!);
  await page
    .getByLabel("Password", { exact: true })
    .fill(process.env.E2E_PASSWORD!);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", {
      name: "Your energy, at a glance.",
      exact: true,
    }),
  ).toBeVisible();
}

test("error history filters and paginates saved records and reads provider alarms only on demand", async ({
  page,
}) => {
  let providerReads = 0;
  await page.route("**/api/error-history**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/provider")) {
      providerReads++;
      await route.fulfill({ json: provider });
      return;
    }
    const empty =
      url.searchParams.get("filter") === "active" &&
      url.searchParams.get("source") === "commands";
    await route.fulfill({
      json: {
        items: empty
          ? []
          : url.searchParams.has("cursor")
            ? [{ ...command, id: "commands:older" }]
            : [alert, command],
        total: empty ? 0 : 32,
        nextCursor:
          empty || url.searchParams.has("cursor") ? null : "older-page",
        summary: {
          total: 32,
          active: 1,
          critical: 0,
          history: 31,
          firstAt: at,
          lastAt: at,
        },
        monitor: { state: "current", checkedAt: at },
        provider: null,
      },
    });
  });
  await signIn(page);
  await page.goto("/errors");
  await expect(
    page.getByRole("heading", { name: "Errors and history", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Errors", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  expect(providerReads).toBe(0);
  const entry = page
    .locator(".error-history-entry")
    .filter({ hasText: "SOLARMAN HTTP request failed or timed out" });
  await expect(entry.locator(".badge")).toHaveText("Historical record");
  await entry.locator("summary").click();
  await expect(entry.getByText("evaluate", { exact: true })).toBeVisible();
  await expect(
    entry.getByRole("link", { name: "Open command details" }),
  ).toHaveAttribute("href", `/activity/${command.executionId}`);
  await page
    .getByRole("button", { name: "Older records", exact: true })
    .click();
  await expect(page).toHaveURL(/cursor=older-page/);
  await expect(page.locator(".error-history-entry")).toHaveCount(1);
  await page.getByRole("button", { name: "Newest records" }).click();
  await page
    .getByRole("combobox", { name: "Show errors", exact: true })
    .selectOption("active");
  await page
    .getByRole("combobox", { name: "Error source", exact: true })
    .selectOption("commands");
  await expect(
    page.getByRole("heading", {
      name: "No active conditions match these filters",
    }),
  ).toBeVisible();
  await page.getByLabel("Search messages or diagnostic codes").fill("timeout");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().includes("/api/error-history?") &&
        response.url().includes("search=timeout"),
    ),
    page.getByRole("button", { name: "Search records", exact: true }).click(),
  ]);
  await expect(page).toHaveURL(/search=timeout/);
  await page.goBack();
  await expect(page).not.toHaveURL(/search=timeout/);
  await expect(
    page.getByLabel("Search messages or diagnostic codes"),
  ).toHaveValue("");
  await page.getByRole("button", { name: "Read inverter alarm codes" }).click();
  await expect(
    page.getByText("GridUnderVoltFault", { exact: true }),
  ).toBeVisible();
  expect(providerReads).toBe(1);
  await expect(
    page.getByText("This separate provider feed covers the last 12 weeks", {
      exact: false,
    }),
  ).toBeVisible();
});

test("error history keeps usable spacing and stays inside phone and desktop viewports in both languages", async ({
  page,
}) => {
  await page.route("**/api/error-history**", (route) =>
    route.fulfill({
      json: {
        items: [alert, command],
        total: 2,
        nextCursor: null,
        summary: {
          total: 2,
          active: 1,
          critical: 0,
          history: 1,
          firstAt: at,
          lastAt: at,
        },
        monitor: { state: "current", checkedAt: at },
        provider,
      },
    }),
  );
  await signIn(page);
  await page.goto("/errors");
  await mkdir("test-results/error-history", { recursive: true });
  for (const language of ["en", "bg"]) {
    await page.locator(".language-switch select").selectOption(language);
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await expect(page.locator(".error-history-entry")).toHaveCount(2);
      await page
        .locator(".error-history-entry")
        .last()
        .locator("summary")
        .click();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      const bounds = await page.locator(".error-history-filters").boundingBox();
      const search = await page.locator('input[type="search"]').boundingBox();
      expect(
        bounds &&
          search &&
          search.x >= bounds.x &&
          search.x + search.width <= bounds.x + bounds.width + 1,
      ).toBe(true);
      await page.evaluate(() => window.scrollTo(0, 0));
      if (width !== 320)
        await page.screenshot({
          path: `test-results/error-history/errors-${language}-${width}.png`,
          fullPage: true,
        });
    }
  }
});

test("error history reports saved-history and provider failures without inventing an empty success", async ({
  page,
}) => {
  await page.route("**/api/error-history**", (route) =>
    route.fulfill({
      status: 503,
      json: { error: "The request could not be completed." },
    }),
  );
  await signIn(page);
  await page.goto("/errors");
  await expect(page.locator(".notice.danger")).toHaveText(
    "The request could not be completed.",
  );
  await expect(page.locator(".error-history-empty")).toHaveCount(0);
  await page.unroute("**/api/error-history**");
  await page.route("**/api/error-history**", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 503,
          json: { error: "SOLARMAN HTTP request failed or timed out" },
        })
      : route.fulfill({
          json: {
            items: [],
            total: 0,
            nextCursor: null,
            summary: {
              total: 0,
              active: 0,
              critical: 0,
              history: 0,
              firstAt: null,
              lastAt: null,
            },
            monitor: { state: "current", checkedAt: at },
            provider: null,
          },
        }),
  );
  await page.getByRole("button", { name: "Refresh records" }).click();
  await expect(
    page.getByRole("heading", { name: "No error records match these filters" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Read inverter alarm codes" }).click();
  await expect(page.locator(".notice.danger")).toHaveText(
    "SOLARMAN HTTP request failed or timed out",
  );
});
