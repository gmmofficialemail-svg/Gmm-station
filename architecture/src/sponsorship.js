/** Sponsor-bank contract gate. Sponsorship is evidence-backed, never inferred from an API response. */
export class SponsorshipRegistry {
  constructor({ repository, verifyApproval }) { if (!repository || typeof verifyApproval !== 'function') throw new Error('SPONSORSHIP_DEPENDENCIES_REQUIRED'); this.repo=repository; this.verify=verifyApproval; }
  async requireActive({ sponsorId, programId, capability, at=new Date() }) {
    if (!sponsorId || !programId || !capability) throw new Error('SPONSORSHIP_SCOPE_REQUIRED');
    const approval=await this.repo.getApproval({ sponsorId, programId, capability });
    if (!approval || approval.status !== 'active' || new Date(approval.expiresAt) <= at || !(await this.verify(approval))) throw new Error('SPONSORSHIP_NOT_AUTHORIZED');
    return Object.freeze({ sponsorId, programId, capability, approvalReference:approval.reference });
  }
}
