-- Worker only. This changes one queued job to processing. Never run for preview.
WITH candidate AS (
  SELECT id
  FROM public.applications
  WHERE automation_status = 'queued'
    AND status = 'saved'
    AND applied_date IS NULL
    AND submitted_at IS NULL
  ORDER BY priority DESC, created_at DESC, id DESC
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
UPDATE public.applications AS a
SET automation_status = 'processing',
    attempt_count = a.attempt_count + 1,
    attempt_id = gen_random_uuid(),
    claimed_at = now(),
    last_error = NULL
FROM candidate
WHERE a.id = candidate.id
RETURNING a.*;
