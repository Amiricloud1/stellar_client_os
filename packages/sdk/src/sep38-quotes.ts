import type { StellarNetworkName } from './donation-intent.js';

export type Sep38QuoteMode = 'indicative' | 'firm';
export type Sep38Context = 'sep6' | 'sep24' | 'sep31';

export interface Sep38FeeDetail {
  name: string;
  amount: string;
  description?: string;
}

export interface Sep38Fee {
  total: string;
  asset: string;
  details?: Sep38FeeDetail[];
}

export interface RawSep38QuoteResponse {
  id?: string;
  expires_at?: string;
  total_price: string;
  price: string;
  sell_asset: string;
  sell_amount: string;
  buy_asset: string;
  buy_amount: string;
  fee: Sep38Fee;
}

export interface Sep38Quote {
  quoteId?: string;
  anchorDomain: string;
  mode: Sep38QuoteMode;
  network: StellarNetworkName;
  context: Sep38Context;
  sellAsset: string;
  buyAsset: string;
  sellAmount: string;
  buyAmount: string;
  price: string;
  totalPrice: string;
  fee: Sep38Fee;
  createdAt: number;
  expiresAt?: number;
}

export interface RejectedSep38Quote {
  quote: Sep38Quote;
  reason:
    | 'UNSUPPORTED_ASSET'
    | 'EXPIRED_FIRM_QUOTE'
    | 'MISSING_EXPIRY'
    | 'INVALID_DECIMAL'
    | 'NETWORK_MISMATCH'
    | 'ASSET_PAIR_MISMATCH';
  message: string;
}

export interface Sep38ComparisonOptions {
  now?: number;
  expectedNetwork?: StellarNetworkName;
  expectedSellAsset?: string;
  expectedBuyAsset?: string;
  supportedAssets?: readonly string[];
  requireFirm?: boolean;
}

export interface Sep38ComparisonResult {
  bestQuote: Sep38Quote | null;
  rankedQuotes: Sep38Quote[];
  rejectedQuotes: RejectedSep38Quote[];
}

export interface FirmQuoteExecutionCheck {
  executable: boolean;
  code?:
    | 'NOT_FIRM_QUOTE'
    | 'MISSING_EXPIRY'
    | 'EXPIRED_FIRM_QUOTE'
    | 'RATE_SLIPPAGE_EXCEEDED';
  message?: string;
}

const SCALE_DECIMALS = 12;
const DECIMAL_RE = /^\d+(\.\d+)?$/;
const SEP38_ASSET_RE = /^(native|iso4217:[A-Z]{3}|stellar:[A-Za-z0-9]{1,12}:G[A-Z2-7]{55})$/;

/**
 * Parse a decimal string into a fixed 12-decimal scaled BigInt for exact comparisons.
 */
export function parseSep38Decimal(value: string): bigint {
  const trimmed = value.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw new Error(`Invalid SEP-38 decimal: "${value}"`);
  }
  const [whole, frac = ''] = trimmed.split('.');
  if (frac.length > SCALE_DECIMALS) {
    throw new Error(`Decimal "${value}" exceeds max precision of ${SCALE_DECIMALS}`);
  }
  return BigInt(`${whole}${frac.padEnd(SCALE_DECIMALS, '0')}`);
}

/**
 * Validate SEP-38 asset identifier format (native, iso4217:CODE, or stellar:CODE:ISSUER).
 */
export function isValidSep38AssetId(asset: string): boolean {
  return SEP38_ASSET_RE.test(asset.trim());
}

/**
 * Normalize a raw SEP-38 `/price` (indicative) or `/quote` (firm) anchor response.
 */
export function normalizeSep38Quote(
  raw: RawSep38QuoteResponse,
  meta: {
    anchorDomain: string;
    mode: Sep38QuoteMode;
    network: StellarNetworkName;
    context: Sep38Context;
    createdAt?: number;
  },
): Sep38Quote {
  const createdAt = meta.createdAt ?? Date.now();
  let expiresAt: number | undefined;
  if (raw.expires_at) {
    const parsed = Date.parse(raw.expires_at);
    if (Number.isNaN(parsed)) {
      throw new Error(`Invalid expires_at timestamp: "${raw.expires_at}"`);
    }
    expiresAt = parsed;
  }

  return {
    quoteId: raw.id,
    anchorDomain: meta.anchorDomain.trim().toLowerCase(),
    mode: meta.mode,
    network: meta.network,
    context: meta.context,
    sellAsset: raw.sell_asset.trim(),
    buyAsset: raw.buy_asset.trim(),
    sellAmount: raw.sell_amount.trim(),
    buyAmount: raw.buy_amount.trim(),
    price: raw.price.trim(),
    totalPrice: raw.total_price.trim(),
    fee: {
      total: raw.fee.total.trim(),
      asset: raw.fee.asset.trim(),
      details: raw.fee.details,
    },
    createdAt,
    expiresAt,
  };
}

/**
 * Compare normalized SEP-38 quotes across anchors using exact scaled integer math.
 * Filters out unsupported assets, invalid decimals, and expired firm quotes, then
 * ranks viable quotes by highest buyAmount (tie-broken by lowest totalPrice, then lowest fee).
 */
export function compareSep38Quotes(
  quotes: readonly Sep38Quote[],
  options: Sep38ComparisonOptions = {},
): Sep38ComparisonResult {
  const now = options.now ?? Date.now();
  const supportedSet = options.supportedAssets ? new Set(options.supportedAssets) : null;

  const viable: Array<{ quote: Sep38Quote; buyScaled: bigint; totalPriceScaled: bigint; feeScaled: bigint }> = [];
  const rejectedQuotes: RejectedSep38Quote[] = [];

  for (const quote of quotes) {
    if (options.expectedNetwork && quote.network !== options.expectedNetwork) {
      rejectedQuotes.push({
        quote,
        reason: 'NETWORK_MISMATCH',
        message: `Expected network ${options.expectedNetwork}, got ${quote.network}`,
      });
      continue;
    }

    if (
      !isValidSep38AssetId(quote.sellAsset) ||
      !isValidSep38AssetId(quote.buyAsset) ||
      (supportedSet && (!supportedSet.has(quote.sellAsset) || !supportedSet.has(quote.buyAsset)))
    ) {
      rejectedQuotes.push({
        quote,
        reason: 'UNSUPPORTED_ASSET',
        message: `Unsupported asset pair ${quote.sellAsset} -> ${quote.buyAsset}`,
      });
      continue;
    }

    if (
      (options.expectedSellAsset && quote.sellAsset !== options.expectedSellAsset) ||
      (options.expectedBuyAsset && quote.buyAsset !== options.expectedBuyAsset)
    ) {
      rejectedQuotes.push({
        quote,
        reason: 'ASSET_PAIR_MISMATCH',
        message: `Quote asset pair ${quote.sellAsset} -> ${quote.buyAsset} does not match requested pair`,
      });
      continue;
    }

    if (quote.mode === 'firm' || options.requireFirm) {
      if (quote.expiresAt === undefined) {
        rejectedQuotes.push({
          quote,
          reason: 'MISSING_EXPIRY',
          message: 'Firm quote is missing expiresAt',
        });
        continue;
      }
      if (now >= quote.expiresAt) {
        rejectedQuotes.push({
          quote,
          reason: 'EXPIRED_FIRM_QUOTE',
          message: `Firm quote expired at ${new Date(quote.expiresAt).toISOString()}`,
        });
        continue;
      }
    }

    try {
      const sellScaled = parseSep38Decimal(quote.sellAmount);
      const buyScaled = parseSep38Decimal(quote.buyAmount);
      const totalPriceScaled = parseSep38Decimal(quote.totalPrice);
      const feeScaled = parseSep38Decimal(quote.fee.total);
      if (sellScaled <= 0n || buyScaled <= 0n || totalPriceScaled <= 0n) {
        throw new Error('Quote amounts and prices must be strictly positive');
      }
      viable.push({ quote, buyScaled, totalPriceScaled, feeScaled });
    } catch (err) {
      rejectedQuotes.push({
        quote,
        reason: 'INVALID_DECIMAL',
        message: err instanceof Error ? err.message : 'Invalid decimal value',
      });
    }
  }

  viable.sort((a, b) => {
    if (a.buyScaled !== b.buyScaled) {
      return a.buyScaled > b.buyScaled ? -1 : 1;
    }
    if (a.totalPriceScaled !== b.totalPriceScaled) {
      return a.totalPriceScaled < b.totalPriceScaled ? -1 : 1;
    }
    if (a.feeScaled !== b.feeScaled) {
      return a.feeScaled < b.feeScaled ? -1 : 1;
    }
    return a.quote.anchorDomain.localeCompare(b.quote.anchorDomain);
  });

  const rankedQuotes = viable.map((entry) => entry.quote);
  return {
    bestQuote: rankedQuotes[0] ?? null,
    rankedQuotes,
    rejectedQuotes,
  };
}

/**
 * Strictly verify that a SEP-38 firm quote is safe to execute.
 * Blocks execution if the quote is indicative, lacks an expiry, is expired (`now >= expiresAt`),
 * or deviates beyond `maxSlippageBps` from an indicative reference quote.
 */
export function assertFirmQuoteExecutable(
  quote: Sep38Quote,
  options: {
    now?: number;
    indicativeReference?: Sep38Quote;
    maxSlippageBps?: number;
  } = {},
): FirmQuoteExecutionCheck {
  const now = options.now ?? Date.now();

  if (quote.mode !== 'firm') {
    return {
      executable: false,
      code: 'NOT_FIRM_QUOTE',
      message: 'Only firm SEP-38 quotes may be executed',
    };
  }
  if (quote.expiresAt === undefined) {
    return {
      executable: false,
      code: 'MISSING_EXPIRY',
      message: 'Firm quote is missing expiresAt',
    };
  }
  if (now >= quote.expiresAt) {
    return {
      executable: false,
      code: 'EXPIRED_FIRM_QUOTE',
      message: `Firm quote expired at ${new Date(quote.expiresAt).toISOString()}`,
    };
  }

  if (options.indicativeReference && options.maxSlippageBps !== undefined) {
    const refBuy = parseSep38Decimal(options.indicativeReference.buyAmount);
    const firmBuy = parseSep38Decimal(quote.buyAmount);
    if (firmBuy < refBuy) {
      const dropBps = ((refBuy - firmBuy) * 10_000n) / refBuy;
      if (dropBps > BigInt(options.maxSlippageBps)) {
        return {
          executable: false,
          code: 'RATE_SLIPPAGE_EXCEEDED',
          message: `Firm quote buyAmount slipped by ${dropBps.toString()} bps (max ${options.maxSlippageBps} bps)`,
        };
      }
    }
  }

  return { executable: true };
}
