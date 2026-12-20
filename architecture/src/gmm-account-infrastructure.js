import { createHash, randomInt, randomUUID } from 'node:crypto';

/** GMM-owned internal account and numbering infrastructure. */
export class GmmAccountInfrastructure {
  constructor({ store, accountNumberGenerator = () => String(randomInt(0, 10_000_000_000)).padStart(10,'0'), routingCodeGenerator = () => `GMM${String(randomInt(0,100_000_000)).padStart(8,'0')}` }) {
    if (!store || typeof store.createAccount !== 'function' || typeof store.listAccountsForOwner !== 'function' || typeof store.getAccount !== 'function' || typeof store.findAccountByCreationIdempotency !== 'function') throw new Error('GMM_ACCOUNT_STORE_REQUIRED');
    this.store=store; this.accountNumberGenerator=accountNumberGenerator; this.routingCodeGenerator=routingCodeGenerator;
  }

  async openOwnerAccount({ ownerId, accountKind = 'checking', currency = 'USD', idempotencyKey } = {}) {
    if (typeof ownerId !== 'string' || !ownerId.trim()) throw new Error('OWNER_ID_REQUIRED');
    if (!['checking','savings'].includes(accountKind)) throw new Error('GMM_ACCOUNT_KIND_INVALID');
    if (currency !== 'USD') throw new Error('GMM_ACCOUNT_CURRENCY_UNSUPPORTED');
    if (typeof idempotencyKey!=='string' || idempotencyKey.length<16 || idempotencyKey.length>256) throw new Error('GMM_ACCOUNT_IDEMPOTENCY_KEY_REQUIRED');
    const idempotencyHash=createHash('sha256').update(`${ownerId}:${idempotencyKey}`).digest('hex');
    const requestFingerprint=createHash('sha256').update(JSON.stringify({ownerId,accountKind,currency})).digest('hex');
    const prior=await this.store.findAccountByCreationIdempotency(ownerId,idempotencyHash);
    if (prior) { if (prior.accountCreationFingerprint!==requestFingerprint) throw new Error('GMM_ACCOUNT_IDEMPOTENCY_CONFLICT'); return prior; }
    for (let attempt=0; attempt<5; attempt++) {
      const account={
        accountId:randomUUID(), ownerId, accountKind, currency,
        accountNumber:this.accountNumberGenerator(),
        internalRoutingCode:this.routingCodeGenerator(), accountCreationIdempotencyHash:idempotencyHash, accountCreationFingerprint:requestFingerprint
      };
      if (!/^\d{10}$/.test(account.accountNumber) || !/^GMM\d{8}$/.test(account.internalRoutingCode)) throw new Error('GMM_ACCOUNT_NUMBER_GENERATOR_INVALID');
      try { return await this.store.createAccount(account); }
      catch (error) {
        if (error?.code !== '23505' && error?.message !== 'GMM_ACCOUNT_NUMBER_CONFLICT') throw error;
        const raced=await this.store.findAccountByCreationIdempotency(ownerId,idempotencyHash);
        if (raced) { if (raced.accountCreationFingerprint!==requestFingerprint) throw new Error('GMM_ACCOUNT_IDEMPOTENCY_CONFLICT'); return raced; }
      }
    }
    throw new Error('GMM_ACCOUNT_NUMBER_ALLOCATION_FAILED');
  }

  async listOwnerAccounts(ownerId) {
    if (!ownerId) throw new Error('OWNER_ID_REQUIRED');
    return this.store.listAccountsForOwner(ownerId);
  }

  async resolveOwnerRoutingCode(ownerId, internalRoutingCode) {
    if (!ownerId || typeof internalRoutingCode!=='string' || !/^GMM\d{8}$/.test(internalRoutingCode) || typeof this.store.findAccountByInternalRoutingCode!=='function') throw new Error('GMM_INTERNAL_ROUTING_CODE_INVALID');
    const account=await this.store.findAccountByInternalRoutingCode(internalRoutingCode);
    if (!account || account.ownerId!==ownerId || account.status!=='active') throw new Error('GMM_INTERNAL_ROUTING_DESTINATION_NOT_FOUND');
    return account;
  }

  async getOwnerAccount(ownerId, accountId) {
    if (!ownerId || !accountId) throw new Error('OWNER_AND_ACCOUNT_REQUIRED');
    const account=await this.store.getAccount(accountId);
    if (!account || account.ownerId !== ownerId) throw new Error('ACCOUNT_NOT_FOUND');
    return account;
  }
}
