/**
 * SUPERWOMAN GMM
 * REAL CREDIT CARD ISSUANCE & CREDENTIAL PROVISIONING
 *
 * Production integration architecture.
 *
 * Issuer supplies:
 * - Card number
 * - Expiration date
 * - CVV/CVC
 * - Card activation
 * - Credit facility
 *
 * GMM does not manufacture card credentials.
 */

export interface GMMCardholder {
  customerId: string;
  issuerCustomerId: string;
}

export interface GMMCardProgram {
  programId: string;
  issuerId: string;
  approved: boolean;
}

export interface CardIssuanceRequest {
  cardholder: GMMCardholder;
  program: GMMCardProgram;
  idempotencyKey: string;
}

export interface IssuedCard {
  issuerCardId: string;
  status: "PENDING" | "ACTIVE" | "DECLINED";
  last4?: string;
  expirationMonth?: number;
  expirationYear?: number;
  creditLimit?: number;
  currency: string;
}

export interface SecureCredentialSession {
  sessionId: string;
  presentationUrl: string;
  expiresAt: string;
}

export interface RealCardIssuer {
  verifyProgram(
    programId: string
  ): Promise<boolean>;

  issueCard(
    request: CardIssuanceRequest
  ): Promise<IssuedCard>;

  activateCard(
    issuerCardId: string
  ): Promise<IssuedCard>;

  retrieveCard(
    issuerCardId: string
  ): Promise<IssuedCard>;

  createSecureCredentialSession(
    issuerCardId: string,
    customerAuthorization: string
  ): Promise<SecureCredentialSession>;
}

export class SuperwomanCardIssuance {

  constructor(
    private readonly issuer: RealCardIssuer
  ) {}

  async issue(
    request: CardIssuanceRequest
  ): Promise<IssuedCard> {

    if (!request.cardholder.issuerCustomerId) {
      throw new Error("ISSUER_CUSTOMER_REQUIRED");
    }

    if (!request.program.approved) {
      throw new Error("CARD_PROGRAM_NOT_APPROVED");
    }

    const approved =
      await this.issuer.verifyProgram(
        request.program.programId
      );

    if (!approved) {
      throw new Error("ISSUER_PROGRAM_UNVERIFIED");
    }

    return this.issuer.issueCard(request);
  }

  async activate(
    issuerCardId: string
  ): Promise<IssuedCard> {

    return this.issuer.activateCard(issuerCardId);
  }

  async getCard(
    issuerCardId: string
  ): Promise<IssuedCard> {

    return this.issuer.retrieveCard(issuerCardId);
  }

  async getCredentials(
    issuerCardId: string,
    customerAuthorization: string
  ): Promise<SecureCredentialSession> {

    if (!customerAuthorization) {
      throw new Error("CARDHOLDER_AUTHORIZATION_REQUIRED");
    }

    return this.issuer.createSecureCredentialSession(
      issuerCardId,
      customerAuthorization
    );
  }
}
