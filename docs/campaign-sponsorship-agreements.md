# Signed, Expiring Campaign Sponsorship Agreements

## Overview

`SponsorshipAgreementRegistry` (`packages/sdk/src/sponsorship-agreement.ts`) records sponsor commitments with explicit amount, asset, matching terms, expiry, sponsor authorization, amendment history, and settlement evidence.

## Accounting Invariants

- **Pledged** value reflects active, non-expired, non-cancelled agreements.
- **Funded** value reflects funds received against agreements (`funded <= pledged`).
- **Settled** value reflects funds backed by verifiable on-chain `SettlementEvidence` (`settled <= funded`).
- Amendments require sponsor authorization, increment `version`, and append immutable `SponsorshipAmendment` entries.

## Schema

See `docs/schemas/sponsorship-agreement-v1.schema.json`.
