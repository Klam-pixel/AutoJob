# AutoJob implementation plan

The existing search engine owns `Auto applyer/jobs.csv` in Google Drive.
AutoJob in `~/Documents/DEV/AutoJob` handles applications locally. See the
[operating instructions](../README.md) for configuration and commands.

```mermaid
flowchart TD
  CSV["Tracker and job descriptions"] --> Queue["Check status, date and local records"]
  Queue -->|Preview| Report["Counts, next job and review reasons"]
  Queue -->|Apply| Claim["Lock and claim one job"]
  Claim -->|Missing information| Review["Needs review"]
  Claim --> Prepare["Record submitting and prepare file paths"]
  Resume["Original project PDF and optional job cover letter"] --> Codex
  Prepare --> Codex["Codex with Playwright MCP"]
  Codex <-->|Browser control| Browser["Visible Chromium, persistent profile"]
  Codex -->|Blocked or unsupported| Review
  Codex -->|Closed| Failed["Failed"]
  Codex -->|Confirmed| Done["Done"]
  Codex -->|Uncertain or interrupted| Review
```

## 1. Preview the existing queue

- [x] Use `run-apply-to-jobs.sh` from any working directory. Default to a
      read-only preview and reject unknown arguments.
- [x] Implement Drive API reads, a synced CSV source, and a private offline
      snapshot. Require a live data source for application mode.
- [x] Require the CSV columns `company`, `role`, `folder`, `applied_date` and
      `status`. Support quoted commas, line breaks and a byte-order mark.
      Accept only `Not applied` with an empty application date.
- [x] Sort by the newest `YYYY-MM-DD_` folder prefix. Use CSV order for ties
      and put undated folders last.
- [x] Read `Listing` or `Listing link` from `job_description.md` in the matching
      sibling folder. Flag missing, conflicting or ambiguous links and folders.
      Avoid searching for substitute jobs.

The December 27, 2026 preview matched the tracker snapshot. Of 43 rows, 33
were historical, six had listing links, and four needed links. The preview
did not visit or verify the six listings.

## 2. Claim and recover jobs

- [x] Hold an exclusive lock for the application run. Use Drive folder IDs,
      row identity, posting IDs and canonical URLs to detect duplicates.
- [x] Write the current claim to `jobs/in-progress.json`. Verify the tracker
      row, listing, current claim and résumé before starting a run.
- [x] Save outcomes to dated JSON arrays through temporary files and atomic
      renames. Clear the claim after recording the outcome.
- [x] Reconcile interrupted claims against existing archives. Send uncertain
      attempts to review instead of retrying them automatically.
- [x] Support manual confirmation and explicit reopening using attempt IDs.

| Outcome | Local path | Evidence |
| --- | --- | --- |
| Confirmed | `jobs/done/YYYY-MM-DD.json` | Submission confirmation or user confirmation. |
| Manual review | `jobs/needs-review/YYYY-MM-DD.json` | Reason, available link, and next action. |
| Failed | `jobs/failed/YYYY-MM-DD.json` | Definite failure such as a closed posting. |

## 3. Apply through Codex and Playwright MCP

- [x] Use a visible Chromium window and a dedicated persistent profile at
      `.autojob/browser`. Keep saved answers, browser data and records outside
      version control.
- [x] Add `@playwright/mcp` as a pinned dependency.
- [ ] Invoke `codex exec` with a per-run Playwright MCP server configuration
      and the rules in [Apply_to_job.md](../codex/skills/Apply_to_job.md).
      Codex opens the listing, works through standard multi-step application
      forms, fills saved answers and returns a structured outcome. The worker
      keeps the queue, lock, claim and archives, records `submitting` before
      launching Codex, and validates the returned outcome.
- [ ] Provide only `Kyle Meister Resume.pdf` from the project root and, when
      requested, the job-folder cover letter staged to a private temporary
      file. The agent receives exact file paths; there is no post-upload
      byte-level verification in the browser.
- [ ] Stop on job mismatches, sign-in, human verification, site restrictions,
      missing answers, assessments, payment, account creation, uncertain
      results and unsupported application flows. Treat an interrupted or
      ambiguous run as `needs-review` and never retry it automatically.

The worker no longer inspects form controls, applies local bindings or
verifies uploaded bytes with custom browser code. Codex receives the saved
answer values in its prompt, and the confirmation text it reads from the page
is the success evidence.

## 4. Scheduling and release checks

| Check | Result |
| --- | --- |
| Node.js, npm, Codex sign-in and project résumé | Verified locally, including CLI access in a clean shell. |
| Offline queue and recovery tests | Passed with fixture data. |
| Playwright MCP runner | In progress: the runner and offline tests are being updated. No local or live smoke test has passed. |
| Foreground timer | Preview started and stopped successfully. The interval is 600 seconds. |
| LaunchAgent | Property list validated. A temporary preview was denied access to Documents on this Mac. No recurring agent is installed. |
| Live tracker and real employer forms | Pending a synced tracker or local Google authorization. No employer submission has been made. |

- [ ] Update the offline tests for the Codex/Playwright MCP runner and run a
      supervised smoke test against a local fictional form. No live smoke test
      has passed.
- [ ] Connect the current tracker, check that the preview reports a live
      source, and verify saved answers before enabling submissions.
- [ ] Check a representative employer form in a supervised run. Confirm
      the selected role, attachment, and recorded outcome.
- [ ] If background execution is needed, verify `npm run agent -- check`
      under the logged-in Mac account, including that Codex can start
      Playwright MCP and Chromium there, before installing a LaunchAgent.
      The foreground timer works independently of LaunchAgent permissions.

## 5. Move the tracker to Neon

- [x] Install [the one-table schema](../db/schema.sql) in Neon. Verify the 25
      columns, five indexes, three check constraints and timestamp trigger.
- [x] Test fresh installs, upgrades from Muse, repeat installs and the
      [single-job claim query](../db/claim-next.sql) in isolated PostgreSQL.
- [ ] Connect Muse and the Mac worker to the same table. Keep previews
      read-only. Reconcile CSV rows and local submission history before
      enabling Neon claims. Leave imported jobs idle until explicitly queued.
- [ ] Use the existing `listingKey` helper for `job_key` when a posting URL is
      available. Review duplicates and uncertain prior submissions before
      switching the worker from CSV to Neon.
- [ ] Match the row ID, attempt ID and expected state on each worker update.
      Persist `submitting` before launching Codex. On confirmation, record
      `applied_date`, `submitted_at` and `confirmation`, then set `status` to
      `applied` and `automation_status` to `completed` in the same transaction.
      Route uncertain results to `needs_review`. Never retry a submission
      because a database write failed.
