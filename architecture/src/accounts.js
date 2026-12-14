import { createHash } from 'node:crypto';
/** GMM account directory. Raw bank details never enter the ledger or app; use provider-issued tokens. */
export class AccountDirectory {
  constructor({ repository, verifyInstitutionLink }) { if (!repository || typeof verifyInstitutionLink !== 'function') throw new Error('ACCOUNT_DIRECTORY_DEPENDENCIES_REQUIRED'); this.repo=repository; this.verify=verifyInstitutionLink; }
  async registerExternal({ ownerId, accountToken, institutionId, accountFingerprint, verificationEvidence }) {
    if (!ownerId || !accountToken || !institutionId || !/^[a-f0-9]{64}$/i.test(accountFingerprint ?? '')) throw new Error('TOKENIZED_ACCOUNT_FIELDS_REQUIRED');
    if (!(await this.verify({ ownerId, accountToken, institutionId, verificationEvidence }))) throw new Error('INSTITUTION_ACCOUNT_VERIFICATION_FAILED');
    const tokenHash=createHash('sha256').update(accountToken).digest('hex');
    return this.repo.insertExternalAccount({ ownerId, tokenHash, institutionId, accountFingerprint, verificationEvidenceId:verificationEvidence.id, status:'verified' });
  }
  async resolveVerified({ ownerId, accountToken }) {
    const tokenHash=createHash('sha256').update(String(accountToken ?? '')).digest('hex');
    const account=await this.repo.findExternalAccount(ownerId, tokenHash);
    if (!account || account.status !== 'verified') throw new Error('VERIFIED_EXTERNAL_ACCOUNT_REQUIRED');
    return account;
  }
}
