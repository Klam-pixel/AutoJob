# AutoJob

AutoJob uses the `public.applications` table in Neon as its only job tracker.
The Node.js worker runs on your Mac. It handles one queued job at a time
through Codex and Playwright MCP in a dedicated browser profile. Every résumé
upload uses the unchanged `Kyle Meister Resume.pdf` in this directory.

## Preview, queue and apply

From the project root, verify the connection and list your jobs.

```sh
npm run db:check
./run-apply-to-jobs.sh --dry-run
```

The connection check reads the tracker schema without returning job rows.
The default command is a read-only preview. It shows job IDs, the next queued
job, issues that need review, and saved jobs that are still idle. It opens
no browser, creates no claims and submits nothing. The worker stops if it
cannot reach Neon.

**Queue one job** using the numeric ID from the preview. These examples use
fictional job 42. Choose the command that matches your listing.

```sh
# The job already has a verified job_url.
./run-apply-to-jobs.sh --queue 42

# If the link is missing, supply the exact HTTPS posting URL instead.
./run-apply-to-jobs.sh --queue 42 'https://jobs.example.org/vacancy/99'
```

Queueing updates the saved row in Neon. It does not open a browser. An active
live schedule can pick up the job on its next run. Check the preview again
to confirm which job is next. A ready job has a usable link, but the worker
has not visited the posting yet.

```sh
./run-apply-to-jobs.sh --dry-run
```

**The following command can submit a real application.** Check the next job,
your résumé and your saved answers first.

```sh
./run-apply-to-jobs.sh --apply
```

If the queue is empty, the command reports `idle`. A saved job stays idle
until explicitly queued. A run may instead resolve a local interruption or
record an invalid listing for review. It stops after handling that attempt.

## Setup

Use Node.js 22 or newer, npm and a signed-in Codex CLI. From a fresh checkout,
install dependencies and run the fictional offline tests.

```sh
npm ci
npm run browser:install
npm test
mkdir -p -m 700 .autojob
codex login status
```

- Set `DATABASE_URL` in the private `.env` beside `package.json`. Use
  [.env.example](.env.example) as a template. The worker needs read and
  update access to `public.applications`. Shell settings override `.env`
  in foreground runs. The database URL stays out of the Codex subprocess
  environment and the LaunchAgent property list.
- For a new database or an older Muse table, install [db/schema.sql](db/schema.sql)
  once in the Neon SQL Editor. It preserves existing jobs. The worker never
  runs schema changes at startup.
- Put your original `Kyle Meister Resume.pdf` in the project root. Optionally
  put one PDF whose name ends with `Cover Letter.pdf` in the local job
  directory named by the row's `folder` field. This directory is optional
  and must be a direct child of the project root.
- Set `AUTOJOB_MODEL` or `CODEX_BIN` in `.env` if needed. The optional
  `.autojob/config.json` provides defaults with the keys `model` and `codex`.
- Keep credentials, answers, browser state and private files out of Git.

### Saved answers

Create `.autojob/answers.json` with verified facts only. Use strings for text
and exact dropdown answers. Use the full checkbox label as a key with the
boolean `true` only for consent you explicitly give. Leave uncertain answers
out. This example is fictional.

```json
{
  "firstName": "Robin",
  "lastName": "Example",
  "fullName": "Robin Example",
  "email": "robin@example.org",
  "phone": "202-555-0100"
}
```

Codex receives the job details, saved answer values and upload paths.
A live page can share information with the employer as soon as fields are filled.
The dedicated browser profile is in `.autojob/browser`. The worker stops for
sign-in, verification, unsupported forms, missing answers and uncertain results.

## Tracker and recovery

Only rows with `status = 'saved'`, `automation_status = 'queued'` and null
`applied_date` and `submitted_at` are eligible. The highest priority comes
first, then the newest creation time and highest ID. `job_url` must point
to the specific posting. An existing `job_key` is preserved. The worker
derives missing keys from the posting URL to help detect duplicates.

The worker claims one row, records `submitting` before starting Codex, and
requires a visible confirmation to record `applied` and `completed`. A closed
posting can become `failed`. An ambiguous result goes to `needs_review`.
Neither state is automatically retried.

| Command | Effect |
| --- | --- |
| `./run-apply-to-jobs.sh --review` | List unresolved attempts and their IDs. |
| `./run-apply-to-jobs.sh --mark-done ATTEMPT_ID` | Record a submission you verified yourself. |
| `./run-apply-to-jobs.sh --reopen ATTEMPT_ID` | Requeue a job after you verified **no submission** occurred. |
| `./run-apply-to-jobs.sh --watch` | Preview every ten minutes until Ctrl-C. |
| `./run-apply-to-jobs.sh --watch --apply` | Process at most one job every ten minutes, starting immediately. |

Append `--json` to a single-run command for structured output. Check the
employer portal or confirmation email before resolving any uncertain attempt.
Correct missing information in Neon before reopening.

Keep the private `jobs/` directory. It contains a recovery journal and dated
archives under `done/`, `failed/` and `needs-review/`. If a database write
fails after the browser run, the next application run reconciles the local
result before claiming any other job. An abandoned remote claim with no
local journal appears in review after 30 minutes.

## macOS scheduling

| Command | Effect |
| --- | --- |
| `npm run agent -- print` | Show the proposed property list. |
| `npm run agent -- check` | Run a temporary preview in the login session. |
| `npm run agent -- install` | Install a ten-minute preview schedule. |
| `npm run agent -- install --apply` | Install a live schedule with an immediate first run. |
| `npm run agent -- status` | Inspect the loaded job. |
| `npm run agent -- pause` | Disable and unload the job. |
| `npm run agent -- resume` | Reload the installed mode, including live mode if selected. |

Scheduled runs read the project's `.env` directly. Use the foreground timer
if macOS denies access to the project under Documents. Logs are in
`.autojob/worker.log` and `.autojob/error.log`. Reinstall a live agent if
the absolute Codex CLI path changes. No schedule starts when you install
dependencies.

See the [worker implementation and verification notes](docs/plan.md).
