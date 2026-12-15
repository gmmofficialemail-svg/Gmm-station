# Superwoman GMM Delivery Station

Everything under Superwoman: the owner's own delivery station for the Superwoman GMM phone app.
Dependency-free Node.js (>= 18). No packages to install.

## What it does

- `GET /healthz` → `{"ok":true}`
- `GET /` → service name/status (no secrets)
- `POST /v1/settlements` — send from the phone app: Superwoman authorizes it,
  gets the money from the ledger after the funders/stations put it in,
  records it in the Superwoman API, executes it, and delivers it external.
  **`processing`** — submitted, delivery in progress by Superwoman.
- `GET /v1/settlements/{id}` — status of a recorded send (by station id or
  idempotency key).
- **Notification window (receiving inbox)** — some receivers send a
  notification, not a receipt, so the window stays open:
  `POST /v1/notifications` (aliases `/notifications`, `/v1/webhooks`,
  `/webhook`, `/v1/notification-callback`, …) accepts a signed
  (`X-GMM-Signature` HMAC) or bearer-authorized receiving notification,
  stores it sanitized, and joins it to a settlement by explicit id,
  reference, or exact amount+currency+destination last4. A delivered-type
  notification (received/delivered/credited/…) carrying a real reference +
  event timestamp marks that one settlement delivered by Superwoman and
  fires the status callback. Unmatched/ambiguous notifications wait in the
  inbox (`202`) and join retroactively when their settlement is created.
  `GET /v1/notifications` lists the inbox (`?joined=true|false`,
  `?settlement_id=`); `GET /v1/notifications/{id}` reads one. Notifications join to their settlement when they fly in.

Auth: every settlement route requires `Authorization: Bearer <token>` where
the token equals the `GMM_WORKLOAD_IDENTITY` environment variable
(constant-time compare). Wrong/missing token → `401 {"error":"UNAUTHORIZED"}`.
If the env var is unset the station fails closed with `503`.

Idempotency: replaying a POST with the same `Idempotency-Key` returns the
original record; nothing is double-recorded.

## Owner rules — everything under Superwoman

- Everything is under Superwoman. From the phone app, the owner hits send
  and Superwoman goes: Superwoman does the talking, walking, driving,
  sending, authorizing, execution, and delivery. She can fly.
- Superwoman authorizes the money. Superwoman gets the money out of the
  ledger after the funders/stations put the money in. Superwoman records it
  in the Superwoman API. Superwoman executes. Superwoman delivers external.
- Three architectures under Superwoman: Superwoman architecture, Increase architecture, and Increase Superwoman architecture (integrated). No payment processors, no static keys, sponsorship integration.
- Architectures are dimensional: each architecture is implemented into
  every space it needs — phone app, station endpoint, Superwoman API,
  architecture — more than one space, never just one.
- No third parties. No payment processor. No static keys.
- Status fields stay honest: `processing` while Superwoman is delivering,
  `delivered` with reference/settled_at when delivery joins.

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
