# AutoJob worker

The Node.js worker uses the same Neon `public.applications` table as Muse.
See the [operating instructions](../README.md) for setup and commands.

## Queue and submission

1. Load `DATABASE_URL` from the project environment. Each operation uses a
   scoped PostgreSQL pool. Browser work holds no database transaction open.
2. Read the tracker and local history, including prior posting identifiers.
   Preview lists eligible and idle jobs using a plain SELECT. It leaves both
   the database and the filesystem unchanged.
3. Queue an idle, saved job only by explicit request. Validate its HTTPS
   listing and fill a missing posting key using `listingKey`. Guard against
   concurrent edits with the database timestamp.
4. On `--apply`, acquire the local lock and reconcile any interrupted claim.
   Check the résumé, answers and Codex availability before claiming a ready
   job. [claim-next.sql](../db/claim-next.sql) selects one eligible row with
   `FOR UPDATE SKIP LOCKED` and immediately writes a fresh attempt UUID.
5. Save that UUID in `jobs/in-progress.json`. Check for changed details,
   invalid links, duplicate postings and résumé changes. Before launching
   Codex, require the same row, attempt, revision and processing state.
   Record `submitting` in Neon and the local journal.
6. Use the local Playwright MCP server and the
   [application rules](../codex/skills/Apply_to_job.md). Codex checks the
   employer, role and location, fills saved answers and returns a structured
   outcome. A result without confirmation cannot count as a successful
   submission.
7. Archive the outcome locally before updating Neon. A confirmed result
   writes the application date, submission timestamp, confirmation and both
   statuses in one guarded statement. A definite failure or uncertain result
   keeps the application unsubmitted in the tracker and requires review.

## Interruptions

A local journal with no result becomes a review item on the next application
run. With an archived result, the worker only synchronizes that result.
A matching completed update is recognized even if the connection dropped
before the worker received the response. A newer attempt is never overwritten.
Claims abandoned before the local journal was saved are available for manual
resolution after 30 minutes. Reopening requires an explicit user decision.

## Verification

- `npm test` runs the schema, connection handling, queue, duplicate checks,
  guarded transitions, failure recovery and Codex adapter tests on fictional
  data. Database writes use isolated PGlite instances.
- `npm run db:check` checks read access to the live schema with `LIMIT 0`.
- `./run-apply-to-jobs.sh --dry-run` verifies the actual queue and its order.
  Only a live application run can verify a real employer form.
- `npm run agent -- check` verifies preview access in the macOS login session
  before installing a schedule.
