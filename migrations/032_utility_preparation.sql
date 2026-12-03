ALTER TABLE energy_outage_watches DROP CONSTRAINT energy_outage_watches_reference_kind_check;
ALTER TABLE energy_outage_watches ADD CHECK(reference_kind IN('supply-point','customer-number','area'));
ALTER TABLE energy_outage_notices DROP CONSTRAINT energy_outage_notices_scope_check;
ALTER TABLE energy_outage_notices ADD CHECK(scope IN('supply-point','customer-number','area'));
ALTER TABLE energy_outage_notices ADD UNIQUE(tenant_id,id);

ALTER TABLE energy_outage_watches
  ADD COLUMN automatic boolean NOT NULL DEFAULT false,
  ADD COLUMN property_confirmed boolean NOT NULL DEFAULT false,
  ADD COLUMN target_mode text NOT NULL DEFAULT 'calculated' CHECK(target_mode IN('calculated','full')),
  ADD COLUMN approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN approval_binding text,
  ADD COLUMN energy_revision bigint,
  ADD COLUMN profile_hash text,
  ADD COLUMN approved_at timestamptz,
  ADD COLUMN policy_code text,
  ADD CHECK(NOT automatic OR(enabled AND NOT quarantined AND reference_kind<>'area' AND property_confirmed
    AND approved_by IS NOT NULL AND approval_binding IS NOT NULL AND approval_binding ~ '^[a-f0-9]{64}$'
    AND energy_revision IS NOT NULL AND energy_revision>0 AND profile_hash IS NOT NULL
    AND profile_hash ~ '^[a-f0-9]{64}$' AND approved_at IS NOT NULL));

CREATE TABLE energy_utility_jobs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  watch_id uuid NOT NULL,
  notice_id uuid NOT NULL,
  watch_revision bigint NOT NULL CHECK(watch_revision>0),
  account_id uuid NOT NULL,
  device text NOT NULL,
  binding text NOT NULL CHECK(binding ~ '^[a-f0-9]{64}$'),
  control_epoch bigint NOT NULL CHECK(control_epoch>=0),
  energy_revision bigint NOT NULL CHECK(energy_revision>0),
  profile_hash text NOT NULL CHECK(profile_hash ~ '^[a-f0-9]{64}$'),
  target_soc integer NOT NULL CHECK(target_soc BETWEEN 50 AND 100),
  charge_at timestamptz NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK(ends_at>starts_at),
  prediction jsonb NOT NULL,
  state text NOT NULL CHECK(state IN('planned','preparing','holding','restoring','completed','cancelled','blocked','quarantined')),
  preparation_id uuid,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  code text,
  restore_after timestamptz,
  grid_first_at timestamptz,
  grid_last_at timestamptz,
  grid_last_upload_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(tenant_id,watch_id) REFERENCES energy_outage_watches(tenant_id,id),
  FOREIGN KEY(tenant_id,notice_id) REFERENCES energy_outage_notices(tenant_id,id),
  FOREIGN KEY(tenant_id,account_id) REFERENCES solarman_accounts(tenant_id,id),
  UNIQUE(tenant_id,id),
  UNIQUE(watch_id,watch_revision,notice_id)
);
CREATE INDEX energy_utility_job_due ON energy_utility_jobs(state,charge_at,next_attempt_at);

ALTER TABLE outage_preparations ADD COLUMN utility_job_id uuid;
ALTER TABLE outage_preparations ADD FOREIGN KEY(tenant_id,utility_job_id) REFERENCES energy_utility_jobs(tenant_id,id);
ALTER TABLE outage_preparations DROP CONSTRAINT outage_preparations_purpose_check;
ALTER TABLE outage_preparations ADD CHECK(purpose IN('outage','night','utility'));
DO $$ DECLARE entry record; BEGIN
  FOR entry IN SELECT conname FROM pg_constraint WHERE conrelid='outage_preparations'::regclass
    AND contype='c' AND pg_get_constraintdef(oid) LIKE '%energy_plan_id%' LOOP
    EXECUTE format('ALTER TABLE outage_preparations DROP CONSTRAINT %I',entry.conname);
  END LOOP;
END $$;
ALTER TABLE outage_preparations ADD CONSTRAINT outage_preparation_purpose_binding CHECK(
  (purpose='outage' AND energy_plan_id IS NULL AND utility_job_id IS NULL AND ends_at IS NULL AND planned_windows IS NULL) OR
  (purpose='night' AND NOT test AND energy_plan_id IS NOT NULL AND utility_job_id IS NULL AND ends_at IS NOT NULL AND planned_windows IS NOT NULL AND jsonb_typeof(planned_windows)='array' AND jsonb_array_length(planned_windows)=8) OR
  (purpose='utility' AND NOT test AND energy_plan_id IS NULL AND utility_job_id IS NOT NULL AND ends_at IS NOT NULL AND planned_windows IS NOT NULL AND jsonb_typeof(planned_windows)='array' AND jsonb_array_length(planned_windows)=8)
);
