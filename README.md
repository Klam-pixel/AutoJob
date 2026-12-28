# AutoJob

AutoJob reads the `jobs.csv` tracker maintained by your existing search engine.
It can handle one application at a time in a visible Chromium window on your
Mac. The worker hands browser control to Codex through Playwright MCP, using a
dedicated persistent profile at `.autojob/browser`. Every résumé upload uses
the unchanged `Kyle Meister Resume.pdf` beside this README. The worker never
downloads résumés from Google Drive.

## Environment settings

AutoJob reads the optional `.env` beside `package.json` on each run. Use
[.env.example](.env.example) as a template for a new file. Keep credentials
in the Git-ignored `.env`. Shell values take precedence over `.env`, followed
by `.autojob/config.json` for the tracker, model and Codex CLI settings.

## Neon tracker

Muse and AutoJob share the `public.applications` table design. The schema is
installed in Neon. The Mac worker still reads the CSV and keeps local records.
Adding a row in Neon does not start an application.

Set `DATABASE_URL` to the Neon PostgreSQL connection string in `.env` and run
`npm run db:check` to verify access to `public.applications`. This read-only
check returns no job rows. The CSV worker and previews work without a database
connection.

For a new database or an existing copy of the original Muse tracker, run
[db/schema.sql](db/schema.sql) in the Neon SQL Editor. You can run it again
without resetting existing jobs. It leaves the tracker empty on a fresh
install and preserves existing rows on upgrade.

- `status` tracks the application in Muse. It defaults to `saved`.
- `automation_status` tracks the worker. It defaults to `idle`. Only explicitly
  queued jobs with `status = 'saved'` and no application date or submission
  timestamp are eligible.
- `job_key` identifies a posting. Reuse the same key across imports to
  prevent duplicates. Historical rows can leave it null.

[db/claim-next.sql](db/claim-next.sql) is a separate **write** for the future
worker. It claims one eligible row by priority, then newest creation time
and highest ID. Keep it out of setup and previews. To test both SQL files
in a temporary local database, run `node --test test/schema.test.js`.

## Preview the queue

From `~/Documents/DEV/AutoJob`, run the following command.

```sh
./run-apply-to-jobs.sh
```

The default is `--dry-run`. It reports the source, next job, and reasons for
skipping rows or requesting help. It opens no employer sites, changes no job
records, and makes no submissions. Add `--json` to get structured output.

**Check the first line.** An offline snapshot shows the last imported data.
It cannot refresh itself or submit applications. A job listed as ready has a
saved link. The position may have closed since the search ran.

## Connect the CSV tracker

The source on Drive is `Auto applyer/jobs.csv`. This Mac project is `AutoJob`.
The search engine keeps its folder structure and remains responsible for the
tracker. AutoJob reads it without changing any rows.

Choose one source for live use.

1. **Synced folder.** Set `trackerPath` in `.autojob/config.json` to the
   absolute path of the synced `jobs.csv`. Preserve its sibling job folders.
   You can also use `AUTOJOB_TRACKER_PATH` for one run. If you already sync
   the tracker and its folders directly into the project, AutoJob detects
   `./jobs.csv` automatically. Verify that the local copy is current.
2. **Drive API.** The tracker ID is already in this Mac's private configuration.
   Enable the Drive API and create a [Desktop OAuth client](https://developers.google.com/identity/protocols/oauth2/native-app)
   for your account. Save the downloaded client JSON as `.autojob/client.json`.
   Run `npm run drive:login`, open the printed Google link, and authorize the
   connection. The [read-only Drive scope](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
   allows reading files across the account. AutoJob uses it for this tracker,
   folder metadata, matching job descriptions, and requested cover letters.

An explicit CSV path takes priority, followed by an authorized Drive client,
then `./jobs.csv`, then the preview snapshot. A failed live read stops the run.
Chat access to Drive does not automatically sign in the Mac worker.

## Review your answers

Open `.autojob/answers.json` locally. It contains saved facts for form fields.
Use strings for text or exact dropdown answers. Use the full checkbox label
as a key with the boolean `true` only for consent you explicitly give.
Leave uncertain answers out. This fictional example shows the format.

```json
{
  "firstName": "Robin",
  "lastName": "Example",
  "fullName": "Robin Example",
  "email": "robin@example.org",
  "phone": "202-555-0100"
}
```

Codex receives the job details and the saved answers so it can type those
values into the form through Playwright MCP. The model sees the answer values,
and a live page can display them to the employer as soon as fields are filled.
Leave uncertain answers out.

## Run applications

**`--apply` can submit a real job application.** Check the preview and saved
answers first. No schedule is enabled by installing dependencies.

| Command | Effect |
| --- | --- |
| `./run-apply-to-jobs.sh --apply` | Process one job now. |
| `./run-apply-to-jobs.sh --watch` | Preview now and every ten minutes while Terminal is open. |
| `./run-apply-to-jobs.sh --watch --apply` | Process up to one job now and every ten minutes. |
| `./run-apply-to-jobs.sh --review` | List unresolved attempts, reasons, links, and attempt IDs. |
| `./run-apply-to-jobs.sh --mark-done ATTEMPT_ID` | Record a submission you confirmed yourself. |
| `./run-apply-to-jobs.sh --reopen ATTEMPT_ID` | Allow another attempt after you verified there was no submission. |

Stop a foreground timer with **Ctrl-C**. The worker records `submitting`
before launching Codex. If a run is interrupted or returns an ambiguous
result, the attempt goes to `needs-review` and is never retried automatically.

### When you need to step in

Codex follows direct application links and works through standard multi-step
application forms via Playwright MCP. Only the project résumé and an optional
cover letter from the job folder are provided for upload. Codex stops for
sign-in, human verification, site restrictions, missing answers, assessments,
payment, account creation, unsupported flows, or an uncertain result. Each
review item is skipped on later runs so other jobs can proceed. The persistent
browser profile keeps a manual sign-in for later runs, but it does not solve
CAPTCHAs automatically.

For a missing link, correct the listing in the job folder, then reopen the
attempt. For a possible submission, check the employer portal or confirmation
email before deciding. The local archives in `jobs/done/`, `jobs/failed/`,
and `jobs/needs-review/` preserve the submission history. Keep them when
updating the project to avoid repeats.

## macOS scheduling

Use the Terminal timer if macOS denies background access to the project in
Documents. `npm run agent -- check` tests a temporary, read-only LaunchAgent
and unloads it. Installation also checks access before creating a schedule.

| Command | Effect |
| --- | --- |
| `npm run agent -- print` | Show the proposed property list. |
| `npm run agent -- install` | Start a ten-minute preview schedule. |
| `npm run agent -- install --apply` | Start a live schedule with an immediate first run. |
| `npm run agent -- status` | Inspect the loaded job. |
| `npm run agent -- pause` | Disable and unload the job. |
| `npm run agent -- resume` | Reload the installed mode, including live mode if selected. |

The agent runs in the logged-in Mac session. Check `.autojob/worker.log` and
`.autojob/error.log`. It sets `/opt/homebrew/bin` on `PATH` and uses an absolute
Codex CLI path. Update `codex` in `.autojob/config.json` after an editor update
if that path changes. Reinstall the agent to pick up a new CLI path.

## Fresh checkout

Use Node.js 22 or newer, npm, and a signed-in Codex CLI. From the project root,
install the dependencies and browser and run the offline tests. The tests use
fictional data and an isolated browser profile; they do not visit a real
employer.

```sh
npm ci
npm run browser:install
npm test
mkdir -p -m 700 .autojob
codex login status
```

Playwright MCP is included as a pinned dependency and is started automatically
for each Codex run.

A fresh checkout needs its own résumé, saved answers, and private
`.autojob/config.json`. Use `trackerPath` for a synced file or `trackerId`
for the file ID in the Drive URL. Optional keys are `codex` for the CLI path
and `model` for a supported Codex model. Keep all credentials and personal
files out of Git.

See the [implementation notes and verification checklist](docs/plan.md).
