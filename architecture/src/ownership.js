/** Server-derived entity/account ownership. Never accept owner identity from request bodies. */
export class EntityOwnershipRegistry {
  constructor({ repository, verifyMandate }) { if (!repository || typeof verifyMandate !== 'function') throw new Error('OWNERSHIP_DEPENDENCIES_REQUIRED'); this.repo=repository; this.verifyMandate=verifyMandate; }
  async assertOwner({ ownerId, entityId, accountId, action='transfer' }) {
    if (!ownerId || !entityId || !accountId) throw new Error('OWNERSHIP_FIELDS_REQUIRED');
    const [entity, account, mandate] = await Promise.all([this.repo.getEntity(entityId), this.repo.getAccount(accountId), this.repo.getMandate(ownerId, entityId, action)]);
    if (!entity || !account || entity.ownerId !== ownerId || account.ownerId !== ownerId || account.entityId !== entityId || (entity.status && entity.status !== 'verified') || (account.status && account.status !== 'active')) throw new Error('ENTITY_ACCOUNT_OWNERSHIP_MISMATCH');
    if (!mandate || !(await this.verifyMandate(mandate, { ownerId, entityId, accountId, action }))) throw new Error('VALID_MANDATE_REQUIRED');
    return Object.freeze({ ownerId, entityId, accountId, mandateReference: mandate.reference });
  }
}
