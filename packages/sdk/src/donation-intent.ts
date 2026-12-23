import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export type StellarNetworkName = 'testnet' | 'mainnet' | 'futurenet';

export interface DonationIntentAsset {
  code: string;
  issuer?: string;
  decimals: number;
}

export interface DonationIntentInput {
  intentId: string;
  campaignId: string;
  network: StellarNetworkName;
  recipient: string;
  asset: DonationIntentAsset;
  /** Positive decimal string representing the donation amount (e.g. "25.50"). */
  amount: string;
  /** Non-negative decimal string representing protocol/network fee (e.g. "0.25"). */
  feeAmount: string;
  /** Optional SEP-38 firm quote ID bound to this donation intent. */
  quoteId?: string;
  /** Unix timestamp in milliseconds when the intent was created. */
  createdAt: number;
  /** Unix timestamp in milliseconds when the intent expires. */
  expiresAt: number;
  /** Unique client/server nonce preventing replay. */
  nonce: string;
}

export interface DonationIntent extends DonationIntentInput {
  /** Canonical sum of amount + feeAmount formatted to asset decimals. */
  totalAmount: string;
  /** Deterministic SHA-256 hex digest over the canonical intent payload. */
  canonicalHash: string;
  /** Optional server HMAC-SHA256 signature over canonicalHash. */
  serverSignature?: string;
}

export interface WalletConfirmationSummary {
  intentId: string;
  campaignId: string;
  network: StellarNetworkName;
  recipient: string;
  assetDisplay: string;
  donationAmount: string;
  feeAmount: string;
  totalAmount: string;
  quoteId?: string;
  expiresAtIso: string;
  canonicalHash: string;
  shortFingerprint: string;
  lines: string[];
}

export interface ValidateDonationIntentOptions {
  /** Current timestamp in milliseconds (defaults to Date.now()). */
  now?: number;
  /** Expected Stellar network; rejects intents bound to a different network. */
  expectedNetwork?: StellarNetworkName;
  /** Expected campaign ID; rejects intents bound to a different campaign. */
  expectedCampaignId?: string;
  /** Expected recipient address; rejects intents bound to a different destination. */
  expectedRecipient?: string;
  /** Server HMAC secret used to verify serverSignature when provided. */
  hmacSecret?: string;
}

export type DonationIntentValidationErrorCode =
  | 'INVALID_FIELD'
  | 'INVALID_AMOUNT'
  | 'AMOUNT_MISMATCH'
  | 'EXPIRED_INTENT'
  | 'INVALID_EXPIRY_WINDOW'
  | 'NETWORK_MISMATCH'
  | 'CAMPAIGN_MISMATCH'
  | 'RECIPIENT_MISMATCH'
  | 'TAMPERED_PAYLOAD'
  | 'INVALID_SIGNATURE';

export interface DonationIntentValidationResult {
  valid: boolean;
  code?: DonationIntentValidationErrorCode;
  message?: string;
}

const STELLAR_ADDRESS_RE = /^[GC][A-Z2-7]{55}$/;
const DECIMAL_RE = /^\d+(\.\d+)?$/;

/**
 * Parse a non-negative decimal string into scaled BigInt units.
 */
export function parseDecimalToScaled(value: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`Invalid decimals: ${decimals}`);
  }
  const trimmed = value.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw new Error(`Invalid decimal value: "${value}"`);
  }
  const [wholePart, fracPart = ''] = trimmed.split('.');
  if (fracPart.length > decimals) {
    throw new Error(`Value "${value}" exceeds max precision of ${decimals} decimals`);
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  return BigInt(`${wholePart}${paddedFrac}`);
}

/**
 * Format scaled BigInt units back into a canonical fixed-decimal string.
 */
export function formatScaledToDecimal(scaled: bigint, decimals: number): string {
  if (scaled < 0n) {
    throw new Error('Scaled value must be non-negative');
  }
  if (decimals === 0) {
    return scaled.toString();
  }
  const raw = scaled.toString().padStart(decimals + 1, '0');
  const whole = raw.slice(0, raw.length - decimals);
  const frac = raw.slice(raw.length - decimals);
  return `${whole}.${frac}`;
}

/**
 * Produce the deterministic canonical serialization string for a donation intent.
 */
export function serializeCanonicalDonationIntent(
  intent: Omit<DonationIntent, 'canonicalHash' | 'serverSignature'>,
): string {
  const canonicalObject = {
    intentId: intent.intentId,
    campaignId: intent.campaignId,
    network: intent.network,
    recipient: intent.recipient,
    asset: {
      code: intent.asset.code,
      issuer: intent.asset.issuer ?? null,
      decimals: intent.asset.decimals,
    },
    amount: intent.amount,
    feeAmount: intent.feeAmount,
    totalAmount: intent.totalAmount,
    quoteId: intent.quoteId ?? null,
    createdAt: intent.createdAt,
    expiresAt: intent.expiresAt,
    nonce: intent.nonce,
  };
  return JSON.stringify(canonicalObject);
}

/**
 * Compute the SHA-256 hex digest of a canonical donation intent.
 */
export function computeDonationIntentHash(
  intent: Omit<DonationIntent, 'canonicalHash' | 'serverSignature'>,
): string {
  const payload = serializeCanonicalDonationIntent(intent);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Compute an HMAC-SHA256 signature over a canonical donation intent hash.
 */
export function signDonationIntentHash(canonicalHash: string, hmacSecret: string): string {
  return createHmac('sha256', hmacSecret).update(canonicalHash, 'utf8').digest('hex');
}

/**
 * Create a canonical, expiring, purpose-bound donation intent.
 */
export function createDonationIntent(
  input: DonationIntentInput,
  hmacSecret?: string,
): DonationIntent {
  if (!input.intentId.trim() || !input.campaignId.trim() || !input.nonce.trim()) {
    throw new Error('intentId, campaignId, and nonce are required');
  }
  if (!STELLAR_ADDRESS_RE.test(input.recipient)) {
    throw new Error(`Invalid Stellar recipient address: ${input.recipient}`);
  }
  if (!input.asset.code.trim()) {
    throw new Error('Asset code is required');
  }
  if (input.expiresAt <= input.createdAt) {
    throw new Error('expiresAt must be strictly greater than createdAt');
  }

  const amountScaled = parseDecimalToScaled(input.amount, input.asset.decimals);
  const feeScaled = parseDecimalToScaled(input.feeAmount, input.asset.decimals);
  if (amountScaled <= 0n) {
    throw new Error('Donation amount must be strictly positive');
  }

  const normalizedAmount = formatScaledToDecimal(amountScaled, input.asset.decimals);
  const normalizedFee = formatScaledToDecimal(feeScaled, input.asset.decimals);
  const totalAmount = formatScaledToDecimal(amountScaled + feeScaled, input.asset.decimals);

  const base: Omit<DonationIntent, 'canonicalHash' | 'serverSignature'> = {
    intentId: input.intentId.trim(),
    campaignId: input.campaignId.trim(),
    network: input.network,
    recipient: input.recipient,
    asset: {
      code: input.asset.code.trim(),
      issuer: input.asset.issuer?.trim() || undefined,
      decimals: input.asset.decimals,
    },
    amount: normalizedAmount,
    feeAmount: normalizedFee,
    totalAmount,
    quoteId: input.quoteId?.trim() || undefined,
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    nonce: input.nonce.trim(),
  };

  const canonicalHash = computeDonationIntentHash(base);
  const serverSignature = hmacSecret
    ? signDonationIntentHash(canonicalHash, hmacSecret)
    : undefined;

  return {
    ...base,
    canonicalHash,
    serverSignature,
  };
}

/**
 * Server-side validation of a donation intent before signing or submission.
 * Verifies schema, binding constraints, expiry, arithmetic consistency, and tamper resistance.
 */
export function validateDonationIntent(
  intent: DonationIntent,
  options: ValidateDonationIntentOptions = {},
): DonationIntentValidationResult {
  const now = options.now ?? Date.now();

  if (!intent.intentId?.trim() || !intent.campaignId?.trim() || !intent.nonce?.trim()) {
    return { valid: false, code: 'INVALID_FIELD', message: 'Missing required intent identifiers' };
  }
  if (!STELLAR_ADDRESS_RE.test(intent.recipient)) {
    return { valid: false, code: 'INVALID_FIELD', message: 'Invalid Stellar recipient address' };
  }
  if (intent.expiresAt <= intent.createdAt) {
    return {
      valid: false,
      code: 'INVALID_EXPIRY_WINDOW',
      message: 'Intent expiresAt must be after createdAt',
    };
  }
  if (now >= intent.expiresAt) {
    return {
      valid: false,
      code: 'EXPIRED_INTENT',
      message: `Donation intent expired at ${new Date(intent.expiresAt).toISOString()}`,
    };
  }

  if (options.expectedNetwork && intent.network !== options.expectedNetwork) {
    return {
      valid: false,
      code: 'NETWORK_MISMATCH',
      message: `Expected network ${options.expectedNetwork}, got ${intent.network}`,
    };
  }
  if (options.expectedCampaignId && intent.campaignId !== options.expectedCampaignId) {
    return {
      valid: false,
      code: 'CAMPAIGN_MISMATCH',
      message: `Expected campaign ${options.expectedCampaignId}, got ${intent.campaignId}`,
    };
  }
  if (options.expectedRecipient && intent.recipient !== options.expectedRecipient) {
    return {
      valid: false,
      code: 'RECIPIENT_MISMATCH',
      message: `Expected recipient ${options.expectedRecipient}, got ${intent.recipient}`,
    };
  }

  let amountScaled: bigint;
  let feeScaled: bigint;
  let totalScaled: bigint;
  try {
    amountScaled = parseDecimalToScaled(intent.amount, intent.asset.decimals);
    feeScaled = parseDecimalToScaled(intent.feeAmount, intent.asset.decimals);
    totalScaled = parseDecimalToScaled(intent.totalAmount, intent.asset.decimals);
  } catch (err) {
    return {
      valid: false,
      code: 'INVALID_AMOUNT',
      message: err instanceof Error ? err.message : 'Invalid numeric amount',
    };
  }

  if (amountScaled <= 0n) {
    return { valid: false, code: 'INVALID_AMOUNT', message: 'Donation amount must be positive' };
  }
  if (amountScaled + feeScaled !== totalScaled) {
    return {
      valid: false,
      code: 'AMOUNT_MISMATCH',
      message: 'totalAmount does not equal amount + feeAmount',
    };
  }

  const expectedHash = computeDonationIntentHash({
    intentId: intent.intentId,
    campaignId: intent.campaignId,
    network: intent.network,
    recipient: intent.recipient,
    asset: intent.asset,
    amount: intent.amount,
    feeAmount: intent.feeAmount,
    totalAmount: intent.totalAmount,
    quoteId: intent.quoteId,
    createdAt: intent.createdAt,
    expiresAt: intent.expiresAt,
    nonce: intent.nonce,
  });

  if (expectedHash !== intent.canonicalHash) {
    return {
      valid: false,
      code: 'TAMPERED_PAYLOAD',
      message: 'Canonical hash mismatch: donation intent payload was modified',
    };
  }

  if (options.hmacSecret) {
    if (!intent.serverSignature) {
      return {
        valid: false,
        code: 'INVALID_SIGNATURE',
        message: 'Missing server signature on donation intent',
      };
    }
    const expectedSig = signDonationIntentHash(expectedHash, options.hmacSecret);
    const actualBuf = Buffer.from(intent.serverSignature, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      return {
        valid: false,
        code: 'INVALID_SIGNATURE',
        message: 'Invalid server HMAC signature on donation intent',
      };
    }
  }

  return { valid: true };
}

/**
 * Build a canonical wallet confirmation summary so the user reviews the exact
 * bound donation details before signing.
 */
export function buildWalletConfirmationSummary(intent: DonationIntent): WalletConfirmationSummary {
  const assetDisplay = intent.asset.issuer
    ? `${intent.asset.code} (${intent.asset.issuer.slice(0, 6)}...${intent.asset.issuer.slice(-4)})`
    : intent.asset.code;
  const expiresAtIso = new Date(intent.expiresAt).toISOString();
  const shortFingerprint = intent.canonicalHash.slice(0, 12);

  const lines = [
    `Campaign: ${intent.campaignId}`,
    `Network: ${intent.network}`,
    `Recipient: ${intent.recipient}`,
    `Asset: ${assetDisplay}`,
    `Donation: ${intent.amount} ${intent.asset.code}`,
    `Fee: ${intent.feeAmount} ${intent.asset.code}`,
    `Total: ${intent.totalAmount} ${intent.asset.code}`,
    ...(intent.quoteId ? [`Quote: ${intent.quoteId}`] : []),
    `Expires: ${expiresAtIso}`,
    `Intent Fingerprint: ${shortFingerprint}`,
  ];

  return {
    intentId: intent.intentId,
    campaignId: intent.campaignId,
    network: intent.network,
    recipient: intent.recipient,
    assetDisplay,
    donationAmount: intent.amount,
    feeAmount: intent.feeAmount,
    totalAmount: intent.totalAmount,
    quoteId: intent.quoteId,
    expiresAtIso,
    canonicalHash: intent.canonicalHash,
    shortFingerprint,
    lines,
  };
}

/**
 * Verify that the wallet confirmation summary shown to the user matches the
 * canonical donation intent being signed.
 */
export function verifySignedIntentMatchesSummary(
  intent: DonationIntent,
  summary: WalletConfirmationSummary,
): boolean {
  return (
    intent.intentId === summary.intentId &&
    intent.campaignId === summary.campaignId &&
    intent.network === summary.network &&
    intent.recipient === summary.recipient &&
    intent.amount === summary.donationAmount &&
    intent.feeAmount === summary.feeAmount &&
    intent.totalAmount === summary.totalAmount &&
    intent.quoteId === summary.quoteId &&
    intent.canonicalHash === summary.canonicalHash
  );
}
