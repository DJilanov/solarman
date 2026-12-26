import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { AlertTriangle, CheckCircle2, RefreshCw, Search } from "lucide-react";
import { request, useData } from "./api";
import { useWorkspace } from "./context";
import { tr } from "./i18n";
import { formatNumber, when } from "./format";
import { Heading, Loading, Notice, Panel } from "./components";
import { incidentTitle } from "./incident-summary";
import { BackupHealth, BackupNotice } from "./backup-health";
import { ErasureHealth } from "./workspace-offboarding";
import type {
  BackupStatus,
  Incident,
  MonitorStatus,
  OperationsData,
} from "./types";

interface ErrorRecord {
  id: string;
  source: string;
  code: string;
  message: string | null;
  severity: "warning" | "critical";
  active: boolean;
  occurredAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  device: string | null;
  executionId: string | null;
}
interface ProviderHistory {
  checkedAt: string;
  from: string;
  through: string;
  total: number;
  limited: boolean;
  items: {
    id: string;
    name: string;
    code: string | null;
    level: number;
    lastTriggeredAt: string;
  }[];
}
interface ErrorData {
  items: ErrorRecord[];
  total: number;
  nextCursor: string | null;
  summary: {
    total: number;
    active: number;
    critical: number;
    history: number;
    firstAt: string | null;
    lastAt: string | null;
  };
  monitor: MonitorStatus;
  provider: ProviderHistory | null;
  backup?: BackupStatus;
  erasure?: OperationsData["erasure"];
}
const sources: Record<string, string> = {
  alerts: "System alerts",
  commands: "Unsuccessful commands",
  night: "Night charging",
  outage: "Outage preparation and recovery",
  utility: "Planned power-cut preparation",
  notifications: "Notification delivery",
  writes: "Unconfirmed inverter writes",
  observations: "Control observations",
  insights: "Energy insights",
};
const titles: Record<string, string> = {
  commands: "A command did not complete successfully",
  night: "A night plan failed or was blocked",
  outage: "Outage preparation or recovery needs review",
  utility: "Planned power-cut preparation needs review",
  notifications: "A notification delivery failed or is unconfirmed",
  writes: "An inverter write was not confirmed",
  observations: "A control observation failed",
  insights: "An energy insight was recorded",
};

export default function ErrorHistoryPage(): ReactNode {
  const { session } = useWorkspace(),
    timezone = session.tenant.timezone;
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get("search") ?? "");
  const savedSearch = params.get("search") ?? "";
  useEffect((): void => {
    setSearch(savedSearch);
  }, [savedSearch]);
  const [provider, setProvider] = useState<ProviderHistory | null>(null);
  const [providerPending, setProviderPending] = useState(false),
    [providerError, setProviderError] = useState<string | null>(null);
  const { data, error, loading, reload } = useData<ErrorData>(
    `/error-history?${params.toString()}`,
    30000,
  );
  const filter = params.get("filter") ?? "all",
    history = provider ?? data?.provider;
  const change = (key: string, value: string): void => {
    const next = new URLSearchParams(params);
    next.set(key, value);
    next.delete("cursor");
    setParams(next);
  };
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    change("search", search.trim());
  };
  const refreshProvider = async (): Promise<void> => {
    setProviderPending(true);
    setProviderError(null);
    try {
      setProvider(
        await request<ProviderHistory>("/error-history/provider", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": session.csrfToken,
          },
          body: "{}",
        }),
      );
    } catch (cause: unknown) {
      setProviderError(
        cause instanceof Error
          ? cause.message
          : "Unable to read provider alarm history",
      );
    } finally {
      setProviderPending(false);
    }
  };
  const title = (item: ErrorRecord): string =>
    item.source === "alerts"
      ? incidentTitle({
          kind: item.code as Incident["kind"],
          severity: item.severity,
        } as Incident)
      : tr(titles[item.source] ?? "An error was recorded");
  return (
    <>
      <Heading
        eyebrow={tr("SYSTEM RECORDS")}
        title={tr("Errors and history")}
        description={tr(
          "Review active conditions and retained unsuccessful operations for your workspace.",
        )}
        action={
          <button
            className="button secondary small"
            onClick={reload}
            disabled={loading}
          >
            <RefreshCw size={15} />
            {tr("Refresh records")}
          </button>
        }
      />
      <Link className="text-link command-back" to="/settings/health">
        {tr("Open system health and recovery")}
      </Link>
      {error && <Notice tone="danger">{error}</Notice>}
      {!data && loading && <Loading />}
      {data && (
        <>
          {data.monitor.state === "delayed" && (
            <Notice tone="danger">
              {tr(
                "The operational monitor is overdue. Alert status may be out of date.",
              )}
            </Notice>
          )}
          <BackupNotice status={data.backup} />
          <div className="error-history-stats">
            <Panel title={tr("Active conditions")}>
              <strong className="error-history-number">
                {formatNumber(data.summary.active)}
              </strong>
              <p>
                {tr("{{count}} critical conditions", {
                  count: data.summary.critical,
                })}
              </p>
            </Panel>
            <Panel title={tr("Historical records")}>
              <strong className="error-history-number">
                {formatNumber(data.summary.history)}
              </strong>
              <p>
                {data.summary.firstAt
                  ? tr("Saved since {{time}}", {
                      time: when(data.summary.firstAt, timezone),
                    })
                  : tr("No saved error history")}
              </p>
            </Panel>
          </div>
          <Panel title={tr("Browse error records")}>
            <p className="fine-print">
              {tr(
                "Several records can describe the same incident. A past failed attempt does not mean the problem is active now. History follows your workspace retention policy.",
              )}
            </p>
            <form className="error-history-filters" onSubmit={submit}>
              <label>
                {tr("Show errors")}
                <select
                  value={filter}
                  onChange={(event) => change("filter", event.target.value)}
                >
                  <option value="all">{tr("All records")}</option>
                  <option value="active">{tr("Active only")}</option>
                  <option value="history">{tr("History only")}</option>
                </select>
              </label>
              <label>
                {tr("Error source")}
                <select
                  value={params.get("source") ?? "all"}
                  onChange={(event) => change("source", event.target.value)}
                >
                  <option value="all">{tr("All sources")}</option>
                  {Object.entries(sources).map(([key, text]) => (
                    <option key={key} value={key}>
                      {tr(text)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {tr("Recorded severity")}
                <select
                  value={params.get("severity") ?? "all"}
                  onChange={(event) => change("severity", event.target.value)}
                >
                  <option value="all">{tr("Any severity")}</option>
                  <option value="critical">{tr("Critical")}</option>
                  <option value="warning">{tr("Warning")}</option>
                </select>
              </label>
              <label>
                {tr("Period")}
                <select
                  value={params.get("days") ?? "all"}
                  onChange={(event) => change("days", event.target.value)}
                >
                  <option value="all">{tr("All retained history")}</option>
                  <option value="1">{tr("Last 24 hours")}</option>
                  <option value="7">{tr("Last 7 days")}</option>
                  <option value="30">{tr("Last 30 days")}</option>
                  <option value="90">{tr("Last 90 days")}</option>
                </select>
              </label>
              <label className="error-history-search">
                {tr("Search messages or diagnostic codes")}
                <input
                  type="search"
                  value={search}
                  maxLength={120}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <button className="button secondary" disabled={loading}>
                <Search size={16} />
                {tr("Search records")}
              </button>
            </form>
            <p className="fine-print" role="status">
              {tr("{{count}} matching records", { count: data.total })}
            </p>
            {!data.items.length && (
              <div className="error-history-empty">
                <CheckCircle2 size={26} />
                <h3>
                  {tr(
                    filter === "active"
                      ? "No active conditions match these filters"
                      : "No error records match these filters",
                  )}
                </h3>
                <p>
                  {tr(
                    "Try another source, period or search. Monitoring remains available in System health.",
                  )}
                </p>
              </div>
            )}
            <div className="error-history-list">
              {data.items.map((item) => (
                <details className="error-history-entry" key={item.id}>
                  <summary>
                    <AlertTriangle size={18} />
                    <div>
                      <strong>
                        {item.message ? tr(item.message) : title(item)}
                      </strong>
                      <span>
                        {tr(sources[item.source])} ·{" "}
                        {when(item.occurredAt, timezone, "medium")}
                      </span>
                    </div>
                    <span
                      className={`badge ${item.active ? (item.severity === "critical" ? "failed" : "pending") : "idle"}`}
                    >
                      {tr(
                        item.active
                          ? "Active condition"
                          : item.source === "alerts"
                            ? "Resolved alert"
                            : "Historical record",
                      )}
                    </span>
                  </summary>
                  <div className="error-history-details">
                    <p>{title(item)}</p>
                    <dl className="command-facts">
                      <div>
                        <dt>{tr("Diagnostic code")}</dt>
                        <dd>
                          <code>{item.code}</code>
                        </dd>
                      </div>
                      <div>
                        <dt>{tr("Recorded severity")}</dt>
                        <dd>
                          {tr(
                            item.severity === "critical"
                              ? "Critical"
                              : "Warning",
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>{tr("First recorded")}</dt>
                        <dd>{when(item.occurredAt, timezone, "medium")}</dd>
                      </div>
                      <div>
                        <dt>{tr("Last recorded")}</dt>
                        <dd>{when(item.lastSeenAt, timezone, "medium")}</dd>
                      </div>
                      {item.resolvedAt && (
                        <div>
                          <dt>
                            {tr(
                              item.source === "writes"
                                ? "Cleanup confirmed"
                                : "Condition ended",
                            )}
                          </dt>
                          <dd>{when(item.resolvedAt, timezone, "medium")}</dd>
                        </div>
                      )}
                      {item.device && (
                        <div>
                          <dt>{tr("Inverter")}</dt>
                          <dd>
                            <code>{item.device}</code>
                          </dd>
                        </div>
                      )}
                    </dl>
                    {item.executionId && (
                      <Link
                        className="button secondary small"
                        to={`/activity/${item.executionId}`}
                      >
                        {tr("Open command details")}
                      </Link>
                    )}
                    {item.source === "alerts" && (
                      <Link
                        className="text-link"
                        to="/settings/health?filter=all"
                      >
                        {tr("Open system health and recovery")}
                      </Link>
                    )}
                  </div>
                </details>
              ))}
            </div>
            <div className="readiness-actions">
              {params.has("cursor") && (
                <button
                  className="button secondary"
                  onClick={() => change("filter", filter)}
                >
                  {tr("Newest records")}
                </button>
              )}
              {data.nextCursor && (
                <button
                  className="button secondary"
                  onClick={() => {
                    const next = new URLSearchParams(params);
                    next.set("cursor", data.nextCursor!);
                    setParams(next);
                  }}
                >
                  {tr("Older records")}
                </button>
              )}
            </div>
          </Panel>
          <Panel
            title={tr("SOLARMAN alarm codes")}
            action={
              <button
                className="button secondary small"
                onClick={() => {
                  void refreshProvider();
                }}
                disabled={providerPending}
              >
                <RefreshCw size={15} />
                {tr(
                  providerPending
                    ? "Reading provider history…"
                    : "Read inverter alarm codes",
                )}
              </button>
            }
          >
            <p>
              {tr(
                "This separate provider feed covers the last 12 weeks and shows each alarm code’s latest trigger. It does not confirm whether a fault is still active. Results are cached for five minutes.",
              )}
            </p>
            {providerError && <Notice tone="danger">{providerError}</Notice>}
            {!history && !providerPending && (
              <p className="fine-print">
                {tr(
                  "Read the provider history to see inverter-specific fault names. Browsing saved records does not contact the inverter.",
                )}
              </p>
            )}
            {history && (
              <>
                <p className="fine-print">
                  {tr("Last confirmed check")}:{" "}
                  {when(history.checkedAt, timezone, "medium")}
                </p>
                {history.limited && (
                  <Notice>
                    {tr(
                      "The provider returned more than 200 records. Review the remaining alarm history in SOLARMAN Smart.",
                    )}
                  </Notice>
                )}
                {!history.items.length && (
                  <p>
                    {tr(
                      "No alarm codes were returned for this period. Brief unreported faults remain possible.",
                    )}
                  </p>
                )}
                <div className="error-history-provider">
                  {history.items.map((item) => (
                    <article key={item.id}>
                      <strong>
                        <code>{item.name}</code>
                      </strong>
                      <span>
                        {tr("Last triggered")}:{" "}
                        {when(item.lastTriggeredAt, timezone, "medium")}
                      </span>
                      <span>
                        {tr("Diagnostic code")}: {item.code ?? "—"} ·{" "}
                        {tr(
                          item.level === 2
                            ? "Fault"
                            : item.level === 1
                              ? "Warning"
                              : "Information",
                        )}
                      </span>
                    </article>
                  ))}
                </div>
              </>
            )}
          </Panel>
          {data.backup && data.backup.state !== "healthy" && (
            <BackupHealth status={data.backup} timezone={timezone} />
          )}
          {data.erasure &&
            !["healthy", "idle"].includes(data.erasure.state) && (
              <ErasureHealth status={data.erasure} />
            )}
        </>
      )}
    </>
  );
}
