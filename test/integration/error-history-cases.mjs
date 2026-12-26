import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { errorHistory, errorHistoryOptions } from "../../src/error-history.mjs";

/** @param {object} context @returns {void} */
export function registerErrorHistoryIntegration({
  getPool,
  getHub,
  getAlpha,
  getBeta,
  getIds,
  fetchApi,
  controlFixture,
}) {
  test("error history includes durable observation, write, notification and energy failures without returning their private payloads", async () => {
    const client = await getPool().connect(),
      owner = getIds().alpha;
    const id = Object.fromEntries(
      [
        "write",
        "verified",
        "observation",
        "insight",
        "channel",
        "notification",
        "attempt",
        "forecast",
        "night",
        "outage",
      ].map((name) => [name, randomUUID()]),
    );
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO device_control_state(tenant_id,account_id,device,state) VALUES($1,$2,$3,'clear') ON CONFLICT DO NOTHING",
        [owner.tenant, owner.account, owner.device],
      );
      await client.query(
        "INSERT INTO inverter_write_intents(id,tenant_id,account_id,device,operation,address,register_values,status) VALUES($1,$2,$3,$4,'disable',206,'[0,0]','uncertain'),($5,$2,$3,$4,'disable',206,'[0,0]','verified')",
        [id.write, owner.tenant, owner.account, owner.device, id.verified],
      );
      await client.query(
        "INSERT INTO policy_observation_runs(id,tenant_id,account_id,device,binding,identity,verification,cursor_id,progress,state,failed_at,ended_at) VALUES($1,$2,$3,$4,$5,'{}','{}',0,'{}','stopped',clock_timestamp(),clock_timestamp())",
        [
          id.observation,
          owner.tenant,
          owner.account,
          owner.device,
          "f".repeat(64),
        ],
      );
      await client.query(
        "INSERT INTO energy_insights(id,tenant_id,account_id,device,binding,kind,evidence,first_seen_at,last_seen_at) VALUES($1,$2,$3,$4,$5,'solar-low','{\"private\":\"secret-sentinel\"}',clock_timestamp(),clock_timestamp())",
        [id.insight, owner.tenant, owner.account, owner.device, "f".repeat(64)],
      );
      await client.query(
        "INSERT INTO notification_channels(id,tenant_id,user_id,kind,chat_id,endpoint_hash,language) VALUES($1,$2,$3,'webpush','private-destination',$4,'en')",
        [id.channel, owner.tenant, owner.user, "f".repeat(64)],
      );
      await client.query(
        "INSERT INTO notification_outbox(id,tenant_id,channel_id,channel_revision,event_key,kind,payload,state,last_code) VALUES($1,$2,$3,1,'error-history-fixture','test','{\"text\":\"secret-sentinel\",\"title\":\"private\"}','unconfirmed','delivery-unconfirmed')",
        [id.notification, owner.tenant, id.channel],
      );
      await client.query(
        "INSERT INTO energy_forecasts(id,tenant_id,site_hash,fetched_at,expires_at,payload) VALUES($1,$2,'fixture',clock_timestamp(),clock_timestamp()+interval '1 hour','{}')",
        [id.forecast, owner.tenant],
      );
      await client.query(
        "INSERT INTO energy_plans(id,tenant_id,account_id,device,forecast_id,settings_revision,profile_hash,profile,demand,reading,prediction,state,starts_at,ends_at,code) VALUES($1,$2,$3,$4,$5,1,'fixture','{}','{}','{}','{}','failed',clock_timestamp(),clock_timestamp()+interval '1 hour','waiting-provider')",
        [id.night, owner.tenant, owner.account, owner.device, id.forecast],
      );
      await client.query(
        "INSERT INTO outage_preparations(id,tenant_id,account_id,device,binding,mapping,target_soc,state,command_epoch,last_error) VALUES($1,$2,$3,$4,$5,'fixture',60,'failed',0,'SOLARMAN HTTP request failed or timed out')",
        [id.outage, owner.tenant, owner.account, owner.device, "f".repeat(64)],
      );
      const read = (source) =>
        errorHistory(
          client,
          owner.tenant,
          errorHistoryOptions(new URLSearchParams({ source })),
        );
      for (const [source, key] of [
        ["writes", "write"],
        ["observations", "observation"],
        ["notifications", "notification"],
        ["night", "night"],
        ["outage", "outage"],
        ["insights", "insight"],
      ]) {
        const history = await read(source),
          record = history.items.find(
            (item) => item.id === `${source}:${id[key]}`,
          );
        assert.ok(record, `${source} record is included`);
        assert.equal(record.active, source === "insights");
        assert.equal(
          JSON.stringify(history).includes("secret-sentinel"),
          false,
        );
        assert.equal(
          JSON.stringify(history).includes("private-destination"),
          false,
        );
      }
      assert.equal(
        (await read("writes")).items.some(
          (item) => item.id === `writes:${id.verified}`,
        ),
        false,
      );
      await client.query(
        "INSERT INTO notification_attempts(id,tenant_id,job_id,number,state,code) VALUES($1,$2,$3,1,'unconfirmed','delivery-unconfirmed')",
        [id.attempt, owner.tenant, id.notification],
      );
      await client.query(
        "UPDATE notification_outbox SET state='delivered' WHERE id=$1",
        [id.notification],
      );
      const deliveryHistory = await read("notifications");
      assert.equal(
        deliveryHistory.items.some(
          (item) => item.id === `notifications:${id.notification}`,
        ),
        false,
      );
      assert.equal(
        deliveryHistory.items.some(
          (item) =>
            item.id === `deliveryattempts:${id.attempt}` && !item.active,
        ),
        true,
      );
      await client.query(
        "UPDATE policy_observation_runs SET state='observing',ended_at=null WHERE id=$1",
        [id.observation],
      );
      assert.equal(
        (await read("observations")).items.find(
          (item) => item.id === `observations:${id.observation}`,
        ).active,
        true,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
  test("error history is tenant scoped, paginated, searchable and distinguishes historical attempts from active alerts", async () => {
    const pool = getPool(),
      alpha = getAlpha(),
      beta = getBeta(),
      ids = getIds(),
      commands = [],
      incident = randomUUID(),
      foreign = randomUUID(),
      privateId = randomUUID(),
      createdSecond = new Date(Date.now() - 7200000).toISOString().slice(0, 19);
    try {
      for (let index = 0; index < 37; index++) {
        const id = randomUUID();
        commands.push(id);
        await pool.query(
          "INSERT INTO command_executions(id,tenant_id,account_id,device,actor,action,status,message,created_at) VALUES($1,$2,$3,$4,'fixture','error_history_fixture','failed','SOLARMAN HTTP request failed or timed out',$5)",
          [
            id,
            ids.alpha.tenant,
            ids.alpha.account,
            ids.alpha.device,
            `${createdSecond}.${String(index + 1).padStart(6, "0")}Z`,
          ],
        );
      }
      await pool.query(
        "INSERT INTO command_executions(id,tenant_id,account_id,device,actor,action,status,message) VALUES($1,$2,$3,$4,'fixture','private_error_fixture','failed','password=do-not-expose-this-secret')",
        [privateId, ids.alpha.tenant, ids.alpha.account, ids.alpha.device],
      );
      await pool.query(
        "INSERT INTO command_executions(id,tenant_id,account_id,device,actor,action,status,message) VALUES($1,$2,$3,$4,'fixture','foreign_error_fixture','failed','FOREIGN PRIVATE DATA')",
        [foreign, ids.beta.tenant, ids.beta.account, ids.beta.device],
      );
      await pool.query(
        "INSERT INTO operational_incidents(id,tenant_id,account_id,device,binding,kind,severity,first_seen_at,last_seen_at) VALUES($1,$2,$3,$4,'error-history-test','control_fault','critical',clock_timestamp(),clock_timestamp())",
        [incident, ids.alpha.tenant, ids.alpha.account, ids.alpha.device],
      );
      assert.equal((await fetchApi("/error-history")).status, 401);
      for (const invalid of [
        "source=users",
        "filter=failed",
        "cursor=incorrect",
        "days=366",
        "severity=secret",
      ])
        assert.equal(
          (await fetchApi(`/error-history?${invalid}`, { auth: alpha })).status,
          400,
        );
      const firstResponse = await fetchApi(
        "/error-history?source=commands&search=error_history_fixture",
        { auth: alpha },
      );
      assert.equal(
        firstResponse.status,
        200,
        await firstResponse.clone().text(),
      );
      const first = await firstResponse.json();
      assert.equal(first.items.length, 30);
      assert.equal(first.total, 37);
      assert.ok(first.nextCursor);
      const second = await (
        await fetchApi(
          `/error-history?source=commands&search=error_history_fixture&cursor=${encodeURIComponent(first.nextCursor)}`,
          { auth: alpha },
        )
      ).json();
      assert.equal(second.items.length, 7);
      assert.equal(second.nextCursor, null);
      assert.equal(
        new Set([...first.items, ...second.items].map((item) => item.id)).size,
        37,
      );
      assert.ok(
        [...first.items, ...second.items].every((item) => !item.active),
      );
      const own = await (
        await fetchApi("/error-history?search=private_error_fixture", {
          auth: alpha,
        })
      ).json();
      assert.equal(own.items.length, 1);
      assert.equal(
        JSON.stringify(own).includes("do-not-expose-this-secret"),
        false,
      );
      const other = await (
        await fetchApi("/error-history?search=error_history_fixture", {
          auth: beta,
        })
      ).json();
      assert.equal(other.items.length, 0);
      assert.equal(Object.hasOwn(other, "backup"), false);
      const active = await (
        await fetchApi("/error-history?filter=active&source=alerts", {
          auth: alpha,
        })
      ).json();
      assert.ok(active.items.some((item) => item.id === `alerts:${incident}`));
      await pool.query(
        "UPDATE operational_incidents SET resolved_at=clock_timestamp(),resolution_reason='cleared' WHERE id=$1",
        [incident],
      );
      const after = await (
        await fetchApi("/error-history?filter=active&source=alerts", {
          auth: alpha,
        })
      ).json();
      assert.equal(
        after.items.some((item) => item.id === `alerts:${incident}`),
        false,
      );
      const recorded = await (
        await fetchApi("/error-history?filter=history&source=alerts", {
          auth: alpha,
        })
      ).json();
      assert.ok(
        recorded.items.some(
          (item) => item.id === `alerts:${incident}` && item.resolvedAt,
        ),
      );
    } finally {
      await pool.query("DELETE FROM operational_incidents WHERE id=$1", [
        incident,
      ]);
      await pool.query(
        "DELETE FROM command_executions WHERE id=ANY($1::uuid[])",
        [[...commands, foreign, privateId]],
      );
    }
  });

  test("provider error history is explicitly refreshed, cached, CSRF protected and never dispatches inverter commands", async () => {
    const f = await controlFixture(),
      hub = getHub(),
      alpha = getAlpha();
    hub.runtimes.set(f.runtime.tenantId, f.runtime);
    let reads = 0;
    const api = f.runtime.client.api;
    try {
      f.runtime.client.api = async (path, body) => {
        reads++;
        assert.equal(path, "/device/v1.0/alertList");
        assert.equal(body.deviceSn, f.runtime.device);
        return {
          deviceSn: f.runtime.device,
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
      };
      const before = f.calls.length;
      assert.equal(
        (await fetchApi("/error-history", { auth: alpha })).status,
        200,
      );
      assert.equal(reads, 0);
      assert.equal(
        (
          await fetchApi("/error-history/provider", {
            auth: alpha,
            method: "POST",
            body: {},
            csrf: false,
          })
        ).status,
        403,
      );
      const response = await fetchApi("/error-history/provider", {
        auth: alpha,
        method: "POST",
        body: {},
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal((await response.json()).items[0].name, "GridUnderVoltFault");
      await fetchApi("/error-history/provider", {
        auth: alpha,
        method: "POST",
        body: {},
      });
      assert.equal(reads, 1);
      const state = await (
        await fetchApi("/error-history", { auth: alpha })
      ).json();
      assert.equal(state.provider.items.length, 1);
      assert.equal(f.calls.length, before);
      const other = await (
        await fetchApi("/error-history", { auth: getBeta() })
      ).json();
      assert.equal(other.provider, null);
    } finally {
      f.runtime.client.api = api;
      await f.runtime.close();
      hub.runtimes.delete(f.runtime.tenantId);
    }
  });
}
