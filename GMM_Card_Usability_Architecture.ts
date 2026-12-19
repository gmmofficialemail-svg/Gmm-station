/**
 * GMM CARD USABILITY ARCHITECTURE
 * Debit + Credit
 *
 * Backend only.
 * No PAN/CVV storage.
 * No simulated issuer approvals.
 */

type CardKind = "DEBIT" | "CREDIT";

type CardState =
  | "NOT_CONNECTED"
  | "PENDING_VERIFICATION"
  | "INACTIVE"
  | "ACTIVE"
  | "SUSPENDED";

type PurchaseDecision =
  | "APPROVED"
  | "DECLINED"
  | "PENDING";

interface CardReference {
  cardRef: string;       // Provider-issued token/reference
  accountRef: string;    // Provider account reference
  kind: CardKind;
}

interface Purchase {
  amountMinor: number;
  currency: string;
  merchantId: string;
  idempotencyKey: string;
}

interface IssuerResult {
  success: boolean;
  state: CardState;
  issuerReference?: string;
  reason?: string;
}

interface AuthorizationResult {
  decision: PurchaseDecision;
  authorizationRef?: string;
  reason?: string;
}

/**
 * Implement this interface using the actual
 * bank or issuer's documented API.
 */
interface CardIssuerAdapter {
  verifyCard(card: CardReference): Promise<IssuerResult>;

  activateCard(
    card: CardReference,
    verificationSession: string
  ): Promise<IssuerResult>;

  authorizePurchase(
    card: CardReference,
    purchase: Purchase
  ): Promise<AuthorizationResult>;

  getCardStatus(
    card: CardReference
  ): Promise<IssuerResult>;
}

/**
 * Separate issuer adapters.
 * They must not share assumed activation rules.
 */
interface GmmCardProviders {
  debitIssuer: CardIssuerAdapter;
  creditIssuer: CardIssuerAdapter;
}

/**
 * GMM card control service.
 */
class GmmCardUsabilityService {
  constructor(
    private providers: GmmCardProviders
  ) {}

  private issuer(kind: CardKind): CardIssuerAdapter {
    return kind === "DEBIT"
      ? this.providers.debitIssuer
      : this.providers.creditIssuer;
  }

  async verify(
    card: CardReference
  ): Promise<IssuerResult> {
    return this.issuer(card.kind).verifyCard(card);
  }

  async activate(
    card: CardReference,
    verificationSession: string
  ): Promise<IssuerResult> {
    if (!verificationSession) {
      throw new Error("ISSUER_VERIFICATION_REQUIRED");
    }

    const issuer = this.issuer(card.kind);

    const verification = await issuer.verifyCard(card);

    if (!verification.success) {
      return {
        success: false,
        state: "PENDING_VERIFICATION",
        reason: verification.reason ??
          "ISSUER_VERIFICATION_FAILED"
      };
    }

    return issuer.activateCard(
      card,
      verificationSession
    );
  }

  async checkUsability(
    card: CardReference
  ): Promise<IssuerResult> {
    const result = await this.issuer(
      card.kind
    ).getCardStatus(card);

    if (!result.success || result.state !== "ACTIVE") {
      return result;
    }

    return result;
  }

  async authorize(
    card: CardReference,
    purchase: Purchase
  ): Promise<AuthorizationResult> {
    if (
      !purchase.idempotencyKey ||
      !purchase.merchantId ||
      !Number.isSafeInteger(purchase.amountMinor) ||
      purchase.amountMinor <= 0
    ) {
      throw new Error("INVALID_PURCHASE");
    }

    const status = await this.checkUsability(card);

    if (!status.success || status.state !== "ACTIVE") {
      return {
        decision: "DECLINED",
        reason: "CARD_NOT_CONFIRMED_ACTIVE"
      };
    }

    return this.issuer(card.kind)
      .authorizePurchase(card, purchase);
  }
}
