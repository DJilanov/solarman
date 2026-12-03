import { randomUUID } from "node:crypto";
import { SecurityError } from "./account-security.mjs";
import { commissioningBinding } from "./commissioning-state.mjs";
import { energyProfileHash, missingEnergyInputs } from "./energy-profile.mjs";
import { nightClockAllowed } from "./energy-native.mjs";
import { OUTAGE_WINDOWS, sameWords } from "./outage-policy.mjs";
import { utilityGridObservation, utilityGridStable } from "./energy-utility-plan.mjs";
import { revokeUtilityPreparation } from "./energy-utility-lifecycle.mjs";

const ACTIVE = ["planned", "preparing", "holding", "restoring"];
/** @param {Date|string|null} value @returns {boolean} */
const fresh = value => Boolean(value && Date.now() - new Date(value).getTime() <= 15 * 60000 && new Date(value).getTime() <= Date.now() + 30000);

/** @param {object[]} notices @returns {object[]} */
function groups(notices) {
  const output = [];
  for (const notice of [...notices].sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at) || a.id.localeCompare(b.id))) {
    const previous = output.at(-1);
    if (previous && Date.parse(notice.starts_at) <= Date.parse(previous.ends_at) + 30 * 60000) {
      previous.ends_at = new Date(Math.max(Date.parse(previous.ends_at), Date.parse(notice.ends_at))).toISOString();
      previous.notices.push(notice);
    } else output.push({ id: notice.id, starts_at: new Date(notice.starts_at).toISOString(), ends_at: new Date(notice.ends_at).toISOString(), notices: [notice] });
  }
  return output;
}

export class EnergyUtilityPreparation {
  /** @param {object} experience */
  constructor(experience) { this.experience = experience; this.pool = experience.pool; this.hub = experience.hub; }

  /** @param {object} runtime @returns {Promise<void>} */
  async manualOverride(runtime) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT tenant_id FROM controller_state WHERE tenant_id=$1 FOR UPDATE", [runtime.tenantId]);
      await revokeUtilityPreparation(client, runtime.tenantId, "manual-override");
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  /** @param {string} tenantId @returns {Promise<object[]>} */
  async status(tenantId) {
    return (await this.pool.query("SELECT id,notice_id AS \"noticeId\",state,target_soc AS \"targetSoc\",charge_at AS \"chargeAt\",starts_at AS \"startsAt\",ends_at AS \"endsAt\",restore_after AS \"restoreAfter\",code,attempts,next_attempt_at AS \"nextAttemptAt\",prediction,preparation_id AS \"preparationId\",updated_at AS \"updatedAt\" FROM energy_utility_jobs WHERE tenant_id=$1 AND(watch_revision=(SELECT revision FROM energy_outage_watches WHERE tenant_id=$1) OR state IN('preparing','holding','restoring')) ORDER BY(state=ANY($2::text[])) DESC,created_at DESC LIMIT 20", [tenantId, ACTIVE])).rows;
  }

  /** @param {string} tenantId @param {Date|string|number} start @param {Date|string|number} end @returns {Promise<boolean>} */
  async blocksNight(tenantId, start, end) {
    return (await this.pool.query("SELECT EXISTS(SELECT 1 FROM energy_utility_jobs j JOIN energy_outage_watches w ON w.id=j.watch_id AND w.tenant_id=j.tenant_id WHERE j.tenant_id=$1 AND((j.state='planned' AND w.automatic AND w.revision=j.watch_revision AND j.charge_at<$3::timestamptz AND j.ends_at>$2::timestamptz) OR j.state IN('preparing','holding','restoring'))) AS blocked", [tenantId, new Date(start), new Date(end)])).rows[0].blocked;
  }

  /** @param {object} runtime @param {import('./telemetry.mjs').ProviderReading} reading @returns {Promise<void>} */
  async observe(runtime, reading) {
    const jobs = (await this.pool.query("SELECT * FROM energy_utility_jobs WHERE tenant_id=$1 AND account_id=$2 AND device=$3 AND state IN('holding','restoring')", [runtime.tenantId, runtime.account?.id, runtime.device])).rows;
    for (const job of jobs) {
      const observation = utilityGridObservation(job, reading);
      if (observation) await this.pool.query("UPDATE energy_utility_jobs SET grid_first_at=$3,grid_last_at=$4,grid_last_upload_at=$5 WHERE tenant_id=$1 AND id=$2 AND(grid_last_upload_at IS NULL OR grid_last_upload_at<$5::timestamptz)", [runtime.tenantId, job.id, observation.grid_first_at, observation.grid_last_at, observation.grid_last_upload_at]);
    }
  }

  /** @param {object} runtime @param {string} id @param {import('pg').Pool|import('pg').PoolClient} [client] @param {boolean} [checkEpoch] @returns {Promise<object>} */
  async permission(runtime, id, client = this.pool, checkEpoch = true) {
    const row = (await client.query(`SELECT j.*,to_jsonb(w)||jsonb_build_object('revision',w.revision::text,'energy_revision',w.energy_revision::text) AS watch,s.profile AS current_profile,s.revision AS current_energy_revision,
      c.control_epoch AS current_epoch,c.control_enabled,t.lifecycle,
      EXISTS(SELECT 1 FROM users u WHERE u.id=w.approved_by AND u.tenant_id=j.tenant_id) AS owner_present
      FROM energy_utility_jobs j JOIN energy_outage_watches w ON w.tenant_id=j.tenant_id AND w.id=j.watch_id
      JOIN energy_settings s ON s.tenant_id=j.tenant_id JOIN controller_state c ON c.tenant_id=j.tenant_id
      JOIN tenants t ON t.id=j.tenant_id WHERE j.tenant_id=$1 AND j.id=$2`, [runtime.tenantId, id])).rows[0];
    if (!row || !["planned", "preparing"].includes(row.state) || row.lifecycle !== "active" || !row.control_enabled ||
      !row.watch.enabled || !row.watch.automatic || row.watch.quarantined || !row.watch.property_confirmed || !row.owner_present ||
      String(row.watch.revision) !== String(row.watch_revision) ||
      row.binding !== row.watch.approval_binding || row.binding !== commissioningBinding(runtime.account, runtime.verification) ||
      row.account_id !== runtime.account?.id || row.device !== runtime.device || row.watch.account_id !== row.account_id || row.watch.device !== row.device ||
      String(row.energy_revision) !== String(row.current_energy_revision) || String(row.watch.energy_revision) !== String(row.energy_revision) ||
      row.profile_hash !== row.watch.profile_hash || row.profile_hash !== energyProfileHash(row.current_profile) ||
      (checkEpoch && String(row.control_epoch) !== String(row.current_epoch))) throw new SecurityError(409, "Automatic outage preparation permission changed");
    if (row.watch.last_code !== "ready" || !fresh(row.watch.checked_at)) throw new Error("waiting-provider");
    const source = row.prediction.sourceNotices;
    if (!Array.isArray(source) || !source.length) throw new SecurityError(409, "The outage source changed");
    const current = (await client.query("SELECT id,starts_at,ends_at FROM energy_outage_notices WHERE tenant_id=$1 AND watch_id=$2 AND id=ANY($3::uuid[]) AND withdrawn_at IS NULL", [runtime.tenantId, row.watch_id, source.map(n => n.id)])).rows;
    if (current.length !== source.length || source.some(n => !current.some(c => c.id === n.id && new Date(c.starts_at).toISOString() === n.startsAt && new Date(c.ends_at).toISOString() === n.endsAt)))
      throw new SecurityError(409, "The outage source changed");
    return row;
  }

  /** @param {object} runtime @param {object} preparation @param {object} clock @returns {Promise<void>} */
  async authorizeNative(runtime, preparation, clock) {
    const job = await this.permission(runtime, preparation.utility_job_id);
    if (job.state !== "preparing" || job.preparation_id !== preparation.id || String(job.control_epoch) !== String(preparation.command_epoch) ||
      job.target_soc !== preparation.target_soc || !sameWords(preparation.planned_windows, OUTAGE_WINDOWS) ||
      !nightClockAllowed(clock, job.current_profile) || Date.now() < Date.parse(job.charge_at) || Date.now() >= Date.parse(job.starts_at) - 60000)
      throw new SecurityError(409, "Automatic outage preparation is outside its approved window");
  }

  /** @param {object} job @param {string} code @param {string} en @param {string} bg @returns {Promise<void>} */
  async notify(job, code, en, bg) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await this.experience.enqueue(client, job.tenant_id, `utility:${job.id}:${code}`, "outage-notice", language => ({
        title: language === "bg" ? "Подготовка за прекъсване на тока" : "Power-cut preparation",
        text: language === "bg" ? bg : en, utilityJobId: job.id, utilityEvent: code,
      }), Date.now() + 24 * 3600000);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  /** @param {object} delivery @returns {Promise<boolean>} */
  async currentNotification(delivery) {
    const row = (await this.pool.query("SELECT j.state,j.code FROM energy_utility_jobs j JOIN solarman_accounts a ON a.tenant_id=j.tenant_id AND a.id=j.account_id AND a.device_sn=j.device JOIN tenants t ON t.id=j.tenant_id WHERE j.tenant_id=$1 AND j.id=$2 AND t.lifecycle='active' AND EXISTS(SELECT 1 FROM control_commissioning c WHERE c.tenant_id=j.tenant_id AND c.binding=j.binding AND c.state='approved')", [delivery.tenant_id, delivery.payload.utilityJobId])).rows[0];
    if (!row || row.state === "quarantined") return false;
    const event = delivery.payload.utilityEvent;
    if (event === "holding") return row.state === "holding";
    if (event === "completed") return row.state === "completed";
    if (event === "cancelled") return row.state === "cancelled";
    return row.code === event && !["completed", "cancelled"].includes(row.state);
  }

  /** @param {object} runtime @returns {Promise<void>} */
  async reconcile(runtime) {
    const watch = (await this.pool.query("SELECT * FROM energy_outage_watches WHERE tenant_id=$1", [runtime.tenantId])).rows[0];
    if (!watch?.automatic || !watch.enabled || watch.quarantined || watch.last_code !== "ready" || !fresh(watch.checked_at)) return;
    const context = await this.experience.context(runtime);
    if (missingEnergyInputs(context.profile).length || String(context.settings.revision) !== String(watch.energy_revision) || energyProfileHash(context.profile) !== watch.profile_hash) {
      await this.pool.query("UPDATE energy_utility_jobs SET state='blocked',code='permission-changed',updated_at=clock_timestamp() WHERE tenant_id=$1 AND watch_revision=$2 AND state='planned'", [runtime.tenantId, watch.revision]);
      await this.pool.query("UPDATE energy_outage_watches SET policy_code='settings-changed' WHERE tenant_id=$1", [runtime.tenantId]); return;
    }
    const notices = (await this.pool.query("SELECT * FROM energy_outage_notices WHERE tenant_id=$1 AND watch_id=$2 AND withdrawn_at IS NULL AND ends_at>clock_timestamp() ORDER BY starts_at,id", [runtime.tenantId, watch.id])).rows;
    const currentJobs = (await this.pool.query("SELECT * FROM energy_utility_jobs WHERE tenant_id=$1 AND watch_id=$2 AND watch_revision=$3", [runtime.tenantId, watch.id, watch.revision])).rows;
    const coverage = groups(notices);
    for (const group of coverage) {
      if (Date.parse(group.starts_at) <= Date.now()) continue;
      const existing = currentJobs.find(j => j.notice_id === group.id);
      if (existing && existing.state !== "planned") continue;
      if (currentJobs.some(j => ["preparing", "holding", "restoring"].includes(j.state) && Date.parse(j.starts_at) <= Date.parse(group.ends_at) && Date.parse(j.ends_at) >= Date.parse(group.starts_at))) continue;
      const sourceNotices = group.notices.map(n => ({ id: n.id, startsAt: new Date(n.starts_at).toISOString(), endsAt: new Date(n.ends_at).toISOString() }));
      if (existing && existing.prediction.sourceCheckedAt === new Date(watch.checked_at).toISOString()) continue;
      const prediction = await this.experience.calculate("utility-preparation", context, { notice: group, targetMode: watch.target_mode });
      prediction.sourceNotices = sourceNotices;
      prediction.sourceCheckedAt = new Date(watch.checked_at).toISOString();
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE", [runtime.tenantId]);
        const state = (await client.query("SELECT control_epoch FROM controller_state WHERE tenant_id=$1 FOR UPDATE", [runtime.tenantId])).rows[0];
        const valid = (await client.query("SELECT 1 FROM energy_outage_watches w JOIN tenants t ON t.id=w.tenant_id WHERE w.tenant_id=$1 AND w.revision=$2 AND w.automatic AND w.enabled AND NOT w.quarantined AND t.lifecycle='active' FOR UPDATE OF w", [runtime.tenantId, watch.revision])).rowCount;
        if (valid) await client.query(`INSERT INTO energy_utility_jobs(id,tenant_id,watch_id,notice_id,watch_revision,account_id,device,binding,control_epoch,energy_revision,profile_hash,target_soc,charge_at,starts_at,ends_at,prediction,state)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'planned')
          ON CONFLICT(watch_id,watch_revision,notice_id) DO UPDATE SET target_soc=$12,charge_at=LEAST(energy_utility_jobs.charge_at,$13::timestamptz),starts_at=$14,ends_at=$15,prediction=$16,updated_at=clock_timestamp()
          WHERE energy_utility_jobs.state='planned'`, [existing?.id ?? randomUUID(), runtime.tenantId, watch.id, group.id, watch.revision, runtime.account.id, runtime.device, watch.approval_binding, state.control_epoch, watch.energy_revision, watch.profile_hash, prediction.targetSoc, prediction.chargeAt, group.starts_at, group.ends_at, prediction]);
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    }
    for (const job of currentJobs.filter(j => j.state === "planned" && !coverage.some(g => g.id === j.notice_id))) {
      const updated = await this.pool.query("UPDATE energy_utility_jobs SET state='cancelled',code='notice-withdrawn',updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND state='planned' RETURNING *", [runtime.tenantId, job.id]);
      if (updated.rowCount) await this.notify(updated.rows[0], "cancelled", "The provider changed or withdrew the planned outage. This preparation was cancelled.", "Доставчикът промени или оттегли прекъсването. Тази подготовка е отменена.");
    }
    await this.pool.query("UPDATE energy_outage_watches SET policy_code='ready' WHERE tenant_id=$1 AND revision=$2 AND automatic", [runtime.tenantId, watch.revision]);
  }

  /** @param {object} runtime @param {object} job @param {string} code @returns {Promise<void>} */
  async defer(runtime, job, code) {
    const late = Date.now() >= Date.parse(job.starts_at) - 5 * 60000;
    await this.pool.query("UPDATE energy_utility_jobs SET state=$3,code=$4,next_attempt_at=CASE WHEN $3='planned' THEN clock_timestamp()+interval '5 minutes' ELSE NULL END,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND state IN('planned','preparing') AND preparation_id IS NULL", [runtime.tenantId, job.id, late ? "blocked" : "planned", late ? "too-late" : code]);
    await this.notify(job, late ? "too-late" : code, late ? "There was not enough safe preparation time. Check the battery reserve in the dashboard." : "Outage preparation is waiting for verified provider/device access and will retry. Review the dashboard.", late ? "Няма достатъчно време за безопасна подготовка. Проверете резерва в таблото." : "Подготовката изчаква потвърден достъп до доставчика и инвертора и ще опита отново. Прегледайте таблото.");
  }

  /** @param {object} runtime @param {object} job @returns {Promise<boolean>} */
  async claim(runtime, job) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(193401,24)");
      await client.query("SELECT tenant_id FROM controller_state WHERE tenant_id=$1 FOR UPDATE", [runtime.tenantId]);
      const count = (await client.query("SELECT((SELECT count(*) FROM energy_utility_jobs WHERE tenant_id<>$1 AND state IN('preparing','holding','restoring') AND ends_at BETWEEN $2::timestamptz-interval '3 minutes' AND $2::timestamptz+interval '3 minutes')+(SELECT count(*) FROM energy_plans WHERE tenant_id<>$1 AND state IN('scheduled','starting','running','restoring') AND ends_at BETWEEN $2::timestamptz-interval '3 minutes' AND $2::timestamptz+interval '3 minutes'))::int AS n", [runtime.tenantId, job.ends_at])).rows[0].n;
      if (count >= 3) throw new Error("waiting-capacity");
      const claimed = await client.query(`UPDATE energy_utility_jobs j SET state='preparing',control_epoch=c.control_epoch,attempts=attempts+1,next_attempt_at=null,code=null,updated_at=clock_timestamp()
        FROM controller_state c,energy_outage_watches w WHERE j.tenant_id=$1 AND j.id=$2 AND c.tenant_id=j.tenant_id AND w.tenant_id=j.tenant_id AND w.id=j.watch_id
        AND w.automatic AND w.enabled AND NOT w.quarantined AND w.revision=j.watch_revision AND j.state='planned' RETURNING j.id`, [runtime.tenantId, job.id]);
      await client.query("COMMIT");
      return claimed.rowCount > 0;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }

  /** @param {object} runtime @param {object} job @returns {Promise<void>} */
  async begin(runtime, job) {
    if (Date.now() >= Date.parse(job.starts_at) - 5 * 60000) { await this.defer(runtime, job, "too-late"); return; }
    try {
      const watch = (await this.pool.query("SELECT checked_at,last_code FROM energy_outage_watches WHERE tenant_id=$1", [runtime.tenantId])).rows[0];
      if (!fresh(watch?.checked_at) || watch.last_code !== "ready") await this.experience.outageWatch.check(runtime, true);
      await this.reconcile(runtime);
      job = (await this.pool.query("SELECT * FROM energy_utility_jobs WHERE tenant_id=$1 AND id=$2", [runtime.tenantId, job.id])).rows[0];
      if (job?.state !== "planned" || Date.parse(job.charge_at) > Date.now()) return;
      await this.permission(runtime, job.id, this.pool, false);
      await runtime.queue(async () => {
        await runtime.initialize(); await runtime.outage.load();
        if (runtime.outage.active) {
          if (runtime.outage.row.purpose !== "night" || runtime.outage.row.state !== "active") throw new Error("waiting-hold");
          const nightId = runtime.outage.row.energy_plan_id;
          await runtime.outage.stop();
          await this.pool.query("UPDATE energy_plans SET state='cancelled',code='outage-priority',updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [runtime.tenantId, nightId]);
        }
        await runtime.collect(true);
        const profile = (await this.hub.energy.settings(runtime.tenantId)).profile;
        if (!this.hub.energy.canPrepareNight(runtime, profile)) throw new Error("waiting-controls");
      }, 5);
      if (!(await this.claim(runtime, job))) return;
      job = await this.permission(runtime, job.id);
      const user = (await this.pool.query("SELECT id,email,tenant_id FROM users WHERE tenant_id=$1 AND id=$2", [runtime.tenantId, job.watch.approved_by])).rows[0];
      if (!user) throw new SecurityError(409, "Automatic outage preparation permission changed");
      await runtime.outage.prepare(user, { targetSoc: job.target_soc }, job.id, { purpose: "utility", utilityJobId: job.id, endsAt: job.ends_at, windows: [...OUTAGE_WINDOWS] });
    } catch (error) {
      const preparation = (await this.pool.query("SELECT id FROM outage_preparations WHERE tenant_id=$1 AND utility_job_id=$2 LIMIT 1", [runtime.tenantId, job.id])).rows[0];
      if (preparation) return;
      if (error instanceof SecurityError && /permission changed|source changed|approved window/.test(error.message)) {
        await this.pool.query("UPDATE energy_utility_jobs SET state='blocked',code='permission-changed',updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND state IN('planned','preparing')", [runtime.tenantId, job.id]);
        await this.notify(job, "permission-changed", "Outage preparation permission or the source changed. Review the plan before enabling it again.", "Разрешението или данните за прекъсването са променени. Прегледайте плана преди повторно включване.");
      } else await this.defer(runtime, job, ["waiting-hold", "waiting-controls", "waiting-provider", "waiting-capacity"].includes(error.message) ? error.message : "waiting-connection");
    }
  }

  /** @param {object} runtime @param {object} job @returns {Promise<void>} */
  async supervise(runtime, job) {
    const preparation = (await this.pool.query("SELECT * FROM outage_preparations WHERE tenant_id=$1 AND utility_job_id=$2 ORDER BY created_at DESC LIMIT 1", [runtime.tenantId, job.id])).rows[0];
    if (!preparation) { if (Date.now() - Date.parse(job.updated_at) > 5 * 60000) await this.defer(runtime, job, "waiting-connection"); return; }
    if (preparation.state === "restored" || preparation.state === "failed") {
      const completed = preparation.state === "restored" && preparation.proof.applyWritesVerified === true && preparation.proof.restoreWritesVerified === true && !preparation.proof.holdViolatedAt;
      await this.pool.query("UPDATE energy_utility_jobs SET state=$3,code=$4,preparation_id=$5,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND state=ANY($6::text[])", [runtime.tenantId, job.id, completed ? "completed" : "blocked", completed ? "normal-restored" : "preparation-unconfirmed", preparation.id, ACTIVE]);
      if (completed) {
        await this.pool.query("UPDATE energy_settings SET attempted_at=null WHERE tenant_id=$1 AND revision=$2 AND automatic", [runtime.tenantId, job.energy_revision]);
        await this.notify(job, "completed", "Normal inverter settings have been verified and restored. Your existing night automation remains as configured.", "Нормалните настройки на инвертора са проверени и възстановени. Нощната автоматизация остава според настройките Ви.");
      } else await this.notify(job, "preparation-unconfirmed", "Automatic preparation could not be verified. Review the inverter and recovery status.", "Автоматичната подготовка не е потвърдена. Прегледайте инвертора и състоянието на възстановяването.");
      return;
    }
    if (preparation.state !== "active") {
      await this.pool.query("UPDATE energy_utility_jobs SET preparation_id=$3,code=$4,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [runtime.tenantId, job.id, preparation.id, preparation.state === "quarantined" ? "quarantined" : "recovery-required"]); return;
    }
    if (job.state === "preparing") {
      await this.pool.query("UPDATE energy_utility_jobs SET state='holding',preparation_id=$3,code=null,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND state='preparing'", [runtime.tenantId, job.id, preparation.id]);
      await this.notify(job, "holding", `Battery preparation is active at a ${job.target_soc}% grid target. Solar may still charge to 100%.`, `Подготовката е активна с цел ${job.target_soc}% от мрежата. Соларът може да зарежда до 100%.`);
      return;
    }
    const watch = (await this.pool.query("SELECT revision,last_code,checked_at FROM energy_outage_watches WHERE tenant_id=$1", [runtime.tenantId])).rows[0];
    if (String(watch?.revision) === String(job.watch_revision) && watch.last_code === "ready" && fresh(watch.checked_at)) {
      const notices = (await this.pool.query("SELECT id,starts_at,ends_at FROM energy_outage_notices WHERE tenant_id=$1 AND watch_id=$2 AND withdrawn_at IS NULL AND starts_at<=$3::timestamptz+interval '30 minutes' AND ends_at>=$4", [runtime.tenantId, job.watch_id, job.ends_at, job.starts_at])).rows;
      if (!notices.length && !job.restore_after) {
        await this.pool.query("UPDATE energy_utility_jobs SET restore_after=clock_timestamp(),code='notice-withdrawn',grid_first_at=null,grid_last_at=null,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [runtime.tenantId, job.id]); return;
      }
      const lastEnd = Math.max(...notices.map(n => Date.parse(n.ends_at)), Date.parse(job.ends_at));
      if (lastEnd > Date.parse(job.ends_at)) {
        await this.pool.query("UPDATE energy_utility_jobs SET ends_at=$3,restore_after=null,code='notice-changed-review',grid_first_at=null,grid_last_at=null,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [runtime.tenantId, job.id, new Date(lastEnd)]);
        await this.pool.query("UPDATE outage_preparations SET ends_at=$3 WHERE tenant_id=$1 AND id=$2", [runtime.tenantId, preparation.id, new Date(lastEnd)]);
        await this.notify(job, "notice-changed-review", "The outage window was extended. The existing reserve remains held; review whether the battery target is still sufficient.", "Периодът на прекъсването е удължен. Резервът се запазва; проверете дали целта за батерията е достатъчна."); return;
      }
    }
    if (!utilityGridStable(job)) {
      const releaseAt = Date.parse(job.restore_after ?? job.ends_at);
      if (Date.now() >= releaseAt) {
        await this.pool.query("UPDATE energy_utility_jobs SET code='waiting-stable-grid' WHERE tenant_id=$1 AND id=$2 AND state='holding'", [runtime.tenantId, job.id]);
        if (Date.now() - releaseAt >= 15 * 60000) await this.notify(job, "waiting-stable-grid", "The outage window ended, but fresh stable grid readings are still missing. Your reserve remains held; review the inverter status.", "Периодът на прекъсването приключи, но липсват актуални отчитания за стабилна мрежа. Резервът се запазва; прегледайте състоянието на инвертора.");
      }
      return;
    }
    await runtime.queue(async () => {
      await runtime.outage.load();
      const current = (await this.pool.query("SELECT * FROM energy_utility_jobs WHERE tenant_id=$1 AND id=$2", [runtime.tenantId, job.id])).rows[0];
      if (!current || !["holding", "restoring"].includes(current.state) || !utilityGridStable(current) || runtime.outage.row?.id !== preparation.id || runtime.outage.row.state !== "active") return;
      const snapshot = await runtime.inspector.snapshot(false);
      if (!snapshot.gridVoltages.every(v => v >= 207 && v <= 253)) return;
      await this.pool.query("UPDATE energy_utility_jobs SET state='restoring',code=null,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND state='holding'", [runtime.tenantId, job.id]);
      await runtime.outage.stop();
    }, 10);
  }

  /** @param {object} runtime @returns {Promise<void>} */
  async tick(runtime) {
    try { await this.reconcile(runtime); }
    catch {
      await this.pool.query("UPDATE energy_outage_watches SET policy_code='planning-unavailable' WHERE tenant_id=$1 AND automatic", [runtime.tenantId]);
      console.error(JSON.stringify({ event: "utility_planning_unavailable" }));
    }
    const jobs = (await this.pool.query("SELECT * FROM energy_utility_jobs WHERE tenant_id=$1 AND state=ANY($2::text[]) ORDER BY starts_at,id LIMIT 10", [runtime.tenantId, ACTIVE])).rows;
    for (const job of jobs) {
      if (job.next_attempt_at && Date.parse(job.next_attempt_at) > Date.now()) continue;
      try {
        if (job.state === "planned") {
          if (Date.parse(job.charge_at) <= Date.now()) await this.begin(runtime, job);
        } else await this.supervise(runtime, job);
      } catch {
        await this.pool.query("UPDATE energy_utility_jobs SET code='waiting-connection',next_attempt_at=clock_timestamp()+interval '5 minutes',updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2 AND state=ANY($3::text[])", [runtime.tenantId, job.id, ACTIVE]);
        await this.notify(job, "waiting-connection", "Outage supervision is waiting for device access. The saved reserve remains in place; review recovery in the dashboard.", "Наблюдението изчаква достъп до инвертора. Запазеният резерв остава в сила; прегледайте възстановяването в таблото.");
      }
    }
  }
}
