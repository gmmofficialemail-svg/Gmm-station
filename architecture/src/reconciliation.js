/** Provider-vs-ledger reconciliation. Differences become exceptions; never silently edit ledger rows. */
export class ReconciliationService {
  constructor({ providerStatement, ledgerJournal, exceptionStore, verifyStatement }) { if (!providerStatement || !ledgerJournal || !exceptionStore || typeof verifyStatement !== 'function') throw new Error('RECONCILIATION_DEPENDENCIES_REQUIRED'); Object.assign(this,{providerStatement,ledgerJournal,exceptionStore,verifyStatement}); }
  async run({ from, to, accountId }) {
    if (!from || !to || !accountId || new Date(from) >= new Date(to)) throw new Error('RECONCILIATION_RANGE_INVALID');
    const statement=await this.providerStatement.fetch({ from,to,accountId });
    if (!(await this.verifyStatement(statement,{from,to,accountId}))) throw new Error('PROVIDER_STATEMENT_NOT_VERIFIED');
    const journals=await this.ledgerJournal.list({from,to,accountId});
    const byRef=new Map(journals.map(x=>[x.externalReference,x])); const matched=[]; const exceptions=[];
    for (const item of statement.entries ?? []) { const local=byRef.get(item.reference); if (!local || local.amountMinor !== item.amountMinor || local.currency !== item.currency) exceptions.push({ reference:item.reference, reason:!local?'PROVIDER_ONLY':'AMOUNT_OR_CURRENCY_MISMATCH' }); else { matched.push(item.reference); byRef.delete(item.reference); } }
    for (const local of byRef.values()) exceptions.push({ reference:local.externalReference, reason:'LEDGER_ONLY' });
    if (exceptions.length) await this.exceptionStore.recordBatch(exceptions.map(x=>({...x,accountId,detectedAt:new Date().toISOString()})));
    return Object.freeze({ accountId, matchedCount:matched.length, exceptionCount:exceptions.length, exceptions });
  }
}
