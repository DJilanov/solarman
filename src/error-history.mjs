import { SecurityError } from "./account-security.mjs";

export const ERROR_SOURCES = [
  "alerts",
  "commands",
  "night",
  "outage",
  "utility",
  "notifications",
  "writes",
  "observations",
  "insights",
];
const PAGE_SIZE = 30;
const knownMessages = new Set([
  "SOLARMAN HTTP request failed or timed out",
  "The provider has not supplied fresh device readings",
  "SOLARMAN reports the inverter offline",
  "SOLARMAN reports an inverter alarm",
  "The inverter is offline or reporting an alarm",
  "Device acknowledgment timed out; command outcome is unknown",
  "Invalid Modbus address, length or CRC",
  "The inverter clock must match the workspace timezone",
  "Scheduled AC permission off could not be confirmed",
  "Normal settings are not yet confirmed; restoration remains pending",
  "Outage preparation could not be confirmed; review restoration status",
  "The API request budget is exhausted",
  "The remaining API budget is reserved for stopping and recovery",
  "Device command was interrupted by a service restart",
  "Outage request was interrupted; review its current state",
  "Unable to verify inverter settings",
  "Native settings changed; review the inverter before resuming",
  "The provider returned an unsupported alarm-history response",
  "Unable to read provider alarm history",
]);

/** @param {unknown} value @returns {string|null} */
export function errorHistoryMessage(value) {
  if (typeof value !== "string" || !value) return null;
  const suffix = "; scheduled AC permission off could not be confirmed";
  if (value.endsWith(suffix)) {
    const first = errorHistoryMessage(value.slice(0, -suffix.length));
    return first
      ? first + suffix
      : "Scheduled AC permission off could not be confirmed";
  }
  if (
    knownMessages.has(value) ||
    /^(?:SOLARMAN rejected request \(code (?:\d{1,12}|unspecified)\)|Device command failed \(code (?:\d{1,12}|unspecified)\)|SOLARMAN HTTP status \d{3}|Modbus exception \d{1,3}|Invalid telemetry value: [A-Za-z0-9_]{1,64})$/.test(
      value,
    )
  )
    return value;
  return "Additional diagnostic text is hidden because it is not a recognised public error message.";
}

/** @param {URLSearchParams} params @returns {object} */
export function errorHistoryOptions(params) {
  const filter = params.get("filter") ?? "all",
    source = params.get("source") ?? "all",
    severity = params.get("severity") ?? "all";
  const days = params.get("days") ?? "all",
    search = (params.get("search") ?? "").trim();
  if (
    !["all", "active", "history"].includes(filter) ||
    !["all", ...ERROR_SOURCES].includes(source) ||
    !["all", "warning", "critical"].includes(severity) ||
    !["all", "1", "7", "30", "90"].includes(days) ||
    search.length > 120
  )
    throw new SecurityError(400, "Choose valid error-history filters");
  let cursor = null;
  const encoded = params.get("cursor");
  if (encoded) {
    try {
      if (encoded.length > 300 || !/^[A-Za-z0-9_-]+$/.test(encoded))
        throw new Error();
      cursor = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      if (
        typeof cursor.at !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.at) ||
        new Date(cursor.at).toISOString() !==
          cursor.at.replace(/(\.\d{3})\d{3}Z$/, "$1Z") ||
        typeof cursor.id !== "string" ||
        !/^[a-z]+:[a-f0-9-]{36}$/.test(cursor.id)
      )
        throw new Error();
    } catch {
      throw new SecurityError(400, "Choose a valid error-history page");
    }
  }
  return {
    filter,
    source,
    severity,
    days: days === "all" ? null : Number(days),
    search,
    cursor,
  };
}

const records = `
 SELECT 'alerts:'||id::text AS id,'alerts' AS source,kind AS code,NULL::text AS message,severity,resolved_at IS NULL AS active,first_seen_at AS occurred_at,last_seen_at,resolved_at,device,NULL::uuid AS execution_id FROM operational_incidents WHERE tenant_id=$1
 UNION ALL SELECT 'commands:'||id::text,'commands',action,message,'warning',false,created_at,COALESCE(completed_at,created_at),NULL,device,id FROM command_executions WHERE tenant_id=$1 AND status IN('failed','interrupted')
 UNION ALL SELECT 'night:'||id::text,'night',COALESCE(code,state),NULL,'warning',false,created_at,updated_at,NULL,device,NULL FROM energy_plans WHERE tenant_id=$1 AND state IN('failed','blocked') AND COALESCE(code,'')<>'outage-priority'
 UNION ALL SELECT 'outage:'||id::text,'outage',state,last_error,'critical',state IN('restoring','recovery-required'),created_at,updated_at,ended_at,device,command_id FROM outage_preparations WHERE tenant_id=$1 AND(state IN('failed','recovery-required') OR last_error IS NOT NULL)
 UNION ALL SELECT 'utility:'||id::text,'utility',code,NULL,'warning',state IN('planned','preparing','holding','restoring'),created_at,updated_at,NULL,device,NULL FROM energy_utility_jobs WHERE tenant_id=$1 AND(state='blocked' OR(state IN('planned','preparing','holding','restoring') AND code IN('waiting-provider','waiting-connection','waiting-controls','waiting-capacity','waiting-hold','waiting-stable-grid','notice-changed-review')))
 UNION ALL SELECT 'notifications:'||id::text,'notifications',COALESCE(last_code,state),NULL,'warning',false,created_at,COALESCE(completed_at,created_at),NULL,NULL,NULL FROM notification_outbox WHERE tenant_id=$1 AND state IN('failed','unconfirmed')
 UNION ALL SELECT 'deliveryattempts:'||id::text,'notifications',COALESCE(code,state),NULL,'warning',false,started_at,COALESCE(completed_at,started_at),NULL,NULL,NULL FROM notification_attempts WHERE tenant_id=$1 AND state IN('rejected','unconfirmed')
 UNION ALL SELECT 'writes:'||w.id::text,'writes',w.status,NULL,'warning',false,w.created_at,COALESCE(w.reconciled_at,w.verified_at,w.acknowledged_at,w.created_at),w.reconciled_at,w.device,w.execution_id FROM inverter_write_intents w LEFT JOIN command_executions c ON c.tenant_id=w.tenant_id AND c.id=w.execution_id WHERE w.tenant_id=$1 AND(w.status='uncertain' OR(w.status<>'verified' AND COALESCE(c.status,'interrupted') NOT IN('queued','running')))
 UNION ALL SELECT 'outagewrites:'||w.id::text,'writes',w.status,NULL,'warning',false,w.created_at,COALESCE(w.reconciled_at,w.verified_at,w.acknowledged_at,w.created_at),w.reconciled_at,p.device,w.execution_id FROM outage_write_intents w JOIN outage_preparations p ON p.tenant_id=w.tenant_id AND p.id=w.preparation_id LEFT JOIN command_executions c ON c.tenant_id=w.tenant_id AND c.id=w.execution_id WHERE w.tenant_id=$1 AND(w.status='uncertain' OR(w.status<>'verified' AND COALESCE(c.status,'interrupted') NOT IN('queued','running')))
 UNION ALL SELECT 'observations:'||id::text,'observations',COALESCE(reason,'check-failed'),NULL,'warning',state='observing',started_at,failed_at,ended_at,device,NULL FROM policy_observation_runs WHERE tenant_id=$1 AND failed_at IS NOT NULL
 UNION ALL SELECT 'insights:'||id::text,'insights',kind,NULL,'warning',resolved_at IS NULL,first_seen_at,last_seen_at,resolved_at,device,NULL FROM energy_insights WHERE tenant_id=$1`;

/** @param {import('pg').Pool} pool @param {string} tenantId @param {object} options @returns {Promise<object>} */
export async function errorHistory(pool, tenantId, options) {
  const { filter, source, severity, days, search, cursor } = options;
  const result = await pool.query(
    `WITH errors AS (${records}), matched AS(
    SELECT * FROM errors WHERE($2='all' OR active=($2='active')) AND($3='all' OR source=$3) AND($4='all' OR severity=$4)
    AND($5::int IS NULL OR occurred_at>=clock_timestamp()-$5*interval '1 day')
    AND($6='' OR concat_ws(' ',source,code,message) ILIKE $6 ESCAPE '\\')
  ), page AS(SELECT * FROM matched WHERE($7::timestamptz IS NULL OR(occurred_at,id)<($7::timestamptz,$8::text)) ORDER BY occurred_at DESC,id DESC LIMIT 31)
  SELECT(SELECT jsonb_agg(to_jsonb(p)||jsonb_build_object('cursor_at',to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ORDER BY occurred_at DESC,id DESC) FROM page p) AS items,
    (SELECT count(*)::int FROM matched) AS total,
    (SELECT jsonb_build_object('total',count(*),'active',count(*) FILTER(WHERE active),'critical',count(*) FILTER(WHERE active AND severity='critical'),'history',count(*) FILTER(WHERE NOT active),'firstAt',min(occurred_at),'lastAt',max(occurred_at)) FROM errors) AS summary`,
    [
      tenantId,
      filter,
      source,
      severity,
      days,
      search ? `%${search.replace(/[\\%_]/g, "\\$&")}%` : "",
      cursor?.at ?? null,
      cursor?.id ?? null,
    ],
  );
  const rows = result.rows[0].items ?? [],
    page = rows.slice(0, PAGE_SIZE),
    last = page.at(-1);
  return {
    items: page.map((row) => ({
      id: row.id,
      source: row.source,
      code: /^[A-Za-z0-9_-]{1,100}$/.test(row.code ?? "")
        ? row.code
        : "unclassified",
      message: errorHistoryMessage(row.message),
      severity: row.severity,
      active: row.active,
      occurredAt: row.occurred_at,
      lastSeenAt: row.last_seen_at,
      resolvedAt: row.resolved_at,
      device: row.device,
      executionId: row.execution_id,
    })),
    total: result.rows[0].total,
    summary: result.rows[0].summary,
    nextCursor:
      rows.length > PAGE_SIZE && last
        ? Buffer.from(
            JSON.stringify({
              at: last.cursor_at,
              id: last.id,
            }),
          ).toString("base64url")
        : null,
  };
}

export class ProviderErrorHistory {
  /** @param {import('pg').Pool} pool */
  constructor(pool) {
    this.pool = pool;
    this.cache = new Map();
    this.pending = new Map();
  }
  /** @param {object} runtime @returns {string} */
  key(runtime) {
    return `${runtime.tenantId}:${runtime.account?.id}:${runtime.device}:${runtime.account?.updated_at}`;
  }
  /** @param {object} runtime @returns {object|null} */
  status(runtime) {
    return this.cache.get(this.key(runtime))?.value ?? null;
  }
  /** @param {object} runtime @returns {Promise<object>} */
  async refresh(runtime) {
    if (!runtime.ready || !runtime.client || runtime.lifecycle !== "active")
      throw new SecurityError(
        409,
        "A verified active SOLARMAN account and selected inverter are required",
      );
    await this.assertCurrent(runtime);
    const key = this.key(runtime),
      cached = this.cache.get(key);
    if (cached?.retryAt > Date.now())
      throw new SecurityError(
        429,
        "The provider history check failed recently; wait one minute before retrying",
      );
    if (cached && Date.now() - cached.at < 5 * 60000) return cached.value;
    if (this.pending.has(key)) return this.pending.get(key);
    if (this.pending.size >= 5)
      throw new SecurityError(
        429,
        "Provider history is busy; try again shortly",
      );
    const task = this.load(runtime)
      .then((value) => {
        if (this.cache.size >= 100)
          this.cache.delete(this.cache.keys().next().value);
        this.cache.set(key, { value, at: Date.now() });
        return value;
      })
      .catch((error) => {
        if (this.cache.size >= 100)
          this.cache.delete(this.cache.keys().next().value);
        this.cache.set(key, {
          value: cached?.value ?? null,
          at: 0,
          retryAt: Date.now() + 60000,
        });
        throw error instanceof SecurityError
          ? error
          : new SecurityError(
              503,
              errorHistoryMessage(error.message) ??
                "Unable to read provider alarm history",
            );
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }
  /** @param {object} runtime @returns {Promise<void>} */
  async assertCurrent(runtime) {
    const account = (
      await this.pool.query(
        "SELECT a.id,a.device_sn,a.updated_at FROM solarman_accounts a JOIN tenants t ON t.id=a.tenant_id WHERE a.tenant_id=$1 AND t.lifecycle='active'",
        [runtime.tenantId],
      )
    ).rows[0];
    if (
      !account ||
      account.id !== runtime.account.id ||
      account.device_sn !== runtime.device ||
      new Date(account.updated_at).getTime() !==
        new Date(runtime.account.updated_at).getTime()
    )
      throw new SecurityError(
        409,
        "The inverter account changed; refresh the page",
      );
  }
  /** @param {object} runtime @returns {Promise<object>} */
  async load(runtime) {
    const end = Math.floor(Date.now() / 1000),
      start = end - 84 * 86400,
      items = [];
    let total = 0;
    for (let page = 1; page <= 2; page++) {
      await this.assertCurrent(runtime);
      const reply = await runtime.client.api("/device/v1.0/alertList", {
        deviceSn: runtime.device,
        startTimestamp: start,
        endTimestamp: end,
        page,
        size: 100,
      });
      if (
        !Array.isArray(reply.alertList) ||
        reply.alertList.length > 100 ||
        !Number.isInteger(reply.total) ||
        reply.total < 0 ||
        reply.deviceSn !== runtime.device
      )
        throw new Error(
          "The provider returned an unsupported alarm-history response",
        );
      total = reply.total;
      for (const alarm of reply.alertList) {
        if (
          !alarm ||
          !Number.isSafeInteger(alarm.alertId) ||
          typeof alarm.alertName !== "string" ||
          !/^[A-Za-z0-9 _.,:()/+-]{1,200}$/.test(alarm.alertName) ||
          !Number.isSafeInteger(alarm.alertTime) ||
          alarm.alertTime < start ||
          alarm.alertTime > end + 30 ||
          ![0, 1, 2].includes(alarm.level)
        )
          throw new Error(
            "The provider returned an unsupported alarm-history response",
          );
        items.push({
          id: String(alarm.alertId),
          name: alarm.alertName,
          code: /^\d{1,12}$/.test(String(alarm.code))
            ? String(alarm.code)
            : null,
          level: alarm.level,
          lastTriggeredAt: new Date(alarm.alertTime * 1000).toISOString(),
        });
      }
      if (page * 100 >= total || !reply.alertList.length) break;
    }
    await this.assertCurrent(runtime);
    const latest = new Map();
    for (const item of items) {
      const previous = latest.get(item.id);
      if (
        !previous ||
        Date.parse(item.lastTriggeredAt) > Date.parse(previous.lastTriggeredAt)
      )
        latest.set(item.id, item);
    }
    return {
      checkedAt: new Date().toISOString(),
      from: new Date(start * 1000).toISOString(),
      through: new Date(end * 1000).toISOString(),
      total,
      limited: items.length < total,
      items: [...latest.values()].sort(
        (a, b) => Date.parse(b.lastTriggeredAt) - Date.parse(a.lastTriggeredAt),
      ),
    };
  }
}
