import { describe, expect, it } from 'vitest';
import {
  assertFirmQuoteExecutable,
  compareSep38Quotes,
  normalizeSep38Quote,
  type RawSep38QuoteResponse,
} from '../sep38-quotes.js';

const USDC = 'stellar:USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USD = 'iso4217:USD';
const NOW = Date.parse('2026-01-15T12:00:00.000Z');

function makeRawQuote(overrides: Partial<RawSep38QuoteResponse> = {}): RawSep38QuoteResponse {
  return {
    id: 'q_firm_1',
    expires_at: '2026-01-15T12:05:00.000Z',
    total_price: '1.0100000',
    price: '1.0050000',
    sell_asset: USD,
    sell_amount: '100.00',
    buy_asset: USDC,
    buy_amount: '99.0099009',
    fee: { total: '0.50', asset: USD },
    ...overrides,
  };
}

describe('SEP-38 quote comparison & firm-quote expiry controls (#328)', () => {
  it('normalizes indicative and firm quotes and ranks best route with high decimal precision', () => {
    const anchorA = normalizeSep38Quote(
      makeRawQuote({
        id: 'q_a',
        buy_amount: '99.1234567',
        total_price: '1.0088429',
        fee: { total: '0.45', asset: USD },
      }),
      { anchorDomain: 'anchor-a.example', mode: 'firm', network: 'mainnet', context: 'sep24', createdAt: NOW },
    );

    const anchorB = normalizeSep38Quote(
      makeRawQuote({
        id: 'q_b',
        buy_amount: '99.1234568',
        total_price: '1.0088428',
        fee: { total: '0.40', asset: USD },
      }),
      { anchorDomain: 'anchor-b.example', mode: 'firm', network: 'mainnet', context: 'sep24', createdAt: NOW },
    );

    const result = compareSep38Quotes([anchorA, anchorB], {
      now: NOW,
      expectedNetwork: 'mainnet',
      supportedAssets: [USD, USDC],
    });

    expect(result.bestQuote?.anchorDomain).toBe('anchor-b.example');
    expect(result.rankedQuotes).toHaveLength(2);
    expect(result.rejectedQuotes).toHaveLength(0);
  });

  it('filters out unsupported assets, expired firm quotes, and invalid decimals', () => {
    const expiredFirm = normalizeSep38Quote(
      makeRawQuote({ id: 'q_exp', expires_at: '2026-01-15T11:59:59.000Z' }),
      { anchorDomain: 'stale.example', mode: 'firm', network: 'mainnet', context: 'sep24', createdAt: NOW - 60_000 },
    );

    const unsupported = normalizeSep38Quote(
      makeRawQuote({ id: 'q_bad_asset', sell_asset: 'iso4217:XYZ' }),
      { anchorDomain: 'bad-asset.example', mode: 'firm', network: 'mainnet', context: 'sep24', createdAt: NOW },
    );

    const badDecimal = normalizeSep38Quote(
      makeRawQuote({ id: 'q_bad_dec', buy_amount: 'not-a-number' }),
      { anchorDomain: 'bad-dec.example', mode: 'firm', network: 'mainnet', context: 'sep24', createdAt: NOW },
    );

    const valid = normalizeSep38Quote(makeRawQuote({ id: 'q_ok' }), {
      anchorDomain: 'good.example',
      mode: 'firm',
      network: 'mainnet',
      context: 'sep24',
      createdAt: NOW,
    });

    const result = compareSep38Quotes([expiredFirm, unsupported, badDecimal, valid], {
      now: NOW,
      supportedAssets: [USD, USDC],
    });

    expect(result.bestQuote?.quoteId).toBe('q_ok');
    expect(result.rejectedQuotes.map((r) => r.reason)).toEqual([
      'EXPIRED_FIRM_QUOTE',
      'UNSUPPORTED_ASSET',
      'INVALID_DECIMAL',
    ]);
  });

  it('blocks execution of indicative quotes, expired firm quotes, and excessive rate slippage', () => {
    const indicative = normalizeSep38Quote(
      makeRawQuote({ id: undefined, expires_at: undefined, buy_amount: '100.0000000' }),
      { anchorDomain: 'anchor.example', mode: 'indicative', network: 'mainnet', context: 'sep24', createdAt: NOW },
    );
    expect(assertFirmQuoteExecutable(indicative, { now: NOW }).code).toBe('NOT_FIRM_QUOTE');

    const firm = normalizeSep38Quote(
      makeRawQuote({ expires_at: '2026-01-15T12:05:00.000Z', buy_amount: '98.0000000' }),
      { anchorDomain: 'anchor.example', mode: 'firm', network: 'mainnet', context: 'sep24', createdAt: NOW },
    );

    // Exact boundary expiry must be blocked.
    expect(
      assertFirmQuoteExecutable(firm, { now: Date.parse('2026-01-15T12:05:00.000Z') }).code,
    ).toBe('EXPIRED_FIRM_QUOTE');

    // Rate slippage: 100 -> 98 is 200 bps drop; max 100 bps should reject, max 250 bps should pass.
    expect(
      assertFirmQuoteExecutable(firm, {
        now: NOW,
        indicativeReference: indicative,
        maxSlippageBps: 100,
      }).code,
    ).toBe('RATE_SLIPPAGE_EXCEEDED');

    expect(
      assertFirmQuoteExecutable(firm, {
        now: NOW,
        indicativeReference: indicative,
        maxSlippageBps: 250,
      }).executable,
    ).toBe(true);
  });
});
