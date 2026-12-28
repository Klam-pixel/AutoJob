-- AutoJob and Muse share one tracker. Installing this file does not queue jobs.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Original Muse columns, also used for a fresh install.
CREATE TABLE IF NOT EXISTS public.applications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company text NOT NULL,
  role text NOT NULL,
  location text,
  pay text,
  source text,
  job_url text,
  folder text,
  status text NOT NULL DEFAULT 'saved'
    CHECK (status IN ('saved', 'applied', 'interview', 'offer', 'not_selected', 'withdrawn')),
  applied_date date,
  next_step text,
  next_step_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Existing rows keep their status and start with automation disabled.
ALTER TABLE public.applications
  ADD COLUMN IF NOT EXISTS job_key text,
  ADD COLUMN IF NOT EXISTS job_description text,
  ADD COLUMN IF NOT EXISTS automation_status text NOT NULL DEFAULT 'idle'
    CHECK (automation_status IN ('idle', 'queued', 'processing', 'submitting',
                                 'completed', 'failed', 'needs_review')),
  ADD COLUMN IF NOT EXISTS priority smallint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  ADD COLUMN IF NOT EXISTS attempt_id uuid,
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS confirmation text,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz;

CREATE INDEX IF NOT EXISTS applications_status_idx ON public.applications (status);
CREATE INDEX IF NOT EXISTS applications_applied_date_idx ON public.applications (applied_date DESC);

-- A missing key is allowed for historical or manually entered applications.
CREATE UNIQUE INDEX IF NOT EXISTS applications_job_key_key ON public.applications (job_key);
CREATE INDEX IF NOT EXISTS applications_queue_idx
  ON public.applications (priority DESC, created_at DESC, id DESC)
  WHERE automation_status = 'queued' AND status = 'saved' AND applied_date IS NULL;

CREATE OR REPLACE FUNCTION public.update_application_timestamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER applications_update_timestamp
  BEFORE UPDATE ON public.applications
  FOR EACH ROW EXECUTE FUNCTION public.update_application_timestamp();

COMMIT;
