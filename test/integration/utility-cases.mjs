import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { revokeUtilityPreparation } from "../../src/energy-utility-lifecycle.mjs";
import { parseFrame } from "../../src/modbus.mjs";
import { writeUtilityWatch, utilityApprovalContext } from "../../src/energy-utility-settings.mjs";
import { quarantineEnergy } from "../../src/energy-lifecycle.mjs";
import { energyProfile } from "../fixtures/energy.mjs";

/** @param {object} context @returns {void} */
export function registerUtilityIntegration({ fixture, fetchApi, password, getBeta }) {
  async function configured({ night = false } = {}) {
    const f = await fixture();
    f.hub.runtimes.set(f.target.tenant, f.runtime);
    await f.approve();
    let nightPlan;
    if (night) {
      const profile = energyProfile();
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: profile.timezone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date());
      const minute = Number(parts.find(part => part.type === "hour").value) * 60 + Number(parts.find(part => part.type === "minute").value);
      const start = (Math.floor(minute / 15) * 15 - 15 + 1440) % 1440;
      profile.tariff.windows = [{ months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], startMinute: start, endMinute: (start + 360) % 1440 }];
      let state = await f.state();
      assert.equal((await f.call("settings", { revision: state.revision, profile })).status, 202);
      state = await f.refresh();
      assert.equal((await f.call("adjust", { revision: state.revision, planId: state.plan.id, targetSoc: 85 })).status, 202);
      await f.hub.energy.pending.get(f.target.tenant);
      state = await f.state();
      assert.equal((await f.call("apply", { revision: state.revision, planId: state.plan.id, choice: "tonight", currentPassword: password })).status, 202);
      nightPlan = (await f.pool.query("SELECT * FROM energy_plans WHERE id=$1", [state.plan.id])).rows[0];
      await f.hub.energy.begin(f.runtime, await f.hub.energy.settings(f.target.tenant), nightPlan);
      await f.runtime.work.idle(); await f.runtime.outage.load();
      assert.equal(f.runtime.outage.row.purpose, "night"); assert.equal(f.runtime.outage.row.state, "active");
    }
    const watch = f.hub.energy.experience.outageWatch, utility = f.hub.energy.experience.utilityPreparation;
    const original = watch.provider.notices;
    const start = Date.now() + 8 * 3600000, end = start + 4 * 3600000;
    watch.provider.notices = async () => [{ key: "utility-fixture-notice", startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString(), scope: "customer-number", detail: "Synthetic customer outage" }];
    const body = { action: "save", revision: "0", currentPassword: password, consent: true, reference: { kind: "customer-number", point: "310000000001" }, automatic: true, automationConsent: true, propertyConfirmed: true, targetMode: "full" };
    const save = await f.call("tools/outage-watch", body);
    assert.equal(save.status, 200, await save.clone().text());
    await watch.check(f.runtime, true);
    await utility.reconcile(f.runtime);
    const job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE tenant_id=$1", [f.target.tenant])).rows[0];
    assert.ok(job);
    const due = async () => { await f.pool.query("UPDATE energy_utility_jobs SET charge_at=clock_timestamp()-interval '1 minute' WHERE tenant_id=$1 AND id=$2", [f.target.tenant, job.id]); return (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0]; };
    const dispose = async () => { watch.provider.notices = original; try { await f.dispose(); } finally { f.hub.runtimes.delete(f.target.tenant); } };
    return { ...f, watch, utility, body, job, due, dispose, nightPlan };
  }

  test("automatic utility policy requires separate consent, property scope, owner reauthentication and approved native capability", async () => {
    const f = await fixture(); f.hub.runtimes.set(f.target.tenant, f.runtime);
    try {
      const body = { action: "save", revision: "0", currentPassword: password, consent: true, reference: { kind: "customer-number", point: "310000000001" }, automatic: true, automationConsent: true, propertyConfirmed: true, targetMode: "calculated" };
      assert.equal((await f.call("tools/outage-watch", body)).status, 409);
      await f.approve();
      for (const change of [{ currentPassword: "wrong" }, { automationConsent: false }, { propertyConfirmed: false }, { consent: false }, { reference: { kind: "area", municipality: "TEST", area: "TEST" } }])
        assert.equal((await f.call("tools/outage-watch", { ...body, ...change })).status, 400);
      assert.equal((await f.call("tools/outage-watch", body, randomUUID(), { csrf: false })).status, 403);
      const result = await f.call("tools/outage-watch", body);
      assert.equal(result.status, 200, await result.clone().text());
      const state = await result.json();
      assert.equal(state.watch.automatic, true);
      assert.equal(state.watch.hint, "…0001");
      assert.equal(JSON.stringify(state).includes(body.reference.point), false);
      const other = await fetchApi("/energy/tools", { auth: getBeta() });
      assert.equal(JSON.stringify(await other.json()).includes(state.watch.id), false);
    } finally { await f.dispose(); f.hub.runtimes.delete(f.target.tenant); }
  });

  test("utility lookup failure preserves the notice and retries preparation; a confirmed withdrawal cancels without writes", async () => {
    const f = await configured();
    try {
      const before = f.device.writes.length;
      await f.utility.reconcile(f.runtime);
      assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM energy_utility_jobs WHERE tenant_id=$1", [f.target.tenant])).rows[0].n, 1);
      f.watch.provider.notices = async () => { throw new Error("Unavailable"); };
      await f.pool.query("UPDATE energy_outage_watches SET attempted_at=null WHERE tenant_id=$1", [f.target.tenant]);
      await f.watch.check(f.runtime, true);
      await f.utility.begin(f.runtime, await f.due());
      const retained = (await f.pool.query("SELECT state,code,next_attempt_at FROM energy_utility_jobs WHERE id=$1", [f.job.id])).rows[0];
      assert.equal(retained.state, "planned"); assert.equal(retained.code, "waiting-provider"); assert.ok(retained.next_attempt_at);
      assert.equal((await f.pool.query("SELECT withdrawn_at FROM energy_outage_notices WHERE id=$1", [f.job.notice_id])).rows[0].withdrawn_at, null);
      f.watch.provider.notices = async () => [];
      await f.pool.query("UPDATE energy_outage_watches SET attempted_at=null WHERE tenant_id=$1", [f.target.tenant]);
      await f.watch.check(f.runtime, true); await f.utility.reconcile(f.runtime);
      assert.equal((await f.pool.query("SELECT state FROM energy_utility_jobs WHERE id=$1", [f.job.id])).rows[0].state, "cancelled");
      assert.equal(f.device.writes.length, before);
    } finally { await f.dispose(); }
  });

  test("utility preparation uses native hold, preserves all battery limits and restores only after distinct healthy grid samples beyond the outage", async () => {
    const f = await configured();
    try {
      const normal = new Map(f.device.holding);
      const staleDelivery = { tenant_id: f.target.tenant, payload: { utilityJobId: f.job.id, utilityEvent: "waiting-controls" } };
      await f.pool.query("UPDATE energy_utility_jobs SET code='waiting-controls' WHERE id=$1", [f.job.id]);
      assert.equal(await f.utility.currentNotification(staleDelivery), true);
      await f.utility.begin(f.runtime, await f.due());
      await f.runtime.work.idle(); await f.runtime.outage.load();
      assert.equal(f.runtime.outage.row.state, "active");
      assert.equal(f.runtime.outage.row.purpose, "utility");
      assert.equal(f.device.holding.get(2500), 3);
      assert.equal(f.device.holding.get(2505), 1000);
      assert.equal(f.device.holding.get(2504), 100);
      assert.equal(f.device.holding.get(3005), 1000);
      assert.equal(f.device.holding.get(3036), 500);
      await f.utility.tick(f.runtime);
      let job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [f.job.id])).rows[0];
      assert.equal(job.state, "holding");
      assert.equal(await f.utility.currentNotification(staleDelivery), false);
      const holdingWrites = f.device.writes.length;
      await f.pool.query("UPDATE energy_outage_watches SET last_code='utility-unavailable' WHERE tenant_id=$1", [f.target.tenant]);
      await f.utility.supervise(f.runtime, job);
      assert.equal(f.device.writes.length, holdingWrites);
      const end = Date.now() - 7 * 60000;
      await f.pool.query("UPDATE energy_utility_jobs SET starts_at=$2,ends_at=$3 WHERE id=$1", [job.id, new Date(end - 3600000), new Date(end)]);
      const reading = (time, state = 1, volts = "230") => ({ collectedAt: new Date(time), deviceState: state, points: [
        { key: "INV_ST1", value: state === 1 ? "Grid" : "Off-grid", unit: "" },
        ...["R_EPS_V", "S_EPS_V", "T_EPS_V"].map(key => ({ key, value: volts, unit: "V" })),
      ] });
      await f.utility.observe(f.runtime, reading(Date.now() - 6 * 60000, 2));
      job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0];
      await f.utility.supervise(f.runtime, job); assert.equal(f.device.writes.length, holdingWrites);
      await f.utility.observe(f.runtime, reading(Date.now() - 5 * 60000, 1, "195"));
      job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0];
      await f.utility.supervise(f.runtime, job); assert.equal(f.device.writes.length, holdingWrites);
      await f.utility.observe(f.runtime, reading(Date.now() - 4 * 60000));
      await f.utility.observe(f.runtime, reading(Date.now() + 60000));
      // Future uploads beyond the provider allowance cannot satisfy restoration.
      job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0];
      await f.utility.supervise(f.runtime, job); assert.equal(f.device.writes.length, holdingWrites);
      await f.pool.query("UPDATE energy_utility_jobs SET grid_first_at=clock_timestamp()-interval '6 minutes',grid_last_at=clock_timestamp(),grid_last_upload_at=clock_timestamp() WHERE id=$1", [job.id]);
      job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0];
      await f.utility.supervise(f.runtime, job); await f.runtime.work.idle();
      await f.utility.tick(f.runtime);
      assert.equal((await f.pool.query("SELECT state FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0].state, "completed");
      for (const [address, value] of normal) assert.equal(f.device.holding.get(address), value, `holding ${address}`);
      assert.equal(f.runtime.paused, true);
    } finally { await f.dispose(); }
  });

  test("manual Stop revokes automatic utility intent durably and repeated notices cannot recreate it", async () => {
    const f = await configured();
    try {
      const before = f.device.writes.length;
      const response = await fetchApi("/commands", { auth: f.member, method: "POST", idempotency: randomUUID(), body: { action: "stop" } });
      assert.equal(response.status, 202, await response.clone().text());
      await f.runtime.work.idle(); await f.utility.tick(f.runtime);
      assert.equal((await f.pool.query("SELECT automatic,policy_code FROM energy_outage_watches WHERE tenant_id=$1", [f.target.tenant])).rows[0].automatic, false);
      assert.equal((await f.pool.query("SELECT state FROM energy_utility_jobs WHERE id=$1", [f.job.id])).rows[0].state, "cancelled");
      assert.equal(f.device.writes.length, before);
    } finally { await f.dispose(); }
  });

  test("a manual reserve request preempts a utility hold exactly once and permanently revokes its automatic policy", async () => {
    const f = await configured();
    try {
      await f.utility.begin(f.runtime, await f.due()); await f.runtime.work.idle();
      await f.utility.tick(f.runtime);
      const requestId = randomUUID();
      const request = () => fetchApi("/outage/prepare", { auth: f.member, method: "POST", idempotency: requestId, body: { targetSoc: 90 } });
      const first = await request(), repeated = await request();
      assert.equal(first.status, 202, await first.clone().text());
      assert.equal(repeated.status, 202, await repeated.clone().text());
      assert.equal((await first.json()).id, (await repeated.json()).id);
      await f.runtime.work.idle(); await f.runtime.outage.load();
      assert.equal(f.runtime.outage.row.state, "active");
      assert.equal(f.runtime.outage.row.purpose, "outage");
      assert.equal(f.runtime.outage.row.target_soc, 90);
      await f.utility.tick(f.runtime);
      const watch = (await f.pool.query("SELECT automatic,policy_code FROM energy_outage_watches WHERE tenant_id=$1", [f.target.tenant])).rows[0];
      assert.equal(watch.automatic, false); assert.equal(watch.policy_code, "manual-override");
      assert.equal((await f.pool.query("SELECT state FROM energy_utility_jobs WHERE id=$1", [f.job.id])).rows[0].state, "cancelled");
      assert.equal(f.runtime.outage.row.purpose, "outage");
    } finally { await f.dispose(); }
  });

  test("utility preparation restores an existing night hold before applying its reserve and prevents competing night plans", async () => {
    const f = await configured({ night: true });
    try {
      assert.equal(await f.utility.blocksNight(f.target.tenant, f.job.charge_at, f.job.ends_at), true);
      const previous = f.runtime.outage.row.id;
      await f.utility.begin(f.runtime, await f.due()); await f.runtime.work.idle();
      await f.runtime.outage.load();
      assert.equal(f.runtime.outage.row.purpose, "utility"); assert.equal(f.runtime.outage.row.state, "active");
      const restored = (await f.pool.query("SELECT state,proof FROM outage_preparations WHERE id=$1", [previous])).rows[0];
      assert.equal(restored.state, "restored"); assert.equal(restored.proof.restoreWritesVerified, true);
      assert.equal((await f.pool.query("SELECT state FROM energy_plans WHERE id=$1", [f.nightPlan.id])).rows[0].state, "cancelled");
      await f.pool.query("UPDATE energy_plans SET ends_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.nightPlan.id]);
      await f.hub.energy.releaseDue(); await Promise.allSettled([...f.hub.energy.releasing.values()]);
      assert.equal(f.runtime.outage.row.purpose, "utility"); assert.equal(f.runtime.outage.row.state, "active");
    } finally { await f.dispose(); }
  });

  test("confirmed withdrawal of a running utility hold requires new stable-grid evidence; extensions retain the reserve", async () => {
    const f = await configured();
    try {
      await f.utility.begin(f.runtime, await f.due()); await f.runtime.work.idle();
      await f.utility.tick(f.runtime);
      const writes = f.device.writes.length;
      let job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [f.job.id])).rows[0];
      const extendedEnd = new Date(Date.parse(job.ends_at) + 3600000);
      await f.pool.query("UPDATE energy_outage_notices SET ends_at=$2 WHERE id=$1", [job.notice_id, extendedEnd]);
      await f.utility.supervise(f.runtime, job);
      job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0];
      assert.equal(new Date(job.ends_at).toISOString(), extendedEnd.toISOString());
      assert.equal(job.code, "notice-changed-review"); assert.equal(job.state, "holding");
      assert.equal(f.device.writes.length, writes);
      await f.pool.query("UPDATE energy_outage_notices SET withdrawn_at=clock_timestamp() WHERE id=$1", [job.notice_id]);
      await f.pool.query("UPDATE energy_utility_jobs SET grid_first_at=clock_timestamp()-interval '6 minutes',grid_last_at=clock_timestamp(),grid_last_upload_at=clock_timestamp() WHERE id=$1", [job.id]);
      job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0];
      await f.utility.supervise(f.runtime, job);
      job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0];
      assert.ok(job.restore_after); assert.equal(job.grid_first_at, null); assert.equal(job.grid_last_at, null);
      await f.utility.supervise(f.runtime, job);
      assert.equal(f.device.writes.length, writes);
      await f.pool.query("UPDATE energy_utility_jobs SET restore_after=clock_timestamp()-interval '7 minutes',grid_first_at=clock_timestamp()-interval '6 minutes',grid_last_at=clock_timestamp(),grid_last_upload_at=clock_timestamp() WHERE id=$1", [job.id]);
      job = (await f.pool.query("SELECT * FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0];
      await f.utility.supervise(f.runtime, job); await f.runtime.work.idle(); await f.utility.tick(f.runtime);
      assert.equal((await f.pool.query("SELECT state FROM energy_utility_jobs WHERE id=$1", [job.id])).rows[0].state, "completed");
    } finally { await f.dispose(); }
  });

  test("restore quarantine revokes utility approval and jobs without performing hardware writes", async () => {
    const f = await configured();
    try {
      const writes = f.device.writes.length;
      await quarantineEnergy(f.pool, f.target.tenant, "restore");
      await f.utility.tick(f.runtime);
      const watch = (await f.pool.query("SELECT automatic,approved_by,approval_binding,profile_hash FROM energy_outage_watches WHERE tenant_id=$1", [f.target.tenant])).rows[0];
      assert.equal(watch.automatic, false);
      for (const key of ["approved_by", "approval_binding", "profile_hash"]) assert.equal(watch[key], null);
      assert.equal((await f.pool.query("SELECT state FROM energy_utility_jobs WHERE id=$1", [f.job.id])).rows[0].state, "quarantined");
      assert.equal(f.device.writes.length, writes);
    } finally { await f.dispose(); }
  });

  test("changed energy settings invalidate pending utility plans without blocking the new night policy", async () => {
    const f = await configured();
    try {
      const writes = f.device.writes.length;
      assert.equal(await f.utility.blocksNight(f.target.tenant, f.job.charge_at, f.job.ends_at), true);
      await f.pool.query("UPDATE energy_settings SET revision=revision+1 WHERE tenant_id=$1", [f.target.tenant]);
      await f.utility.reconcile(f.runtime);
      assert.equal(await f.utility.blocksNight(f.target.tenant, f.job.charge_at, f.job.ends_at), false);
      assert.equal((await f.pool.query("SELECT state FROM energy_utility_jobs WHERE id=$1", [f.job.id])).rows[0].state, "blocked");
      assert.equal((await f.pool.query("SELECT policy_code FROM energy_outage_watches WHERE tenant_id=$1", [f.target.tenant])).rows[0].policy_code, "settings-changed");
      assert.equal(f.device.writes.length, writes);
    } finally { await f.dispose(); }
  });

  test("utility apply dispatch rechecks consent after pacing and revoked jobs cannot change the inverter", async () => {
    const f = await configured();
    const original = f.runtime.client.command;
    try {
      const before = f.device.writes.length;
      let revoked = false;
      f.runtime.client.command = async command => {
        if (!revoked && parseFrame(command)[1] === 16) {
          revoked = true;
          const client = await f.pool.connect();
          try { await client.query("BEGIN"); await revokeUtilityPreparation(client, f.target.tenant, "manual-override"); await client.query("COMMIT"); }
          finally { client.release(); }
        }
        return original(command);
      };
      await f.utility.begin(f.runtime, await f.due()); await f.runtime.work.idle();
      assert.equal(revoked, true);
      assert.equal(f.device.writes.length, before);
      assert.equal(f.device.holding.get(2500), 0);
      assert.equal((await f.pool.query("SELECT automatic FROM energy_outage_watches WHERE tenant_id=$1", [f.target.tenant])).rows[0].automatic, false);
    } finally { f.runtime.client.command = original; await f.dispose(); }
  });

  test("trusted operator setup is exact, audited and idempotent while customer references remain encrypted", async () => {
    const f = await fixture(); f.hub.runtimes.set(f.target.tenant, f.runtime);
    try {
      await f.approve();
      const client = await f.pool.connect();
      try {
        const approval = await utilityApprovalContext(client, f.target.tenant, f.target.account, f.target.device);
        const owner = (await f.pool.query("SELECT id FROM users WHERE tenant_id=$1 ORDER BY created_at LIMIT 1", [f.target.tenant])).rows[0];
        const input = { tenantId: f.target.tenant, userId: owner.id, accountId: f.target.account, device: f.target.device, revision: "0", requestId: randomUUID(), reference: { kind: "customer-number", point: "310000000001" }, automatic: true, automationConsent: true, propertyConfirmed: true, targetMode: "calculated", expectedBinding: approval.binding, expectedEnergyRevision: approval.energyRevision, expectedProfileHash: approval.profileHash, operator: true };
        await client.query("BEGIN"); const first = await writeUtilityWatch(client, f.hub.key, input); await client.query("COMMIT");
        await client.query("BEGIN"); const repeated = await writeUtilityWatch(client, f.hub.key, input); await client.query("COMMIT");
        assert.equal(repeated.repeated, true); assert.equal(first.watchId, repeated.watchId);
        await client.query("BEGIN"); await assert.rejects(writeUtilityWatch(client, f.hub.key, { ...input, targetMode: "full" }), /already used/); await client.query("ROLLBACK");
        assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM energy_events WHERE tenant_id=$1 AND action='utility-watch-configured'", [f.target.tenant])).rows[0].n, 1);
        const row = (await f.pool.query("SELECT secret FROM energy_outage_watches WHERE tenant_id=$1", [f.target.tenant])).rows[0];
        assert.equal(JSON.stringify(row).includes(input.reference.point), false);
      } finally { client.release(); }
    } finally { await f.dispose(); f.hub.runtimes.delete(f.target.tenant); }
  });
}
