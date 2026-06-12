# arete-runner

Headless scheduler for [Arete](https://douglasrag.com) pipelines. This repo is
**public on purpose** — it contains no secrets, only code. Each user's private
`arete-backend` repo runs a workflow that checks this out, points it at their data
(`ARETE_DATA_DIR`), runs due pipelines, and commits state back to their repo.

Secrets come from the backend repo's GitHub Actions Secrets at run time.

`npm ci && ARETE_DATA_DIR=/path/to/backend npm run schedule:run`
