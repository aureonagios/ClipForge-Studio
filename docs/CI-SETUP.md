# Enabling CI

The CI workflow lives in this repo as **`.github/clipforge-ci.yml`** instead of
`.github/workflows/ci.yml`.

**Why:** the GitHub App that performed the initial push of this repository is
scoped to `Contents: write` only. GitHub rejects any write into
`.github/workflows/` from an installation without the separate `workflows: write`
permission — the push fails with:

```
403 Resource not accessible by integration
POST /repos/<owner>/<repo>/git/trees
```

Every other file in the repository pushed successfully, so this is the only file
held back.

**To turn CI on — one command:**

```bash
mv .github/clipforge-ci.yml .github/workflows/ci.yml
git add -A && git commit -m "ci: enable GitHub Actions workflow" && git push
```

**Or** grant the GitHub App the `workflows: write` permission in its
installation settings and re-run the push script — the file then lands in the
right place automatically.

## What the workflow does

`.github/clipforge-ci.yml` runs the same checks that were verified locally when
this platform was built:

| Step | Command | What it proves |
| --- | --- | --- |
| Typecheck API | `npm -w @clipforge/api run typecheck` | the Express + SQLite API compiles clean |
| Typecheck dashboard | `npm -w @clipforge/dashboard run typecheck` | the React dashboard compiles clean |
| Unit tests | `npm -w @clipforge/api run test` | 20/20 pipeline + integration tests pass |
| Build dashboard | `npm -w @clipforge/dashboard run build` | Vite production bundle succeeds |
| Smoke test | `node scripts/smoke-test.mjs` | a synthetic video is cut to 1080×1920 shorts and served over HTTP |

The smoke test needs `ffmpeg` on the runner, which the workflow installs
explicitly.
