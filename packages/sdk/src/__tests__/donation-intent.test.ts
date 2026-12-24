import { describe, expect, it } from 'vitest';
import {
  buildWalletConfirmationSummary,
  createDonationIntent,
  validateDonationIntent,
  verifySignedIntentMatchesSummary,
  type DonationIntentInput,
} from '../donation-intent.js';

const RECIPIENT = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';
const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const HMAC_SECRET = 'test-server-intent-secret-332';

function makeBaseInput(overrides: Partial<DonationIntentInput> = {}): DonationIntentInput {
  return {
    intentId: 'intent_001',
    campaignId: 'camp_reforestation_01',
    network: 'testnet',
    recipient: RECIPIENT,
    asset: { code: 'USDC', issuer: ISSUER, decimals: 7 },
    amount: '100.50',
    feeAmount: '0.25',
    quoteId: 'sep38_quote_999',
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_300_000,
    nonce: 'nonce_abc123',
    ...overrides,
  };
}

describe('Purpose-bound donation intents (#332)', () => {
  it('creates a canonical intent, builds matching wallet confirmation summary, and passes validation', () => {
    const intent = createDonationIntent(makeBaseInput(), HMAC_SECRET);
    expect(intent.amount).toBe('100.5000000');
    expect(intent.feeAmount).toBe('0.2500000');
    expect(intent.totalAmount).toBe('100.7500000');
    expect(intent.canonicalHash).toHaveLength(64);
    expect(intent.serverSignature).toHaveLength(64);

    const summary = buildWalletConfirmationSummary(intent);
    expect(verifySignedIntentMatchesSummary(intent, summary)).toBe(true);
    expect(summary.lines.some((l) => l.includes('camp_reforestation_01'))).toBe(true);
    expect(summary.lines.some((l) => l.includes('100.7500000 USDC'))).toBe(true);

    const validation = validateDonationIntent(intent, {
      now: 1_700_000_100_000,
      expectedNetwork: 'testnet',
      expectedCampaignId: 'camp_reforestation_01',
      expectedRecipient: RECIPIENT,
      hmacSecret: HMAC_SECRET,
    });
    expect(validation).toEqual({ valid: true });
  });

  it('rejects expired intents including exact boundary timestamp (now === expiresAt)', () => {
    const intent = createDonationIntent(makeBaseInput(), HMAC_SECRET);
    const atBoundary = validateDonationIntent(intent, {
      now: intent.expiresAt,
      hmacSecret: HMAC_SECRET,
    });
    expect(atBoundary.valid).toBe(false);
    expect(atBoundary.code).toBe('EXPIRED_INTENT');

    const afterExpiry = validateDonationIntent(intent, {
      now: intent.expiresAt + 1,
      hmacSecret: HMAC_SECRET,
    });
    expect(afterExpiry.valid).toBe(false);
    expect(afterExpiry.code).toBe('EXPIRED_INTENT');
  });

  it('detects payload tampering across amount, recipient, campaign, network, and signature', () => {
    const intent = createDonationIntent(makeBaseInput(), HMAC_SECRET);

    const tamperedAmount = { ...intent, amount: '999.0000000', totalAmount: '999.2500000' };
    expect(
      validateDonationIntent(tamperedAmount, { now: 1_700_000_100_000, hmacSecret: HMAC_SECRET })
        .code,
    ).toBe('TAMPERED_PAYLOAD');

    const tamperedRecipient = {
      ...intent,
      recipient: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    };
    expect(
      validateDonationIntent(tamperedRecipient, { now: 1_700_000_100_000, hmacSecret: HMAC_SECRET })
        .code,
    ).toBe('TAMPERED_PAYLOAD');

    const wrongSig = { ...intent, serverSignature: '0'.repeat(64) };
    expect(
      validateDonationIntent(wrongSig, { now: 1_700_000_100_000, hmacSecret: HMAC_SECRET }).code,
    ).toBe('INVALID_SIGNATURE');
  });

  it('rejects network, campaign, and recipient binding mismatches', () => {
    const intent = createDonationIntent(makeBaseInput(), HMAC_SECRET);
    expect(
      validateDonationIntent(intent, {
        now: 1_700_000_100_000,
        expectedNetwork: 'mainnet',
      }).code,
    ).toBe('NETWORK_MISMATCH');

    expect(
      validateDonationIntent(intent, {
        now: 1_700_000_100_000,
        expectedCampaignId: 'camp_other',
      }).code,
    ).toBe('CAMPAIGN_MISMATCH');

    expect(
      validateDonationIntent(intent, {
        now: 1_700_000_100_000,
        expectedRecipient: ISSUER,
      }).code,
    ).toBe('RECIPIENT_MISMATCH');
  });

  it('detects mismatch between displayed wallet summary and modified intent', () => {
    const intent = createDonationIntent(makeBaseInput(), HMAC_SECRET);
    const summary = buildWalletConfirmationSummary(intent);
    const alteredIntent = createDonationIntent(makeBaseInput({ amount: '101.00' }), HMAC_SECRET);
    expect(verifySignedIntentMatchesSummary(alteredIntent, summary)).toBe(false);
  });
});
