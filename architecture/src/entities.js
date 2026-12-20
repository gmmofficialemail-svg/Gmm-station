import { randomUUID } from 'node:crypto';
import { idempotentCreate, getOwned, listRecords, requireIdempotencyKey, transition } from './capability-records.js';

/**
 * Entity onboarding inside GMM: person and business account holders bound to
 * the authenticated GMM owner, with a KYC/KYB status machine.
 *
 *   pending_verification -> verified | rejected
 *   rejected -> pending_verification   (resubmission with new evidence)
 *   verified -> suspended -> verified  (operator review)
 *
 * Status only moves on an injected identity verifier's result. The owner can
 * submit documents (as references) but can never mark themselves verified.
 * Raw government ID numbers are not stored: only references and last four.
 */
export const ENTITY_TRANSITIONS = Object.freeze({
  pending_verification: ['verified','rejected'],
  rejected: ['pending_verification'],
  verified: ['suspended'],
  suspended: ['verified']
});
const REF = /^[A-Za-z0-9_.:-]{8,256}$/;
const LAST4 = /^[0-9]{4}$/;
const FORBIDDEN_KEYS = ['ssn','SSN','taxId','tin','ein','EIN','governmentIdNumber','passportNumber','dateOfBirthRaw'];
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

function validateProfile(entityType, profile) {
  if (!profile || typeof profile !== 'object') throw new Error('GMM_ENTITY_PROFILE_REQUIRED');
  if (Object.keys(profile).some(key => FORBIDDEN_KEYS.includes(key))) throw new Error('GMM_ENTITY_RAW_GOVERNMENT_ID_FORBIDDEN');
  if (profile.taxIdLast4 !== undefined && (typeof profile.taxIdLast4 !== 'string' || !LAST4.test(profile.taxIdLast4))) throw new Error('GMM_ENTITY_TAX_ID_LAST4_INVALID');
  if (typeof profile.addressReference !== 'string' || !REF.test(profile.addressReference)) throw new Error('GMM_ENTITY_ADDRESS_REFERENCE_REQUIRED');
  if (entityType === 'person') {
    if (!text(profile.legalName, 140)) throw new Error('GMM_ENTITY_LEGAL_NAME_REQUIRED');
    return { legalName: profile.legalName, addressReference: profile.addressReference, taxIdLast4: profile.taxIdLast4 ?? null };
  }
  if (!text(profile.legalBusinessName, 140)) throw new Error('GMM_ENTITY_BUSINESS_NAME_REQUIRED');
  if (!['sole_proprietorship','llc','corporation','partnership','nonprofit'].includes(profile.businessStructure)) throw new Error('GMM_ENTITY_BUSINESS_STRUCTURE_INVALID');
  if (!Array.isArray(profile.beneficialOwnerEntityIds) || profile.beneficialOwnerEntityIds.length > 25) throw new Error('GMM_ENTITY_BENEFICIAL_OWNERS_INVALID');
  return { legalBusinessName: profile.legalBusinessName, businessStructure: profile.businessStructure, addressReference: profile.addressReference, taxIdLast4: profile.taxIdLast4 ?? null, beneficialOwnerEntityIds: [...profile.beneficialOwnerEntityIds] };
}

export class GmmEntityOnboardingService {
  constructor({ records, verifyIdentityEvidence = null, clock = () => new Date() }) {
    if (!records?.entities || typeof records.transact !== 'function') throw new Error('GMM_ENTITY_RECORD_STORE_REQUIRED');
    Object.assign(this, { records, verifyIdentityEvidence, clock });
  }

  async createEntity({ ownerId, entityType, profile, documentReferences = [], idempotencyKey }) {
    if (!ownerId || !['person','business'].includes(entityType)) throw new Error('GMM_ENTITY_TYPE_INVALID');
    requireIdempotencyKey(idempotencyKey, 'GMM_ENTITY_IDEMPOTENCY_KEY_INVALID');
    const normalized = validateProfile(entityType, profile);
    if (!Array.isArray(documentReferences) || documentReferences.length > 20 || !documentReferences.every(ref => typeof ref === 'string' && REF.test(ref))) throw new Error('GMM_ENTITY_DOCUMENT_REFERENCES_INVALID');
    if (entityType === 'business') {
      const allFound = await this.records.transact(async tx => normalized.beneficialOwnerEntityIds.every(id => {
        const owner = tx.entities.get(id);
        return Boolean(owner && owner.ownerId === ownerId && owner.entityType === 'person');
      }));
      if (!allFound) throw new Error('GMM_ENTITY_BENEFICIAL_OWNER_NOT_FOUND');
    }
    return idempotentCreate(this.records, {
      scope: 'gmm-entity', ownerId, idempotencyKey, collection: 'entities', conflictCode: 'GMM_ENTITY_IDEMPOTENCY_CONFLICT',
      requestFingerprint: JSON.stringify({ ownerId, entityType, normalized, documentReferences }),
      build: () => { const now = this.clock().toISOString(); return { id: randomUUID(), ownerId, entityType, profile: normalized, documentReferences: [...documentReferences], state: 'pending_verification', verificationEvidenceReference: null, rejectionCode: null, createdAt: now, updatedAt: now, history: [{ state: 'pending_verification', at: now }] }; }
    });
  }

  /** Apply an identity verifier decision. Only the verifier decides. */
  async applyVerificationEvidence(entityId, evidence) {
    if (typeof this.verifyIdentityEvidence !== 'function') throw new Error('GMM_ENTITY_IDENTITY_VERIFIER_NOT_PROVISIONED');
    const entity = await this.get(null, entityId);
    const result = await this.verifyIdentityEvidence(evidence, structuredClone(entity));
    if (!result?.verified || result.entityId !== entityId || typeof result.evidenceReference !== 'string' || !result.evidenceReference || result.evidenceReference.length > 256 || !['verified','rejected'].includes(result.decision)) throw new Error('GMM_ENTITY_VERIFICATION_EVIDENCE_INVALID');
    return this.records.transact(async tx => {
      const current = tx.entities.get(entityId);
      if (current.state === result.decision && current.verificationEvidenceReference === result.evidenceReference) return structuredClone(current);
      if (current.state !== 'pending_verification') throw new Error('GMM_ENTITY_NOT_PENDING_VERIFICATION');
      transition(current, ENTITY_TRANSITIONS, result.decision, 'GMM_ENTITY_TRANSITION_INVALID', this.clock);
      current.verificationEvidenceReference = result.evidenceReference;
      current.rejectionCode = result.decision === 'rejected' ? (typeof result.reasonCode === 'string' ? result.reasonCode.slice(0, 64) : 'VERIFIER_REJECTED') : null;
      return structuredClone(current);
    });
  }

  async resubmit(ownerId, entityId, { documentReferences }) {
    if (!Array.isArray(documentReferences) || documentReferences.length < 1 || documentReferences.length > 20 || !documentReferences.every(ref => typeof ref === 'string' && REF.test(ref))) throw new Error('GMM_ENTITY_DOCUMENT_REFERENCES_INVALID');
    return this.records.transact(async tx => {
      const current = tx.entities.get(entityId);
      if (!current || current.ownerId !== ownerId) throw new Error('GMM_ENTITY_NOT_FOUND');
      transition(current, ENTITY_TRANSITIONS, 'pending_verification', 'GMM_ENTITY_TRANSITION_INVALID', this.clock);
      current.documentReferences = [...documentReferences]; current.verificationEvidenceReference = null; current.rejectionCode = null;
      return structuredClone(current);
    });
  }

  /** Operator review hooks; also verifier-driven, never owner-driven. */
  async suspend(entityId, { reviewReference }) { return this.#operator(entityId, 'suspended', reviewReference); }
  async reinstate(entityId, { reviewReference }) { return this.#operator(entityId, 'verified', reviewReference); }
  async #operator(entityId, next, reviewReference) {
    if (typeof reviewReference !== 'string' || !REF.test(reviewReference)) throw new Error('GMM_ENTITY_REVIEW_REFERENCE_REQUIRED');
    return this.records.transact(async tx => {
      const current = tx.entities.get(entityId); if (!current) throw new Error('GMM_ENTITY_NOT_FOUND');
      transition(current, ENTITY_TRANSITIONS, next, 'GMM_ENTITY_TRANSITION_INVALID', this.clock);
      current.lastReviewReference = reviewReference;
      return structuredClone(current);
    });
  }

  /** Used by other capabilities: an entity may hold accounts only when verified. */
  async requireVerified(ownerId, entityId) {
    const entity = await this.get(ownerId, entityId);
    if (entity.state !== 'verified') throw new Error('GMM_ENTITY_NOT_VERIFIED');
    return entity;
  }

  get(ownerId, id) { return getOwned(this.records, 'entities', ownerId, id, 'GMM_ENTITY_NOT_FOUND'); }
  list(ownerId) { return listRecords(this.records, 'entities', item => item.ownerId === ownerId); }
  inspect() { return Object.freeze({ identity_verifier: typeof this.verifyIdentityEvidence === 'function' ? 'configured' : 'not_provisioned', self_verification_allowed: false }); }
}
