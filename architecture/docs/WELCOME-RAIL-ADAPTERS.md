# Welcome rail adapters (v38)

Model: GMM inside -> Welcome to Any and Everything Banking (outside
recognition / third party / external bank in the pathway out, dispatch authority; not a designated bank, not interface-only) ->
destination. `welcome-rail-adapters.js` is only the submission
transport from Welcome to a real rail. Welcome dispatch is configured
in code; with no rail env the signed packet + Nacha file are ready for
authenticated download and nothing is submitted, settled, or credited.

## Select one adapter

`GMM_WELCOME_RAIL_ADAPTER` = one of:

| Adapter | Submits | Required env (names only) | Notes |
|---|---|---|---|
| `manual_nacha_download` (default) | No | — | Authenticated `GET /v1/superwoman/welcome-dispatch/:reference/nacha` (+`/packet`); submit through the ODFI/bank channel that issued the Welcome numbers. |
| `ach_nacha_https` | Yes | `GMM_WELCOME_ACH_FILE_URL` + one of `GMM_WELCOME_ACH_SIGNING_KEY` / `GMM_WELCOME_ACH_BEARER_TOKEN` | POSTs the Nacha file as `text/plain`; metadata + HMAC (`timestamp.body`) or bearer auth in headers. Ack must echo `nacha_sha256`. |
| `ach_nacha_sftp` | Yes (OpenSSH sftp) | `GMM_WELCOME_ACH_SFTP_HOST`, `_USERNAME`, `_REMOTE_DIR`, `_HOST_KEY_SHA256`, `_KNOWN_HOSTS_PATH`, `_PRIVATE_KEY_PATH`, `GMM_WELCOME_NACHA_COMPANY_ID` | Atomic temp+rename upload, pinned host key. Upload = submitted to bank drop only, not accepted/credited. |
| `rtp_https` / `fednow_https` | Yes | `GMM_WELCOME_RTP_URL` / `GMM_WELCOME_FEDNOW_URL` + signing key or bearer | Signed pacs.008 packet under Welcome; ack = submission only. |
| `wire_https` | Yes | `GMM_WELCOME_WIRE_URL` + signing key or bearer | Signed Fedwire packet under Welcome; ack = submission only. |
| `generic_bank_api` | Yes | `GMM_WELCOME_BANK_API_URL` + one of `GMM_WELCOME_BANK_API_SIGNING_KEY` / `GMM_WELCOME_BANK_API_BEARER_TOKEN` | Signed JSON `welcome_dispatch_packet` (incl. Nacha file). Legacy `GMM_OUTSIDE_DISPATCH_URL` / `GMM_OUTSIDE_DISPATCH_SIGNING_KEY` / `GMM_OUTSIDE_DISPATCH_TIMEOUT_MS` map here when no adapter is selected. |
| `venmo_ach_direct_deposit` | Yes, via ACH/generic transport above | transport env above | Venmo has no third-party handle-payout API usable here: a handle alone fails closed. Real path = ACH to the recipient's Venmo direct-deposit routing + full account, typed same-request with `destination_kind=venmo_direct_deposit`. Credit only when it shows in Venmo (bound evidence). |
| `paypal_capability_only` | Never | — | PayPal is capability-source only (`paypal_authority: false`): no env connects PayPal as a rail, PayPal holds no GMM money and does no GMM payouts. |

Optional Nacha originator config (issued by the ODFI/bank):
`GMM_WELCOME_NACHA_COMPANY_ID` (usually EIN-based),
`GMM_WELCOME_NACHA_COMPANY_NAME`, `GMM_WELCOME_NACHA_SEC_CODE`
(PPD/CCD/WEB/TEL), `GMM_WELCOME_NACHA_ENTRY_DESCRIPTION`,
`GMM_WELCOME_NACHA_EFFECTIVE_OFFSET_DAYS` (banking days, default 1,
skips Sat/Sun; federal holidays + ODFI cutoff are the ODFI's rules).
`GMM_WELCOME_RAIL_TIMEOUT_MS` bounds submission (1–60s).
`GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST=1` allows loopback HTTP for
local tests only and is refused when `NODE_ENV=production`; never
set it on Render.

## Ack contract (submitted rule)

`submitted` flips only on a bound acknowledgement: HTTP success plus
`acknowledged:true` or `status` in accepted/submitted/acknowledged,
an `ack_reference` (or `provider_reference`), an echo of this
dispatch's `reference` or `idempotency_key`, an echo of
`amount_minor` (and `currency` if present), and `nacha_sha256`
matching when present — required echo for `ach_nacha_https`. A bare
`{status:'accepted', ack_reference:'x'}` is rejected
(`DISPATCH_ACK_NOT_BOUND_*`), reserve held exact, retry with the same
idempotency key. Ack = submission only: destination credit/settled
still requires bound signed destination evidence
(`POST /v1/superwoman/complete-out-v34/evidence`).

## What code cannot grant (real-world gates)

Env values alone do not create a rail. Connecting a real rail also
needs, from the bank/ODFI that issued the Welcome numbers: ACH
origination approval for the Welcome account, the originator/company
ID, the file/API endpoint + issued auth, funding/settlement
arrangement and exposure limits, cutoff times, and return/NOC +
reconciliation feeds. Until those exist and an ack + destination
credit are observed, money-out is not proven. No values belong in
code, git, or chat — Render env / secret store only.
