import { useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CalendarClock } from "lucide-react";
import { Panel, Notice } from "./components";
import { request, isUnconfirmedResponse } from "./api";
import { useWorkspace } from "./context";
import { tr } from "./i18n";
import { when } from "./format";
import type { OutageWatchData, UtilityPreparation } from "./energy-tools-types";

function preparationMessage(code: string | null): string {
  const messages: Record<string, string> = {
    "waiting-provider": "Waiting for a fresh outage confirmation; preparation will retry.",
    "waiting-connection": "Waiting for the inverter connection; the saved reserve remains in place.",
    "waiting-controls": "Device checks must pass before preparation can start.",
    "waiting-hold": "Another battery hold is active. Automatic preparation will wait.",
    "waiting-capacity": "Shared control capacity is busy. Preparation will retry.",
    "waiting-stable-grid": "Waiting for fresh stable grid readings before returning to normal. Your reserve remains held.",
    "too-late": "There was not enough safe preparation time. Review your available battery reserve.",
    "permission-changed": "The approved settings changed. Review and save the outage policy again.",
    "notice-changed-review": "The provider extended the outage. Your reserve stays held; review whether the target is sufficient.",
    "notice-withdrawn": "The provider withdrew this outage. Normal settings will return after stable grid readings.",
    "recovery-required": "Restoration needs attention. Review the inverter's recovery status.",
    "preparation-unconfirmed": "Preparation could not be verified. Review the inverter's recovery status.",
    "manual-override": "A manual control cancelled this automatic preparation.",
    "normal-restored": "Normal settings have been verified and restored.",
  };
  return tr(code ? messages[code] ?? "Review the preparation status before continuing." : "");
}

function UtilityPreparationCard({ job, timezone }: { job: UtilityPreparation; timezone: string }): ReactNode {
  const labels: Record<UtilityPreparation["state"], string> = { planned: "Preparation scheduled", preparing: "Preparing the battery", holding: "Battery reserve held", restoring: "Returning to normal", completed: "Normal settings restored", cancelled: "Preparation cancelled", blocked: "Preparation needs attention", quarantined: "Preparation requires review" };
  return <article className="energy-tools-task">
    <strong>{tr(labels[job.state])} · {job.targetSoc}%</strong>
    <span>{tr("Planned outage")}: {when(job.startsAt, timezone)} → {when(job.endsAt, timezone)}</span>
    {job.state === "planned" && <p>{tr("Charging starts")}: {when(job.chargeAt, timezone)} · {tr("2 kW grid limit")}</p>}
    {job.code && <Notice>{preparationMessage(job.code)}</Notice>}
    {job.prediction.readyBeforeStart === false && ["planned", "preparing"].includes(job.state) && <Notice>{tr("The estimated charge time exceeds the available notice. The target may not be reached before the outage.")}</Notice>}
    {job.prediction.reason === "conservative-reserve" && <p className="fine-print">{tr("There is not enough household history, so this plan uses a conservative full-battery target.")}</p>}
    {job.nextAttemptAt && <p className="fine-print">{tr("Next attempt")}: {when(job.nextAttemptAt, timezone)}</p>}
    {["preparing", "holding", "restoring"].includes(job.state) && <Link className="button secondary" to="/controls/outage">{tr("Review battery preparation")}</Link>}
  </article>;
}

export function OutageWatch({ data, reload }: { data: OutageWatchData; reload: () => void }): ReactNode {
  const { session } = useWorkspace(), timezone = session.tenant.timezone, watch = data.watch;
  const [editing, setEditing] = useState(false), [kind, setKind] = useState<"area" | "supply-point" | "customer-number">("customer-number");
  const [municipality, setMunicipality] = useState(""), [area, setArea] = useState(""), [point, setPoint] = useState("");
  const [areas, setAreas] = useState<{ municipality: string; area: string }[]>([]);
  const [password, setPassword] = useState(""), [consent, setConsent] = useState(false), [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null), [uncertain, setUncertain] = useState(false);
  const [automatic, setAutomatic] = useState(false), [propertyConfirmed, setPropertyConfirmed] = useState(false), [targetMode, setTargetMode] = useState<"calculated" | "full">("calculated");
  const post = async <T,>(path: string, body: object): Promise<T> => request<T>(`/energy/tools/outage-watch${path}`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify(body) });
  const perform = async (action: "save" | "disable" | "check" | "areas"): Promise<void> => {
    if (pending || uncertain) return;
    setPending(true); setMessage(null);
    try {
      if (action === "areas") setAreas(await post("/areas", {}));
      else if (action === "check") {
        const result = await post<{ accepted: boolean; reason?: string }>("/check", {});
        setMessage(result.accepted ? "Outage notices refreshed" : result.reason === "cooldown-or-disabled" ? "Checks are limited to once every five minutes. Refresh the saved state shortly." : "The provider check is unavailable. Use the official portal; no absence of outages has been confirmed.");
      } else {
        await post("", { action, revision: watch?.revision ?? "0", currentPassword: password, consent, reference: kind === "area" ? { kind, municipality, area } : { kind, point }, automatic: action === "save" && automatic, automationConsent: automatic, propertyConfirmed, targetMode });
        setEditing(false); setPoint(""); setConsent(false); setMessage(action === "save" ? "Outage watch enabled. The first read-only check is pending." : "Outage watch disabled");
      }
      reload();
    } catch (cause: unknown) {
      setMessage(cause instanceof Error ? cause.message : "Unable to save the outage watch");
      if (["save", "disable"].includes(action)) setUncertain(isUnconfirmedResponse(cause));
    } finally { setPassword(""); setPending(false); }
  };
  const stale = !watch?.checkedAt || Date.now() - Date.parse(watch.checkedAt) > 6 * 3600000;
  const active = (data.jobs ?? []).some(job => ["planned", "preparing", "holding", "restoring"].includes(job.state));
  return <Panel title={tr("Published power cuts")} action={<CalendarClock size={22} />}>
    <p>{tr("Watch ERM Zapad's published outages and optionally prepare your battery before the power goes off.")}</p>
    <a className="text-link" href={data.sourceUrl} target="_blank" rel="noreferrer">{tr("Open ERM Zapad's official portal")}</a>
    {message && <Notice>{tr(message)}</Notice>}
    {uncertain && <Notice><p>{tr("The change is unconfirmed. Refresh the saved state before trying again.")}</p><button className="button secondary" onClick={async () => {
      setPending(true);
      try { await request("/energy/tools"); reload(); setUncertain(false); setEditing(false); }
      catch (cause: unknown) { setMessage(cause instanceof Error ? cause.message : "Unable to refresh saved state"); }
      finally { setPending(false); }
    }} disabled={pending}>{tr("Refresh saved state")}</button></Notice>}
    {watch?.enabled && <>
      <p><strong>{watch.hint}</strong> · {tr(watch.kind === "area" ? "Area notices only" : watch.kind === "customer-number" ? "Customer-number lookup" : "Supply-point lookup")}</p>
      <p>{tr(watch.automatic ? "Automatic battery preparation is on" : "Notifications only; automatic charging is off")}</p>
      {watch.automatic && <p className="fine-print">{tr(watch.targetMode === "full" ? "Published outages use a 100% grid target." : "The target uses household demand and the solar forecast, from 50% up to 100%.")}</p>}
      {watch.policyCode === "manual-override" && <Notice>{tr("A manual control paused automatic outage preparation. Save the policy again to re-enable it.")}</Notice>}
      {watch.automatic && ["planning-unavailable", "settings-changed"].includes(watch.policyCode ?? "") && <Notice>{tr("An automatic plan cannot currently be confirmed. Review live readings and energy settings.")}</Notice>}
      {watch.checkedAt && <p className="fine-print">{tr("Last confirmed check")}: {when(watch.checkedAt, timezone)}</p>}
      {!watch.attemptedAt && !watch.checkedAt ? <p>{tr("The first check is pending")}</p> : (watch.code && watch.code !== "ready") || stale ? <Notice>{tr("The provider check is unavailable or old. Existing notices may have changed. Confirm the current situation in the official portal.")}</Notice> : !data.notices.length && !active && <p>{tr(watch.kind === "customer-number" ? "No planned outages were returned for this customer number for the next 48 hours. Unannounced faults remain possible." : "No exact matches in the currently published notices. This does not rule out an outage at your address.")}</p>}
      <button className="button secondary" disabled={pending || uncertain} onClick={() => { void perform("check"); }}>{tr(pending ? "Checking…" : "Check published notices")}</button>
      {data.notices.map(notice => <article className="energy-tools-task" key={notice.id}>
        <strong>{notice.detail}</strong><span>{when(notice.startsAt, timezone)} → {when(notice.endsAt, timezone)}</span>
        <p className="fine-print">{tr(notice.scope === "area" ? "Only part of this area may be affected. Confirm your property in the official portal before preparing." : "Confirm this notice and its times with the provider before preparing.")}</p>
        <Link className={`button secondary${stale || watch.code !== "ready" ? " disabled-link" : ""}`} aria-disabled={stale || watch.code !== "ready"} to={`/controls/outage?notice=${notice.id}`}>{tr("Review battery preparation")}</Link>
      </article>)}
    </>}
    {(data.jobs ?? []).filter(job => !["completed", "cancelled"].includes(job.state)).map(job => <UtilityPreparationCard key={job.id} job={job} timezone={timezone} />)}
    <p className="fine-print">{tr("Published plans can change. Automatic preparation keeps your 2 kW grid limit and 100% solar ceiling. Normal settings return after the outage window and at least five minutes of fresh stable grid readings.")}</p>
    {!editing ? <button className="button secondary" disabled={uncertain} onClick={() => { setKind(watch?.kind ?? "customer-number"); setAutomatic(watch?.automatic ?? false); setPropertyConfirmed(watch?.propertyConfirmed ?? false); setTargetMode(watch?.targetMode ?? "calculated"); setEditing(true); }}>{tr(watch?.enabled ? "Edit outage watch" : "Set up an outage watch")}</button> : <form className="energy-tools-form" onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); void perform("save"); }}>
      <label>{tr("Match notices by")}<select value={kind} onChange={event => { setKind(event.target.value as typeof kind); if (event.target.value === "area") setAutomatic(false); }}><option value="customer-number">{tr("ERM Zapad customer number")}</option><option value="area">{tr("Published municipality and area")}</option><option value="supply-point">{tr("Supply-point code from your bill")}</option></select></label>
      {kind === "area" ? <>
        <button type="button" className="button secondary" disabled={pending || uncertain} onClick={() => { void perform("areas"); }}>{tr("Load currently published areas")}</button>
        {areas.length > 0 && <label>{tr("Choose a published area")}<select defaultValue="" onChange={event => { const selected = areas[Number(event.target.value)]; if (selected) { setMunicipality(selected.municipality); setArea(selected.area); } }}><option value="" disabled>{tr("Choose an area")}</option>{areas.map((item, index) => <option key={`${item.municipality}:${item.area}`} value={index}>{item.municipality} · {item.area}</option>)}</select></label>}
        <label>{tr("Published municipality or city district")}<input required maxLength={80} value={municipality} onChange={event => setMunicipality(event.target.value)} /></label>
        <label>{tr("Published settlement or neighbourhood")}<input required maxLength={80} value={area} onChange={event => setArea(event.target.value)} /></label>
        <p className="fine-print">{tr("Use the provider's exact published names. Area matching cannot confirm an individual address.")}</p>
      </> : <>
        <label>{tr(kind === "customer-number" ? "Customer number · 12 digits" : "Supply-point code · 32Z…")}<input required minLength={kind === "customer-number" ? 12 : 16} maxLength={kind === "customer-number" ? 12 : 16} inputMode={kind === "customer-number" ? "numeric" : "text"} autoComplete="off" spellCheck={false} value={point} onChange={event => setPoint(event.target.value)} /></label>
        <p className="fine-print">{tr("The code is encrypted and sent only to ERM Zapad for your check. The portal may return an unsupported response; use its official lookup if so.")}</p>
      </>}
      {kind !== "area" && <>
        <label className="check-label"><input type="checkbox" checked={automatic} onChange={event => setAutomatic(event.target.checked)} />{tr("Automatically charge and hold a reserve for published outages")}</label>
        {automatic && <>
          <label>{tr("Battery preparation target")}<select value={targetMode} onChange={event => setTargetMode(event.target.value as typeof targetMode)}><option value="calculated">{tr("Calculate from consumption and solar forecast")}</option><option value="full">{tr("Always prepare to 100%")}</option></select></label>
          <p className="fine-print">{tr("Charging favours cheap hours when time permits. The reserve stays held through the outage. Manual Stop overrides this automation.")}</p>
          <label className="check-label"><input type="checkbox" required checked={propertyConfirmed} onChange={event => setPropertyConfirmed(event.target.checked)} />{tr("This reference identifies only the property connected to this inverter")}</label>
        </>}
      </>}
      <label className="check-label"><input type="checkbox" required checked={consent} onChange={event => setConsent(event.target.checked)} />{tr("Allow periodic read-only provider checks and a daily notification summary for new notices")}</label>
      <label>{tr("Password to save the outage watch")}<input required type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} /></label>
      <div className="readiness-actions"><button className="button secondary" disabled={pending || uncertain || !password || !consent}>{tr("Save outage watch")}</button>{watch?.enabled && <button type="button" className="button secondary" disabled={pending || uncertain || !password} onClick={() => { void perform("disable"); }}>{tr("Disable outage watch")}</button>}<button type="button" className="button secondary" disabled={pending} onClick={() => { setEditing(false); setPassword(""); setPoint(""); }}>{tr("Cancel")}</button></div>
    </form>}
  </Panel>;
}
