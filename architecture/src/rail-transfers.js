import { GmmOutboundInstructionEngine } from './outbound-instructions.js';

/**
 * Rail-specific outbound transfers inside GMM: ACH, wire, RTP and FedNow as
 * distinct transfer types, each with its own validation and lifecycle record,
 * all dispatched through the single generic fail-closed institution gateway.
 *
 * - Recipients are referenced only by verified recipient tokens. Raw account
 *   or routing numbers are rejected here; resolution happens at the
 *   institution boundary.
 * - Limits and cutoff windows are NOT invented here. Each rail is disabled
 *   until the operator supplies a rail policy from the authorized institution
 *   agreement (enabled flag, per-transfer maximum, optional cutoff label).
 */
const TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const RAW_BANK_FIELDS = ['accountNumber','routingNumber','account_number','routing_number','aba','iban','pan','cardNumber'];
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const optionalText = (value, max) => value === undefined || value === null || (typeof value === 'string' && value.length <= max);

export const RAIL_TYPES = Object.freeze({
  ach: Object.freeze({ settlementModel: 'batch', instant: false }),
  wire: Object.freeze({ settlementModel: 'gross_same_day_during_operating_hours', instant: false }),
  rtp: Object.freeze({ settlementModel: 'instant_irrevocable', instant: true }),
  fednow: Object.freeze({ settlementModel: 'instant_irrevocable', instant: true })
});

const ACH_SEC_CODES = ['PPD','CCD','WEB','TEL'];

export function validateRailDetails(rail, details) {
  if (!RAIL_TYPES[rail]) throw new Error('GMM_RAIL_TYPE_UNSUPPORTED');
  if (!details || typeof details !== 'object') throw new Error('GMM_RAIL_DETAILS_REQUIRED');
  if (RAW_BANK_FIELDS.some(field => field in details)) throw new Error('GMM_RAIL_RAW_BANK_DETAILS_FORBIDDEN');
  if (typeof details.recipientToken !== 'string' || !TOKEN.test(details.recipientToken)) throw new Error('GMM_RAIL_RECIPIENT_TOKEN_INVALID');
  if (rail === 'ach') {
    if (!ACH_SEC_CODES.includes(details.secCode)) throw new Error('GMM_ACH_SEC_CODE_INVALID');
    if (details.sameDay !== undefined && typeof details.sameDay !== 'boolean') throw new Error('GMM_ACH_SAME_DAY_INVALID');
    if (!optionalText(details.companyEntryDescription, 10)) throw new Error('GMM_ACH_ENTRY_DESCRIPTION_INVALID');
    if (!optionalText(details.addenda, 80)) throw new Error('GMM_ACH_ADDENDA_INVALID');
    return { recipientToken: details.recipientToken, secCode: details.secCode, sameDay: details.sameDay === true, companyEntryDescription: details.companyEntryDescription ?? null, addenda: details.addenda ?? null };
  }
  if (rail === 'wire') {
    if (!text(details.beneficiaryName, 140)) throw new Error('GMM_WIRE_BENEFICIARY_NAME_REQUIRED');
    if (!optionalText(details.messageToRecipient, 140)) throw new Error('GMM_WIRE_MESSAGE_INVALID');
    return { recipientToken: details.recipientToken, beneficiaryName: details.beneficiaryName, messageToRecipient: details.messageToRecipient ?? null };
  }
  if (!optionalText(details.remittanceInformation, 140)) throw new Error('GMM_INSTANT_REMITTANCE_INVALID');
  return { recipientToken: details.recipientToken, remittanceInformation: details.remittanceInformation ?? null };
}

export class GmmRailTransferService {
  constructor({ records, accountStore, ledger, gateway = null, authorizeInstruction = null, verifySettlementEvidence = null, settlementAccountId = null, railPolicy = {}, clock }) {
    this.engine = new GmmOutboundInstructionEngine({ records, collection: 'railTransfers', scope: 'gmm-rail-transfer', codePrefix: 'GMM_RAIL_TRANSFER', accountStore, ledger, gateway, authorizeInstruction, verifySettlementEvidence, settlementAccountId, clock });
    this.railPolicy = Object.freeze(structuredClone(railPolicy ?? {}));
  }

  policyFor(rail) {
    const policy = this.railPolicy[rail];
    if (!policy?.enabled || !Number.isSafeInteger(policy.maxAmountMinor) || policy.maxAmountMinor <= 0) return null;
    return policy;
  }

  async create({ ownerId, rail, sourceAccountId, amountMinor, currency = 'USD', idempotencyKey, details }) {
    const normalized = validateRailDetails(rail, details);
    const policy = this.policyFor(rail);
    if (!policy) throw new Error('GMM_RAIL_NOT_ENABLED_BY_INSTITUTION_POLICY');
    if (Number.isSafeInteger(amountMinor) && amountMinor > policy.maxAmountMinor) throw new Error('GMM_RAIL_AMOUNT_EXCEEDS_POLICY_LIMIT');
    return this.engine.create({ ownerId, sourceAccountId, amountMinor, currency, idempotencyKey, kind: `rail_transfer:${rail}`, details: { rail, ...normalized, settlementModel: RAIL_TYPES[rail].settlementModel, cutoffLabel: typeof policy.cutoffLabel === 'string' ? policy.cutoffLabel : null } });
  }

  submit(ownerId, id) { return this.engine.submit(ownerId, id); }
  applySettlementEvidence(id, evidence) { return this.engine.applyEvidence(id, evidence); }
  cancel(ownerId, id) { return this.engine.cancel(ownerId, id); }
  get(ownerId, id) { return this.engine.get(ownerId, id); }

  inspect() {
    return Object.freeze({
      rails: Object.freeze(Object.fromEntries(Object.keys(RAIL_TYPES).map(rail => [rail, this.policyFor(rail) ? 'enabled_by_policy' : 'disabled_until_institution_policy']))),
      ...this.engine.activation
    });
  }
}
