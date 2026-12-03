import { dashboardConfig } from "../src/dashboard-config.mjs";
import { createPool } from "../src/database.mjs";
import { encryptionKey } from "../src/credentials.mjs";
import { SecurityError } from "../src/account-security.mjs";
import { writeUtilityWatch } from "../src/energy-utility-settings.mjs";
import { stat, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
let pool;
try {
  if (process.getuid?.() !== 0) throw new Error("This operational command requires the root-owned recovery capsule");
  const script = await realpath(fileURLToPath(import.meta.url));
  for (const file of [script, path.dirname(script), path.dirname(path.dirname(script))]) {
    const info = await stat(file);
    if (info.uid !== 0 || info.mode & 0o022) throw new Error("The operational capsule must be root-owned and protected");
  }
  const action = process.argv[2];
  if (!["configure", "status"].includes(action) || process.argv.length !== 3) throw new Error("Choose configure or status and provide JSON on stdin");
  let content = "";
  for await (const chunk of process.stdin) {
    content += chunk;
    if (Buffer.byteLength(content) > 8192) throw new Error("Configuration is too large");
  }
  const input = JSON.parse(content);
  const fields = action === "status" ? ["tenantId"] : ["tenantId", "userId", "accountId", "device", "revision", "reference", "automatic", "propertyConfirmed", "automationConsent", "targetMode", "expectedBinding", "expectedEnergyRevision", "expectedProfileHash", "requestId"];
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !fields.includes(k)) || !UUID.test(input.tenantId)) throw new Error("Invalid operational configuration");
  const config = dashboardConfig(process.env);
  pool = createPool(config.database);
  if (action === "status") {
    const watch = (await pool.query("SELECT id,reference_hint AS hint,enabled,quarantined,automatic,revision::text,target_mode AS \"targetMode\",checked_at AS \"checkedAt\",last_code AS code,policy_code AS \"policyCode\" FROM energy_outage_watches WHERE tenant_id=$1", [input.tenantId])).rows[0] ?? null;
    const jobs = (await pool.query("SELECT state,target_soc,charge_at,starts_at,ends_at,code FROM energy_utility_jobs WHERE tenant_id=$1 AND state IN('planned','preparing','holding','restoring') ORDER BY starts_at", [input.tenantId])).rows;
    console.log(JSON.stringify({ watch, jobs }));
  } else {
    if (![input.userId, input.accountId, input.requestId].every(value => typeof value === "string" && UUID.test(value)) ||
      typeof input.device !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.device) ||
      ![input.expectedBinding, input.expectedProfileHash].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) ||
      typeof input.expectedEnergyRevision !== "string" || !/^\d{1,18}$/.test(input.expectedEnergyRevision) || input.automatic !== true)
      throw new Error("An exact owner, inverter and approved policy are required");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await writeUtilityWatch(client, encryptionKey(config.encryptionSecret), { ...input, operator: true });
      await client.query("COMMIT");
      console.log(JSON.stringify(result));
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
} catch (error) {
  console.error(error instanceof SecurityError ? error.message : "Utility watch operational command could not complete");
  process.exitCode = 1;
} finally { if (pool) await pool.end(); }
