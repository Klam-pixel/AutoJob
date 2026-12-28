# AutoJob

Use the repository's Node.js worker and local Playwright integration for applications.
Keep preview mode free of browser actions, queue writes, and submissions.
Use fictional data and an isolated browser profile for the test suite.

When planning form actions, follow `codex/skills/Apply_to_job.md`. The worker
owns the tracker, records, and final submission check. The only résumé input
is the unchanged `Kyle Meister Resume.pdf` in the project root. Never fetch
résumés from Drive. Keep applicant data, tokens, and browser state out of Git.
