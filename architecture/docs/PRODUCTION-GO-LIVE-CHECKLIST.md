# Production go-live checklist — must all pass

This checklist is a release gate, not evidence that any item has been completed.

## Architecture and code
- [ ] Exact GMM source revision identified and cryptographically tied to the APK being built.
- [ ] Cross-matched 13-architecture dependency map reviewed against the actual 15 station mappings and all four supplemental video slots.
- [ ] No Payment Processor and No Static Keys architectures pass security review and remain active.
- [ ] Internal Increase capability architecture is composed entirely from GMM-owned modules; no external Increase API, account, key, endpoint or authentication dependency exists.
- [ ] All unit, integration, concurrency, failure-injection, and migration tests pass.

## Durable backend
- [ ] PostgreSQL migrations 001–007 reconciled with the existing GMM schema; reviewed and applied by an authorized operator.
- [ ] ACID transactions, row locking, owner-scoped idempotency, append-only journal permissions, durable webhook inbox and outbox workers verified.
- [ ] Backup/restore, monitoring, alerting, incident response and audit logging tested.
- [ ] Secrets, certificates and owner credentials held only in approved backend custody systems; no secrets in APK or repository.

## Institution and account infrastructure
- [ ] GMM internal account numbering and internal routing-code uniqueness verified in the durable database.
- [ ] Any externally assigned routing number is independently verified and recorded with its authorization evidence; never fabricate one.
- [ ] Legal entity, sponsor relationship, account ownership, source account, limits and production permissions confirmed by the institution.
- [ ] Inbound clearing account is provisioned and funded from authoritative source records; inbound evidence verifier binds source reference, owner, amount and currency.
- [ ] Destination recipient enrollment and independent destination-credit evidence contract are verified.

## Controlled verification
- [ ] Inbound payment intent remains pending until verified evidence and funded clearing balance are present; duplicate events do not double-credit.
- [ ] Outbound sandbox/institution test completes with provider references and signed webhook replay tests.
- [ ] Production test is separately authorized by the account owner, has a new unique test intent, amount and recipient, and a defined stop/reconciliation plan.
- [ ] No unresolved ambiguous transfer or historical transfer is reused or replayed.
- [ ] Network acceptance, settlement and recipient posting are recorded as distinct evidence states.
- [ ] Final recipient-side posting is independently confirmed before GMM labels delivery complete.

## Release
- [ ] Android build/sign/install pipeline available and tested; APK contains no backend secrets.
- [ ] Rollback and kill-switch tested; private production release approved by authorized owners.
