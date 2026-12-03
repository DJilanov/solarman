import test from "node:test";
import assert from "node:assert/strict";
import { energyProfile, energyWeather } from "./fixtures/energy.mjs";
import { planUtilityPreparation, utilityGridObservation, utilityGridStable } from "../src/energy-utility-plan.mjs";

const now = Date.parse("2026-12-03T10:00:00Z");
const notice = { starts_at: "2026-12-04T07:00:00Z", ends_at: "2026-12-04T15:00:00Z" };
const rows = [{ observed_at: new Date(now).toISOString(), soc: 50, load_w: 1000, pv_w: 0, grid_w: 1000, battery_w: 0 }];

test("utility preparation reserves enough charging time, prefers cheap hours and exposes conservative history assumptions", () => {
  const result = planUtilityPreparation(energyProfile(), rows, [], notice, "calculated", now);
  assert.equal(result.targetSoc, 100);
  assert.equal(result.reason, "conservative-reserve");
  assert.equal(result.currentSoc, 50);
  assert.ok(result.chargeHours > 5 && result.chargeHours < 6);
  assert.ok(result.chargeKwh > 10);
  assert.ok(Date.parse(result.chargeAt) >= Date.parse("2026-12-03T20:00:00Z"));
  assert.ok(Date.parse(result.chargeAt) + result.chargeHours * 3600000 <= Date.parse(notice.starts_at) - 30 * 60000);
  assert.equal(result.gridChargeKw, 2);
  assert.equal(result.readyBeforeStart, true);
});

test("short notice is marked insufficient without claiming an unreachable reserve or inventing fresh readings", () => {
  const result = planUtilityPreparation(energyProfile(), rows, [], { startsAt: new Date(now + 3600000).toISOString(), endsAt: new Date(now + 4 * 3600000).toISOString() }, "full", now);
  assert.equal(result.readyBeforeStart, false);
  assert.equal(Date.parse(result.chargeAt), now);
  assert.throws(() => planUtilityPreparation(energyProfile(), [], [], notice, "full", now), /Fresh/);
  assert.throws(() => planUtilityPreparation(energyProfile(), [{ ...rows[0], observed_at: new Date(now - 11 * 60000).toISOString() }], [], notice, "full", now), /Fresh/);
});

test("calculated outage targets use measured household demand and conservative forecast solar", () => {
  const history = Array.from({ length: 577 }, (_, index) => ({ observed_at: new Date(now - (576 - index) * 300000).toISOString(), soc: 60, load_w: 3000, pv_w: 0, grid_w: 3000, battery_w: 0, sampling_seconds: 300 }));
  const profile = energyProfile(), solar = energyWeather(now).slots;
  const cloudy = planUtilityPreparation(profile, history, solar, notice, "calculated", now);
  const sunny = planUtilityPreparation(profile, history, solar.map(slot => ({ ...slot, lowKw: 5 })), notice, "calculated", now);
  assert.equal(cloudy.reason, "calculated-reserve");
  assert.ok(cloudy.targetSoc > sunny.targetSoc);
  assert.equal(sunny.targetSoc, 50);
  assert.equal(planUtilityPreparation(profile, history, solar.map(slot => ({ ...slot, lowKw: 5 })), notice, "full", now).targetSoc, 100);
});

test("utility restoration requires distinct fresh stable grid observations after the published end", () => {
  const reading = at => ({ collectedAt: new Date(at), deviceState: 1, points: [
    { key: "INV_ST1", value: "Grid", unit: "" },
    ...["R_EPS_V", "S_EPS_V", "T_EPS_V"].map(key => ({ key, value: "230", unit: "V" })),
  ] });
  const first = utilityGridObservation({}, reading(now), now);
  assert.equal(utilityGridObservation(first, reading(now), now + 300000), null);
  const next = { ...first, ...utilityGridObservation(first, reading(now + 300000), now + 300000), ends_at: new Date(now + 300000).toISOString() };
  assert.equal(utilityGridStable(next, now + 300000), true);
  assert.equal(utilityGridStable({ ...next, ends_at: new Date(now + 600000).toISOString() }, now + 300000), false);
  assert.equal(utilityGridStable(next, now + 16 * 60000), false);
  for (const change of [r => { r.deviceState = 2; }, r => { r.points[0].value = "Off-grid"; }, r => { r.points[2].value = "195"; }, r => { r.points[2].unit = "kV"; }]) {
    const changed = reading(now + 600000); change(changed);
    const observation = utilityGridObservation(next, changed, now + 600000);
    assert.equal(observation.grid_first_at, null);
    assert.equal(observation.grid_last_at, null);
  }
  const gap = utilityGridObservation(next, reading(now + 30 * 60000), now + 30 * 60000);
  assert.equal(gap.grid_first_at, new Date(now + 30 * 60000).toISOString());
});
