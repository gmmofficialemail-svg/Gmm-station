# GMM No Static Keys — generic institution gateway identity contract

This contract applies only to a separately authorized external institution gateway. It is not an Increase API integration and does not authenticate GMM against the Increase architecture.

The GMM backend must obtain short-lived workload identity from its deployment platform or an approved broker. The identity must be bound to the backend service, exact audience, permitted institution operation and expiry. Static API keys must not be embedded in source, APK, client requests or logs.

The broker must validate issuer, signature, audience, subject, expiry, not-before and authorized service identity. Tokens must be short-lived, least-privilege, revocable, and never logged. Use mTLS only when the actual institution contract defines certificate enrollment, trust roots, rotation and endpoint requirements.

The GMM internal Increase capability architecture has no external identity provider or credential requirement. Superwoman API separately authenticates the owner through GMM-native sessions.
