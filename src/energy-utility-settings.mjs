import { randomUUID, createHmac } from "node:crypto";
import { SecurityError } from "./account-security.mjs";
import { requireActiveTenant } from "./tenant-lifecycle.mjs";
import { sealSecret } from "./stored-secret.mjs";
import { commissioningBinding, currentCommissioning, commissioningAllowed } from "./commissioning-state.mjs";
import { energyProfileHash, missingEnergyInputs } from "./energy-profile.mjs";
import { OUTAGE_MAPPING, outageTestPassed } from "./outage-policy.mjs";
import { revokeUtilityPreparation } from "./energy-utility-lifecycle.mjs";
import { validateUtilityReference } from "./energy-utility-model.mjs";

/** @param {import('pg').PoolClient} client @param {string} tenantId @param {string} accountId @param {string} device @returns {Promise<object>} */
export async function utilityApprovalContext(client, tenantId, accountId, device) {
  const row = (await client.query("SELECT a.*,c.control_enabled,c.verification,s.revision AS energy_revision,s.profile AS energy_profile FROM solarman_accounts a JOIN controller_state c ON c.tenant_id=a.tenant_id JOIN energy_settings s ON s.tenant_id=a.tenant_id WHERE a.tenant_id=$1 AND a.id=$2", [tenantId, accountId])).rows[0];
  if (!row || row.device_sn !== device || row.profile !== "bluesun-bse20kh3" || !row.validated_at || !row.control_enabled || !row.verification?.passed || missingEnergyInputs(row.energy_profile).length)
    throw new SecurityError(409, "Verified home controls and complete energy settings are required for automatic outage preparation");
  const binding = commissioningBinding(row, row.verification), commissioning = await currentCommissioning(client, tenantId);
  const approval = (await client.query("SELECT proof FROM outage_preparations WHERE tenant_id=$1 AND account_id=$2 AND device=$3 AND binding=$4 AND mapping=$5 AND state='restored' AND test AND approved_at IS NOT NULL ORDER BY approved_at DESC LIMIT 1", [tenantId, accountId, device, binding, OUTAGE_MAPPING])).rows[0];
  if (!commissioningAllowed(commissioning, binding, "approved") || !approval || !outageTestPassed(approval.proof))
    throw new SecurityError(409, "Approve the inverter's outage hold capability before enabling automatic preparation");
  return { binding, energyRevision: String(row.energy_revision), profileHash: energyProfileHash(row.energy_profile) };
}

/** Internal operation; the caller authenticates the owner and owns the transaction.
 * @param {import('pg').PoolClient} client @param {Buffer} key @param {object} input @returns {Promise<object>} */
export async function writeUtilityWatch(client, key, input) {
  const { tenantId, accountId, device, userId } = input;
  if (typeof input.revision !== "string" || !/^\d{1,18}$/.test(input.revision) || typeof input.automatic !== "boolean" || !["calculated", "full"].includes(input.targetMode))
    throw new SecurityError(400, "Choose valid outage automation settings and the current revision");
  const reference = input.reference ? validateUtilityReference(input.reference) : null;
  if (input.automatic && (!reference || reference.kind === "area" || input.propertyConfirmed !== true || input.automationConsent !== true))
    throw new SecurityError(400, "Confirm that this reference identifies only this inverter's property before enabling automatic preparation");
  await client.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE", [tenantId]);
  await requireActiveTenant(client, tenantId);
  if (!(await client.query("SELECT 1 FROM users WHERE tenant_id=$1 AND id=$2", [tenantId, userId])).rowCount)
    throw new SecurityError(403, "The outage policy owner must belong to this workspace");
  const account = (await client.query("SELECT a.id,a.device_sn FROM solarman_accounts a JOIN controller_state c ON c.tenant_id=a.tenant_id WHERE a.tenant_id=$1 FOR UPDATE OF c", [tenantId])).rows[0];
  if (!account || account.id !== accountId || account.device_sn !== device) throw new SecurityError(409, "The inverter changed. Refresh before saving");
  const requestId = input.requestId ?? randomUUID();
  if (typeof requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId)) throw new SecurityError(400, "A unique request identifier is required");
  const requestHash = createHmac("sha256", key).update(JSON.stringify({ tenantId, accountId, device, userId, revision: input.revision, reference, automatic: input.automatic, targetMode: input.targetMode, propertyConfirmed: input.propertyConfirmed === true })).digest("hex");
  const previous = (await client.query("SELECT result FROM energy_events WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key=$3 AND action='utility-watch-configured'", [tenantId, userId, requestId])).rows[0];
  if (previous) {
    if (previous.result.requestHash !== requestHash) throw new SecurityError(409, "The request identifier was already used for another outage policy");
    return { ...previous.result.receipt, repeated: true };
  }
  const current = (await client.query("SELECT * FROM energy_outage_watches WHERE tenant_id=$1 FOR UPDATE", [tenantId])).rows[0];
  if (String(current?.revision ?? 0) !== input.revision) throw new SecurityError(409, "The outage watch changed. Refresh before saving");
  const approval = input.automatic ? await utilityApprovalContext(client, tenantId, accountId, device) : null;
  if (input.expectedBinding && (!approval || input.expectedBinding !== approval.binding || input.expectedEnergyRevision !== approval.energyRevision || input.expectedProfileHash !== approval.profileHash))
    throw new SecurityError(409, "The approved inverter or energy policy changed");
  await revokeUtilityPreparation(client, tenantId, "watch-changed", true);
  const id = current?.id ?? randomUUID(), revision = String(BigInt(input.revision) + 1n);
  const hint = reference ? reference.kind === "area" ? `${reference.municipality} · ${reference.area}`.slice(0, 80) : `…${reference.point.slice(-4)}` : current?.reference_hint ?? "";
  if (reference) {
    const secret = sealSecret(reference, key, `solarman-outage:${tenantId}:${id}:v1`);
    await client.query(`INSERT INTO energy_outage_watches(id,tenant_id,account_id,device,reference_kind,reference_hint,secret,enabled,quarantined,revision,automatic,property_confirmed,target_mode,approved_by,approval_binding,energy_revision,profile_hash,approved_at,policy_code)
      VALUES($1,$2,$3,$4,$5,$6,$7,true,false,$8,$9,$10,$11,$12,$13,$14,$15,CASE WHEN $9 THEN clock_timestamp() ELSE NULL END,$16)
      ON CONFLICT(tenant_id) DO UPDATE SET account_id=$3,device=$4,reference_kind=$5,reference_hint=$6,secret=$7,enabled=true,quarantined=false,revision=$8,automatic=$9,property_confirmed=$10,target_mode=$11,approved_by=$12,approval_binding=$13,energy_revision=$14,profile_hash=$15,approved_at=CASE WHEN $9 THEN clock_timestamp() ELSE NULL END,policy_code=$16,checked_at=null,attempted_at=null,last_code=null,updated_at=clock_timestamp()`,
    [id, tenantId, accountId, device, reference.kind, hint, secret, revision, input.automatic, input.propertyConfirmed === true, input.targetMode, approval ? userId : null, approval?.binding ?? null, approval?.energyRevision ?? null, approval?.profileHash ?? null, approval ? "waiting-provider" : "manual"]);
    await client.query("UPDATE energy_outage_notices SET withdrawn_at=clock_timestamp() WHERE tenant_id=$1 AND withdrawn_at IS NULL", [tenantId]);
  } else if (current) await client.query("UPDATE energy_outage_watches SET enabled=false,secret=null,automatic=false,approved_by=null,approval_binding=null,approved_at=null,energy_revision=null,profile_hash=null,revision=$2,policy_code='disabled',updated_at=clock_timestamp() WHERE tenant_id=$1", [tenantId, revision]);
  const receipt = { state: reference ? "configured" : "disabled", watchId: reference || current ? id : null, revision: reference || current ? revision : "0", automatic: Boolean(reference && input.automatic), hint };
  await client.query("INSERT INTO energy_events(id,tenant_id,user_id,idempotency_key,action,result) VALUES($1,$2,$3,$4,'utility-watch-configured',$5)", [randomUUID(), tenantId, userId, requestId, { requestHash, receipt, operator: input.operator === true }]);
  return receipt;
}
