/**
 * Welcome/GMM card-slot usability — FAIL-CLOSED.
 * Four slots, shared Welcome/GMM Checking, no per-card balance;
 * $150,000 limits (sponsor credit limit NOT_ACTIVE) are not
 * balances. The Visa application is waiting for Visa's decision:
 * no external issuer adapter, no activation, no purchase
 * authorization, no Google tokenization. Env is never evidence.
 */
export type CardKind = "DEBIT" | "CREDIT";
export type CardState =
  | "BLOCKED_PENDING_VISA_DECISION"
  | "INACTIVE"
  | "SUSPENDED";
export type PurchaseDecision = "DECLINED";

export interface CardReference {
  slot: 1 | 2 | 3 | 4;
  kind: CardKind;
}
export interface Purchase {
  amountMinor: number;
  currency: string;
  merchantId: string;
  idempotencyKey: string;
}
export interface IssuerResult {
  success: false;
  state: CardState;
  reason: string;
  visaApplicationStatus: "waiting_decision";
}
export interface AuthorizationResult {
  decision: PurchaseDecision;
  reason: string;
  holdPlaced: false;
  debitedMinor: 0;
}

const blocked = (): IssuerResult => ({
  success: false,
  state: "BLOCKED_PENDING_VISA_DECISION",
  reason: "VISA_APPLICATION_WAITING_DECISION",
  visaApplicationStatus: "waiting_decision"
});

export class GmmCardUsabilityService {
  async verify(): Promise<IssuerResult> { return blocked(); }
  async activate(): Promise<IssuerResult> { return blocked(); }
  async checkUsability(): Promise<IssuerResult> { return blocked(); }
  async authorize(): Promise<AuthorizationResult> {
    return {
      decision: "DECLINED",
      reason: "VISA_APPLICATION_WAITING_DECISION",
      holdPlaced: false,
      debitedMinor: 0
    };
  }
}
