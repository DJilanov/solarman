import { planOutage } from "./energy-tools-model.mjs";
import { energyIntervals, energyTariff } from "./energy-time.mjs";

/** @param {object} profile @param {object[]} rows @param {object[]} solar @param {object} notice @param {'calculated'|'full'} mode @param {number} [now] @returns {object} */
export function planUtilityPreparation(profile, rows, solar, notice, mode, now = Date.now()) {
  const start = Date.parse(notice.starts_at ?? notice.startsAt), end = Date.parse(notice.ends_at ?? notice.endsAt);
  if (!["calculated", "full"].includes(mode) || !Number.isFinite(start) || !Number.isFinite(end) || start <= now || start > now + 7 * 86400000 || end <= start || end - start > 72 * 3600000)
    throw new Error("The outage must be a future, bounded published window");
  const latest = rows.at(-1), capacity = profile.battery.capacityKwh;
  if (!latest || !Number.isFinite(Date.parse(latest.observed_at)) || now - Date.parse(latest.observed_at) > 10 * 60000 || Date.parse(latest.observed_at) > now + 30000)
    throw new Error("Fresh battery readings are required for outage planning");
  if (!Number.isFinite(capacity) || capacity <= 0 || !Number.isFinite(latest.soc) || latest.soc < 0 || latest.soc > 100)
    throw new Error("Valid battery capacity and charge are required");
  let prediction, reason = mode === "full" ? "full-reserve" : "calculated-reserve";
  try { prediction = planOutage(profile, rows, solar, { start, end, mode: "household", essentialW: null }, now); }
  catch (error) {
    if (error.message !== "More household readings are required; use an essential-load estimate") throw error;
    prediction = { targetSoc: 100, feasible: false, shortfallKwh: null, solarCoverage: 0 }; reason = "conservative-reserve";
  }
  const targetSoc = mode === "full" ? 100 : Math.max(50, Math.min(100, Math.ceil(prediction.targetSoc)));
  // Normal self-use may consume today's excess before preparation starts.
  const baselineSoc = Math.min(latest.soc, profile.battery.reserveSoc);
  const powerKw = Math.min(2, profile.battery.gridChargeKw), efficiency = profile.battery.chargeEfficiency;
  if (!Number.isFinite(powerKw) || powerKw <= 0 || !Number.isFinite(efficiency) || efficiency <= 0 || efficiency > 1)
    throw new Error("Verified grid charging limits are required");
  const chargeKwh = Math.max(0, capacity * (targetSoc - baselineSoc) / 100) / efficiency;
  const duration = chargeKwh / powerKw * 3600000, latestStart = start - duration - 30 * 60000;
  const earliest = now;
  let chargeAt = Math.max(earliest, latestStart), cost = Infinity;
  const candidates = new Set([earliest, Math.max(earliest, latestStart)]);
  for (let at = Math.ceil(earliest / 900000) * 900000; at <= latestStart; at += 900000) candidates.add(at);
  for (const at of candidates) {
    if (at > latestStart && latestStart >= earliest) continue;
    const until = Math.min(start, at + duration);
    const candidateCost = until <= at ? 0 : energyIntervals(at, until).reduce((sum, slot) => sum + slot.hours * powerKw * energyTariff(profile, slot.start).buy, 0);
    if (candidateCost < cost - 1e-8 || Math.abs(candidateCost - cost) <= 1e-8 && at > chargeAt) { cost = candidateCost; chargeAt = at; }
  }
  return { ...prediction, targetSoc, currentSoc: latest.soc, reason, chargeKwh, chargeHours: duration / 3600000,
    chargeAt: new Date(chargeAt).toISOString(), startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString(),
    estimatedCost: Number.isFinite(cost) ? cost : 0, currency: profile.tariff.currency,
    readyBeforeStart: chargeAt + duration <= start, gridChargeKw: powerKw, source: "erm-zapad", estimated: true };
}

/** @param {object} previous @param {import('./telemetry.mjs').ProviderReading} reading @param {number} [now] @returns {object|null} */
export function utilityGridObservation(previous, reading, now = Date.now()) {
  const uploaded = reading.collectedAt.getTime();
  if (previous.grid_last_upload_at && uploaded <= Date.parse(previous.grid_last_upload_at)) return null;
  const points = new Map(reading.points.map(point => [point.key, point]));
  const valid = reading.deviceState === 1 && now - uploaded <= 10 * 60000 && uploaded <= now + 30000 &&
    points.get("INV_ST1")?.value.trim().toLowerCase() === "grid" &&
    ["R_EPS_V", "S_EPS_V", "T_EPS_V"].every(key => {
      const point = points.get(key), value = Number(point?.value);
      return point?.unit === "V" && point.value.trim() !== "" && Number.isFinite(value) && value >= 207 && value <= 253;
    });
  const continuous = previous.grid_last_at && uploaded - Date.parse(previous.grid_last_at) <= 15 * 60000;
  return { grid_last_upload_at: reading.collectedAt.toISOString(), grid_first_at: valid ? continuous && previous.grid_first_at ? previous.grid_first_at : reading.collectedAt.toISOString() : null,
    grid_last_at: valid ? reading.collectedAt.toISOString() : null };
}

/** @param {object} job @param {number} [now] @returns {boolean} */
export function utilityGridStable(job, now = Date.now()) {
  const first = Date.parse(job.grid_first_at), last = Date.parse(job.grid_last_at);
  return Number.isFinite(first) && Number.isFinite(last) && last - first >= 5 * 60000 &&
    now - last <= 10 * 60000 && last <= now + 30000 && last >= Date.parse(job.restore_after ?? job.ends_at) && now >= Date.parse(job.restore_after ?? job.ends_at);
}
