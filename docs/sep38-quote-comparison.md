# SEP-38 Quote Comparison and Firm-Quote Expiry Controls

Provides a normalized quote abstraction for comparing anchor conversion routes (`packages/sdk/src/sep38-quotes.ts`).

## Normalization

`normalizeSep38Quote(raw, meta)` normalizes both indicative (`/price`) and firm (`/quote`) SEP-38 responses with anchor domain, network, SEP context (`sep6` | `sep24` | `sep31`), asset pair, fees, and parsed expiration timestamp.

## Route Comparison

`compareSep38Quotes(quotes, options)`:
- Validates SEP-38 asset identifiers (`native`, `iso4217:CODE`, `stellar:CODE:ISSUER`) and optional allowlist.
- Rejects expired firm quotes (`now >= expiresAt`), missing expiries, network mismatches, and invalid decimals.
- Ranks viable routes using 12-decimal scaled `BigInt` arithmetic by highest `buyAmount`, then lowest `totalPrice`, then lowest fee.

## Firm-Quote Execution Gate

`assertFirmQuoteExecutable(quote, options)` blocks execution if:
- `quote.mode !== 'firm'`
- `quote.expiresAt` is missing or `now >= quote.expiresAt`
- Rate slippage against an indicative reference exceeds `maxSlippageBps`.
