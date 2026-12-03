import test from "node:test";
import assert from "node:assert/strict";
import {
  verifyRelease,
  assertRollbackCompatibility,
} from "../scripts/release.mjs";

const expected = {
  directory: "/releases/new",
  sha: "b".repeat(40),
  index: '<script src="/assets/new.js"></script>',
};

test("rollback preserves customer-reference outage policies and their physical recovery obligations", () => {
  assert.throws(() => assertRollbackCompatibility(["032_utility_preparation.sql"], ["031_energy_assistant.sql"]), /preserves utility outage automation/);
  assert.doesNotThrow(() => assertRollbackCompatibility(["032_utility_preparation.sql"], ["032_utility_preparation.sql"]));
});

test("rollback cannot bypass enrolled passkeys or discard customer terms acceptance", () => {
  for (const version of ["028_passkeys.sql", "029_service_terms.sql"]) {
    assert.throws(() => assertRollbackCompatibility([version], []), /Rollback requires a release/);
    assert.doesNotThrow(() => assertRollbackCompatibility([version], [version]));
  }
});

test("rollback preserves durable night retries and buffered charging admission", () => {
  assert.throws(() => assertRollbackCompatibility(["027_energy_start_retry.sql"], ["026_energy_failed_start.sql"]), /preserves night charging retries/);
  assert.doesNotThrow(() => assertRollbackCompatibility(["027_energy_start_retry.sql"], ["027_energy_start_retry.sql"]));
});

test("rollback preserves energy assistant archive, erasure and reminder handling", () => {
  assert.throws(() => assertRollbackCompatibility(["025_energy_experience.sql"], ["024_energy_planning.sql"]), /supports energy assistant/);
  assert.doesNotThrow(() => assertRollbackCompatibility(["025_energy_experience.sql"], ["025_energy_experience.sql"]));
});

test("a rollback cannot run a release that cannot read Web Push storage", () => {
  assert.throws(
    () =>
      assertRollbackCompatibility(
        ["021_notifications.sql", "022_web_push.sql"],
        ["021_notifications.sql"],
      ),
    /supports Web Push/,
  );
  assert.doesNotThrow(() =>
    assertRollbackCompatibility(
      ["021_notifications.sql"],
      ["021_notifications.sql"],
    ),
  );
  assert.doesNotThrow(() =>
    assertRollbackCompatibility(
      ["021_notifications.sql", "022_web_push.sql"],
      ["021_notifications.sql", "022_web_push.sql"],
    ),
  );
});
const running = {
  cwd: "/releases/new",
  script: "/releases/new/src/server.mjs",
  status: "online",
  health: { status: "ok", release: "b".repeat(40) },
  index: expected.index,
};

test("rollback cannot discard night planning or its native restoration deadlines", () => {
  assert.throws(
    () =>
      assertRollbackCompatibility(
        ["023_outage_preparation.sql", "024_energy_planning.sql"],
        ["023_outage_preparation.sql"],
      ),
    /supports energy planning/,
  );
  assert.doesNotThrow(() =>
    assertRollbackCompatibility(
      ["024_energy_planning.sql"],
      ["024_energy_planning.sql"],
    ),
  );
});

test("a healthy version number cannot hide PM2 running files from the old release", () => {
  assert.throws(
    () =>
      verifyRelease(expected, {
        ...running,
        cwd: "/releases/old",
        script: "/releases/old/src/server.mjs",
      }),
    /directory/,
  );
  assert.throws(
    () =>
      verifyRelease(expected, {
        ...running,
        script: "/releases/old/src/server.mjs",
      }),
    /directory/,
  );
});

test("release verification rejects a stale served page or incorrect health", () => {
  assert.throws(
    () =>
      verifyRelease(expected, {
        ...running,
        index: '<script src="/assets/old.js"></script>',
      }),
    /served page/,
  );
  assert.throws(
    () =>
      verifyRelease(expected, {
        ...running,
        health: { status: "ok", release: "a".repeat(40) },
      }),
    /health/,
  );
});

test("matching process files, health and frontend pass release verification", () => {
  assert.doesNotThrow(() => verifyRelease(expected, running));
});

test("rollback cannot discard persistent outage preparation state", () => {
  assert.throws(
    () => assertRollbackCompatibility(["023_outage_preparation.sql"], []),
    /supports outage preparation/,
  );
  assert.doesNotThrow(() =>
    assertRollbackCompatibility(
      ["023_outage_preparation.sql"],
      ["023_outage_preparation.sql"],
    ),
  );
});
