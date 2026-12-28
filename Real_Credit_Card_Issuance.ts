/**
 * Welcome/GMM card slots — no credit-card issuance while the Visa
 * application is waiting for Visa's decision.
 *
 * GMM does not manufacture card credentials (no local PAN/CVV), has
 * no external issuer API, and never marks a slot active or usable.
 * Four slots draw on shared Welcome/GMM Checking (no per-card
 * balance); $150,000 limits and the NOT_ACTIVE sponsor credit
 * limit are limits, never balances. Env is never issuer evidence.
 */
export interface GMMCardSlot {
  slot: 1 | 2 | 3 | 4;
  status: "BLOCKED_PENDING_VISA_DECISION";
  last4: null;
  balanceMinor: null;
  perTransactionLimitMinor: 15000000;
  dailyLimitMinor: 15000000;
  sponsorCreditLimitMinor: 15000000;
  sponsorCreditLimitStatus: "NOT_ACTIVE";
  limitsAreBalances: false;
  spendableOnNetwork: false;
  googlePayProvisioned: false;
}

export const GMM_CARD_SLOTS: readonly GMMCardSlot[] = Object.freeze(
  ([1, 2, 3, 4] as const).map((slot) => Object.freeze({
    slot,
    status: "BLOCKED_PENDING_VISA_DECISION" as const,
    last4: null,
    balanceMinor: null,
    perTransactionLimitMinor: 15000000 as const,
    dailyLimitMinor: 15000000 as const,
    sponsorCreditLimitMinor: 15000000 as const,
    sponsorCreditLimitStatus: "NOT_ACTIVE" as const,
    limitsAreBalances: false as const,
    spendableOnNetwork: false as const,
    googlePayProvisioned: false as const
  }))
);

export class SuperwomanCardIssuance {
  async issue(): Promise<never> {
    throw new Error("CARD_ISSUANCE_BLOCKED_PENDING_VISA_DECISION");
  }
  async activate(): Promise<never> {
    throw new Error("CARD_ACTIVATION_BLOCKED_PENDING_VISA_DECISION");
  }
  async getCard(): Promise<never> {
    throw new Error("CARD_NOT_ISSUED_VISA_APPLICATION_WAITING");
  }
  async getCredentials(): Promise<never> {
    throw new Error("CARD_CREDENTIALS_NOT_ISSUED_NO_LOCAL_PAN_CVV");
  }
  slots(): readonly GMMCardSlot[] { return GMM_CARD_SLOTS; }
}
