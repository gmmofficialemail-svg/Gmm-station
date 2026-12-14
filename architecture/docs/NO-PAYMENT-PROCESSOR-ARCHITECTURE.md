# No Payment Processor architecture — active GMM system

GMM owns payment intents, authorization, reservations, ledger posting, transfer lifecycle, settlement evidence, reconciliation and recovery. No third-party payment processor is inserted as the owner of these operations, and no processor fallback is allowed.

The Increase capability architecture is internal to GMM and composes these GMM-owned capabilities. It is not an external payment processor, account, API, or credential dependency. Superwoman API authenticates the owner and protects access to the GMM payment engine.

The generic institution rail boundary in `rail-adapter.js` is a separate external-network boundary. It may execute only an already-authorized GMM instruction when the institution/network is actually provisioned. It does not make an internal ledger entry proof of external settlement. Ambiguous dispatches remain held for reconciliation and are never blindly resubmitted.
