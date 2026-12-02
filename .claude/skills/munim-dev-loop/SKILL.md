---
name: munim-dev-loop
description: Full local dev loop for Munim — start API server, start frontend, test in browser, commit, and push to GitHub. Covers the exact PowerShell commands for Windows with known failure fixes.
---

# Munim — local dev loop

Working directory for all commands: `C:\Users\Abhishek Anand\OneDrive\Documents\Projects\Analytics Platform\Munim`

## 1 — Start the API server

**Always start via `api-supervisor.cmd` (repo root, git-ignored) — never a bare `node --env-file=.env ...`.**
`.env`'s `DATABASE_URL` is permanently broken (points at `helium`, an internal host
unreachable from Windows — fingerprint: `getaddrinfo ENOTFOUND helium`). The real DB connection
(prod Neon) lives in `.env.local`, which only `api-supervisor.cmd` loads (two `--env-file` flags,
`.env.local` second so it wins). A bare single-env-file command WILL fail login with that
ENOTFOUND error — that's not a new bug, don't re-diagnose it, switch to the supervisor. See
[[munim-dev-setup]].

```powershell
Start-Process cmd -ArgumentList '/c','api-supervisor.cmd' -WorkingDirectory "C:\Users\Abhishek Anand\OneDrive\Documents\Projects\Analytics Platform\Munim"
```

The supervisor sets `PORT=8089` (not `.env`'s `PORT=8080`) and auto-restarts on crash — 8089 is
the port to use everywhere below, including the frontend's `API_PORT`.

Check it started: `Select-String "listening" api-server.log` should show port 8089 within ~5 seconds.
Logs: `api-server.log` / `api-server.err.log` / `api-server.supervisor.log` (restart history).

If `api-supervisor.cmd` doesn't actually launch (no error, but nothing ever listens on 8089 —
seen from Claude Code's own PowerShell tool at least once), fall back to backgrounding node
directly with both env-file flags: see [[munim-dev-setup]]'s "Fallback if api-supervisor.cmd
won't launch" for the exact command. You lose auto-restart-on-crash, but login works.

If the dist is stale, rebuild first:
```powershell
pnpm --filter @workspace/api-server run build
```

## 1b — Start the Python data service

Without this, every `/api/network/*`, `/api/stores/*`, `/api/inventory/*` call 502s and the
boards render empty. It runs locally — the CSVs it reads live in `data/` and are committed.

```powershell
& "C:\Users\Abhishek Anand\.claude\skills\munim-dev-loop\scripts\start-data-service.ps1"
```

Ports: **local 8091**, **deployed 8099**. `.env`'s
`DATA_SERVICE_URL` must match whatever port you bind locally. The api-server's internal
fallback is 8099, which is why a local run on 8091 needs the env var.

Verify: `curl http://127.0.0.1:8091/health` → `{"status":"ok"}`

## 2 — Start the frontend

```powershell
$env:API_PORT = "8089"
pnpm --filter @workspace/web run dev
```

Note the port Vite prints (e.g. `http://localhost:25441`). Open that in the browser.

**If Vite fails with `Cannot find module @rollup/rollup-win32-x64-msvc`:**
The pnpm-workspace.yaml overrides were reset. Fix:
```powershell
# Check the overrides section — remove these three lines if present:
# '@tailwindcss/oxide>@tailwindcss/oxide-win32-x64-msvc': '-'
# lightningcss>lightningcss-win32-x64-msvc: '-'
# rollup>@rollup/rollup-win32-x64-msvc: '-'
pnpm install   # re-run after editing
```

## 3 — Test checklist

Run through these in the browser before pushing:

- [ ] Login with `founder@example.com` / the password from your own `.env.local`
  - If the request errors with `ENOTFOUND helium`: you started the server without
    `.env.local` — use `api-supervisor.cmd` (step 1), not a bare `node --env-file=.env`.
  - If login **500s** with `The endpoint has been disabled. Enable it using the API and retry.`
    → the shared prod Neon endpoint itself is disabled — ask Abhishek to re-enable it at
    console.neon.tech (Claude has no console access). This is rare now that dev also points at
    prod Neon; see [[munim-dev-setup]] for the other, less common DB failure fingerprints.
- [ ] Dashboard loads with **real numbers** — if metric cards error, the data service isn't running (step 1b)
  - `/api/v3/*` spec-driven boards (Sales, Inventory & Cash, Product Catalogue, Sales Live) now
    render locally too (fixed 2026-08-31 — see [[munim-dev-setup]]'s MATERIALIZATION section).
    If one still shows `Cannot read properties of undefined` or never leaves "Preparing cached
    views", check the api-server log for `Materialization job failed` — a burst of `Data
    service 409` right after restarting the data-service is expected and self-resolves in
    ~30s; anything else is a real regression. Restarting the data-service to pick up a Python
    change always requires an api-server restart too, or nothing re-materializes.
- [ ] Pulse page: switch between R1–R7 via the dropdown — each should load without snapping back to R1
- [ ] DeliveryPanel: "Stop delivering" → "Start delivering" cycle completes (check Network tab for 200/201)
- [ ] No console errors unrelated to the 502 data service calls

## 4 — Commit and push

```powershell
git add <specific files>   # never `git add -A` — .env must stay untracked
git status                 # confirm .env and .env.example are NOT staged
git commit -m "Your message"
git push origin main
```

Deployment is on Fly (`fly.*.toml` at the repository root); the deploy workflows are not
part of this snapshot.

## Scripts

See `scripts/` in this skill directory for reusable helpers.
- `start-api.ps1` — one-shot: kill 8089, rebuild if needed, start via `api-supervisor.cmd`
