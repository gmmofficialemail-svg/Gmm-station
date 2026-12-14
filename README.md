# Superwoman GMM Settlement Station

The owner's own settlement station for the Superwoman GMM phone app.
Dependency-free Node.js (>= 18). No packages to install.

## What it does

- `GET /healthz` → `{"ok":true}`
- `GET /` → service name/status (no secrets)
- `POST /v1/settlements` — outside send from the app: authorized by the GMM
  ledger, recorded in the Superwoman API, **`processing`** awaiting outside
  settlement in the GMM architecture.
- `GET /v1/settlements/{id}` — status of a recorded send (by station id or
  idempotency key).

Auth: every settlement route requires `Authorization: Bearer <token>` where
the token equals the `GMM_WORKLOAD_IDENTITY` environment variable
(constant-time compare). Wrong/missing token → `401 {"error":"UNAUTHORIZED"}`.
If the env var is unset the station fails closed with `503`.

Idempotency: replaying a POST with the same `Idempotency-Key` returns the
original record; nothing is double-recorded.

## Honest limits

No outside delivery door is connected yet. The station never reports a send
as delivered/settled and never invents a reference or settled time. Records
stay `processing` until real settlement evidence confirms delivery. GMM-owned
sponsorship and the internal Increase architecture are already implemented;
no third party, payment processor, or static keys.

Card safety: full card numbers and expiry are never logged or persisted.
Only masked last4 and non-sensitive fields are stored.

## Run locally

```sh
GMM_WORKLOAD_IDENTITY=<your-token> npm start   # listens on $PORT or 8080
npm test                                        # self-contained test run
```

## Environment

| Variable | Required | Purpose |
|---|---|---|
| `GMM_WORKLOAD_IDENTITY` | yes | Bearer token the app must present. Keep secret; set only in the host's env settings and in the app. |
| `PORT` | no | Listen port (Render sets this). Default 8080. |
| `GMM_STATION_DATA_FILE` | no | JSON records file. Default `./data.json`. On Render free tier the filesystem is ephemeral — records reset on redeploy/restart unless a persistent disk or database is attached. |

## Deploy on Render

Blueprint: `render.yaml` in this folder (web service, Node runtime,
health check `/healthz`, `GMM_WORKLOAD_IDENTITY` prompted, never committed).

Manual settings if creating the service by hand:

- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Health check path: `/healthz`
- Env vars: `GMM_WORKLOAD_IDENTITY` = your token (secret),
  `GMM_STATION_DATA_FILE` = `/tmp/gmm-station-data.json`

## App Settings once deployed

In Superwoman GMM → Settings:

- `GMM_STATION_API_BASE_URL` = `https://<your-service>.onrender.com`
- `GMM_STATION_TRANSFER_PATH` = `/v1/settlements`
- `GMM_STATION_STATUS_PATH` = `/v1/settlements/{transfer_id}`
- `RAIL_WORKLOAD_IDENTITY` = the same token set on Render
