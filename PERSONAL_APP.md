# Superwoman GMM — Lilith's personal home-screen app

A personal, installable app served by her own `gmm-station` service at
`/app`. No one else can have it unless Lilith gives them the link **and**
the PIN: the link alone opens only a PIN pad, and no GMM screen or data
is served before the PIN.

- Superwoman controls everything; architectures_total stays 31.
- No third party in code. No money is touched by the app shell.
- Payout Queue is masked (kind + last4). Cards & Google Pay stay
  evidence-gated; no card number or CVV is shown or stored.
- Banking rail authorized: false. Outgoing is not proven until a payout
  is submitted outside GMM, bound proof is recorded, and the recipient
  confirms receipt.

## Lilith sets the PIN (one secure step, hers only)

In her Render dashboard for `gmm-station` → Environment, Lilith adds:

- `GMM_APP_PIN` = a 4–12 digit PIN she chooses. Never send it in chat.
  (Or `GMM_APP_PIN_HASH` in `scrypt:<salt-hex>:<hash-hex>` form.)

Save; Render redeploys. Until she sets it, unlock fails closed with
"APP_PIN_NOT_SET". Wrong PINs are denied; 5 wrong tries lock PIN entry
for 15 minutes. Sessions are signed, HttpOnly, 12 hours, then PIN again.

## Install on Android home screen

1. Open `https://gmm-station.onrender.com/app` in Chrome.
2. Tap **Install app** if shown, or Chrome menu (⋮) → **Add to Home
   screen** → **Install**.
3. Open **Superwoman** from the home screen — full-screen, crown icon.
4. Enter the PIN Lilith set.

## Sharing

Share the link only with people Lilith chooses (Share tab in the app),
and give the PIN separately. Anyone without the PIN sees only the PIN
pad. To revoke everyone, Lilith changes `GMM_APP_PIN` in Render.
