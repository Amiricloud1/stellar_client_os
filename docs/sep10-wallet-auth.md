# SEP-10 wallet authentication service

The reusable SEP-10 service in
`apps/web/src/services/sep10-wallet-auth.service.ts` creates and verifies
wallet-authentication challenge transactions for Stellar API access.

Challenge transactions bind:

- the configured web authentication domain;
- the configured Stellar home domain;
- the server and client accounts;
- the network passphrase; and
- a one-time nonce.

Callers should provide a replay store shared across verification workers.
`InMemorySep10ReplayStore` is suitable for a single process; distributed API
deployments should provide an implementation backed by durable shared state.

Verification rejects expired challenges, mismatched domains/accounts/nonces,
invalid server or client signatures, and reused nonces. The service returns
only after the nonce has been accepted and recorded.
