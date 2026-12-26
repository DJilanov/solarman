import test from "node:test";
import assert from "node:assert/strict";
import {
  errorHistoryOptions,
  errorHistoryMessage,
  ProviderErrorHistory,
} from "../src/error-history.mjs";

test("error history bounds filters and cursors and hides unrecognised diagnostic text", () => {
  const options = errorHistoryOptions(
    new URLSearchParams(
      "source=commands&filter=history&days=30&search=timeout",
    ),
  );
  assert.equal(options.days, 30);
  assert.equal(options.source, "commands");
  const at = "2026-12-26T14:10:00.000037Z";
  const cursor = Buffer.from(
    JSON.stringify({ at, id: "commands:11111111-1111-4111-8111-111111111111" }),
  ).toString("base64url");
  assert.equal(
    errorHistoryOptions(new URLSearchParams({ cursor })).cursor.at,
    at,
  );
  for (const invalid of [
    "source=tenants",
    "filter=failed",
    "days=0",
    "severity=secret",
    "cursor=invalid",
    `search=${"a".repeat(121)}`,
  ])
    assert.throws(
      () => errorHistoryOptions(new URLSearchParams(invalid)),
      (error) => error.status === 400,
    );
  assert.equal(
    errorHistoryMessage("SOLARMAN rejected request (code 3501004)"),
    "SOLARMAN rejected request (code 3501004)",
  );
  assert.equal(
    errorHistoryMessage(
      "SOLARMAN HTTP request failed or timed out; scheduled AC permission off could not be confirmed",
    ),
    "SOLARMAN HTTP request failed or timed out; scheduled AC permission off could not be confirmed",
  );
  const hidden = errorHistoryMessage(
    "password=private-value appSecret=very-private-value",
  );
  assert.equal(hidden.includes("private-value"), false);
});

test("provider alarm history coalesces requests, scopes its cache, validates replies and stops after account changes", async () => {
  const updated = new Date(),
    account = { id: "account-a", device_sn: "device-a", updated_at: updated };
  const pool = { query: async () => ({ rows: [account] }) };
  const history = new ProviderErrorHistory(pool);
  let calls = 0;
  const runtime = {
    tenantId: "tenant-a",
    account: { ...account },
    device: "device-a",
    lifecycle: "active",
    ready: true,
    client: {
      api: async (path, body) => {
        calls++;
        assert.equal(path, "/device/v1.0/alertList");
        assert.equal(body.deviceSn, "device-a");
        return {
          deviceSn: "device-a",
          total: 1,
          alertList: [
            {
              alertId: 7,
              alertName: "GridUnderVoltFault",
              alertTime: Math.floor(Date.now() / 1000),
              level: 2,
              code: "5",
            },
          ],
        };
      },
    },
  };
  const [a, b] = await Promise.all([
    history.refresh(runtime),
    history.refresh(runtime),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  assert.equal(a.items[0].name, "GridUnderVoltFault");
  await history.refresh(runtime);
  assert.equal(calls, 1);
  assert.equal(history.status({ ...runtime, tenantId: "tenant-b" }), null);
  assert.equal(history.status({ ...runtime, device: "device-b" }), null);
  account.updated_at = new Date(updated.getTime() + 1000);
  await assert.rejects(
    history.refresh(runtime),
    (error) => error.status === 409,
  );
});

test("malformed provider alarm replies stay unavailable and repeated failures are rate limited", async () => {
  const account = {
    id: "account-a",
    device_sn: "device-a",
    updated_at: new Date(),
  };
  const history = new ProviderErrorHistory({
    query: async () => ({ rows: [account] }),
  });
  let calls = 0;
  const runtime = {
    tenantId: "tenant-a",
    account,
    device: "device-a",
    lifecycle: "active",
    ready: true,
    client: {
      api: async () => {
        calls++;
        return { deviceSn: "different-device", total: 0, alertList: [] };
      },
    },
  };
  await assert.rejects(
    history.refresh(runtime),
    (error) => error.status === 503,
  );
  assert.equal(history.status(runtime), null);
  await assert.rejects(
    history.refresh(runtime),
    (error) => error.status === 429,
  );
  assert.equal(calls, 1);
});

test("provider alarm history bounds pagination to two reads and labels incomplete results", async () => {
  const account = {
    id: "account-a",
    device_sn: "device-a",
    updated_at: new Date(),
  };
  const history = new ProviderErrorHistory({
      query: async () => ({ rows: [account] }),
    }),
    pages = [];
  const runtime = {
    tenantId: "tenant-a",
    account,
    device: "device-a",
    lifecycle: "active",
    ready: true,
    client: {
      api: async (_path, body) => {
        pages.push(body.page);
        assert.equal(body.size, 100);
        assert.equal(body.endTimestamp - body.startTimestamp, 84 * 86400);
        return {
          deviceSn: "device-a",
          total: 250,
          alertList: Array.from({ length: 100 }, (_, index) => ({
            alertId: (body.page - 1) * 100 + index,
            alertName: "GridUnderVoltFault",
            alertTime: body.endTimestamp - index,
            level: 2,
            code: "5",
          })),
        };
      },
    },
  };
  const result = await history.refresh(runtime);
  assert.deepEqual(pages, [1, 2]);
  assert.equal(result.items.length, 200);
  assert.equal(result.total, 250);
  assert.equal(result.limited, true);
});

test("duplicate provider fault codes retain their newest trigger regardless of response order", async () => {
  const account = {
    id: "account-a",
    device_sn: "device-a",
    updated_at: new Date(),
  };
  const history = new ProviderErrorHistory({
    query: async () => ({ rows: [account] }),
  });
  const now = Math.floor(Date.now() / 1000);
  const alarm = {
    alertId: 7,
    alertName: "GridUnderVoltFault",
    level: 2,
    code: "5",
  };
  const runtime = {
    tenantId: "tenant-a",
    account,
    device: "device-a",
    lifecycle: "active",
    ready: true,
    client: {
      api: async () => ({
        deviceSn: "device-a",
        total: 2,
        alertList: [
          { ...alarm, alertTime: now },
          { ...alarm, alertTime: now - 86400 },
        ],
      }),
    },
  };
  const result = await history.refresh(runtime);
  assert.equal(result.items.length, 1);
  assert.equal(
    result.items[0].lastTriggeredAt,
    new Date(now * 1000).toISOString(),
  );
  assert.equal(result.limited, false);
});
