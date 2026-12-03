/** @param {import('pg').Pool|import('pg').PoolClient} client @returns {Promise<boolean>} */
export async function hasUtilityPreparation(client) {
  return (await client.query("SELECT to_regclass('public.energy_utility_jobs') IS NOT NULL AS present")).rows[0].present;
}

/** @param {import('pg').Pool|import('pg').PoolClient} client @param {string|null} tenantId @param {string} reason @param {boolean} [preserveHolding] @returns {Promise<void>} */
export async function revokeUtilityPreparation(client, tenantId, reason, preserveHolding = false) {
  if (!(await hasUtilityPreparation(client))) return;
  await client.query("UPDATE energy_outage_watches SET automatic=false,approved_by=null,approval_binding=null,approved_at=null,energy_revision=null,profile_hash=null,policy_code=$2,revision=revision+1,updated_at=clock_timestamp() WHERE($1::uuid IS NULL OR tenant_id=$1) AND(automatic OR approved_by IS NOT NULL)", [tenantId, reason]);
  const state = ["restore", "rollback", "quarantined", "binding-changed", "offboarding", "suspended"].includes(reason) ? "quarantined" : "cancelled";
  await client.query("UPDATE energy_utility_jobs SET state=$3,code=$2,updated_at=clock_timestamp() WHERE($1::uuid IS NULL OR tenant_id=$1) AND state IN('planned','preparing','holding','restoring') AND(NOT $4 OR state IN('planned','preparing'))", [tenantId, reason, state, preserveHolding]);
}
