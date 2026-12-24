export type Sep24FlowType = 'deposit' | 'withdrawal';

/**
 * Standard SEP-24 transaction status values returned by Stellar anchors.
 */
export type Sep24ProviderStatus =
  | 'incomplete'
  | 'pending_user_transfer_start'
  | 'pending_user_transfer_complete'
  | 'pending_external'
  | 'pending_anchor'
  | 'pending_stellar'
  | 'pending_trust'
  | 'pending_user'
  | 'completed'
  | 'refunded'
  | 'expired'
  | 'no_market'
  | 'too_small'
  | 'too_large'
  | 'error';

/**
 * Domain-agnostic orchestration state decoupled from campaign domain models.
 */
export type Sep24DomainStatus =
  | 'initialized'
  | 'awaiting_user_action'
  | 'processing'
  | 'completed'
  | 'cancelled'
  | 'expired'
  | 'failed';

export interface Sep24InitiateRequest {
  correlationId: string;
  assetCode: string;
  account: string;
  amount?: string;
  quoteId?: string;
  lang?: string;
  callbackUrl?: string;
}

export interface Sep24InteractiveResponse {
  type: 'interactive_customer_info_needed';
  url: string;
  id: string;
}

export interface Sep24TransactionRecord {
  id: string;
  kind: Sep24FlowType;
  status: Sep24ProviderStatus;
  status_eta?: number;
  more_info_url?: string;
  amount_in?: string;
  amount_out?: string;
  amount_fee?: string;
  stellar_transaction_id?: string;
  external_transaction_id?: string;
  message?: string;
}

export interface Sep24AnchorClient {
  initiateDeposit(request: Sep24InitiateRequest): Promise<Sep24InteractiveResponse>;
  initiateWithdrawal(request: Sep24InitiateRequest): Promise<Sep24InteractiveResponse>;
  getTransaction(anchorTransactionId: string): Promise<Sep24TransactionRecord>;
}

export interface Sep24Session {
  correlationId: string;
  flowType: Sep24FlowType;
  anchorTransactionId: string;
  interactiveUrl: string;
  assetCode: string;
  account: string;
  providerStatus: Sep24ProviderStatus;
  domainStatus: Sep24DomainStatus;
  requiresUserInteraction: boolean;
  isTerminal: boolean;
  stellarTransactionId?: string;
  message?: string;
  createdAt: number;
  updatedAt: number;
}

export interface Sep24PollOptions {
  maxAttempts?: number;
  intervalMs?: number;
  timeoutMs?: number;
  stopOnUserAction?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const USER_ACTION_STATUSES = new Set<Sep24ProviderStatus>([
  'incomplete',
  'pending_user_transfer_start',
  'pending_trust',
  'pending_user',
]);

const TERMINAL_PROVIDER_STATUSES = new Set<Sep24ProviderStatus>([
  'completed',
  'refunded',
  'expired',
  'no_market',
  'too_small',
  'too_large',
  'error',
]);

/**
 * Deterministically map a SEP-24 provider status into a domain-agnostic orchestration status.
 */
export function mapSep24StatusToDomain(status: Sep24ProviderStatus): {
  domainStatus: Sep24DomainStatus;
  requiresUserInteraction: boolean;
  isTerminal: boolean;
} {
  switch (status) {
    case 'incomplete':
    case 'pending_user_transfer_start':
    case 'pending_trust':
    case 'pending_user':
      return {
        domainStatus: 'awaiting_user_action',
        requiresUserInteraction: true,
        isTerminal: false,
      };
    case 'pending_user_transfer_complete':
    case 'pending_external':
    case 'pending_anchor':
    case 'pending_stellar':
      return {
        domainStatus: 'processing',
        requiresUserInteraction: false,
        isTerminal: false,
      };
    case 'completed':
      return {
        domainStatus: 'completed',
        requiresUserInteraction: false,
        isTerminal: true,
      };
    case 'expired':
      return {
        domainStatus: 'expired',
        requiresUserInteraction: false,
        isTerminal: true,
      };
    case 'refunded':
    case 'no_market':
    case 'too_small':
    case 'too_large':
    case 'error':
      return {
        domainStatus: 'failed',
        requiresUserInteraction: false,
        isTerminal: true,
      };
  }
}

export function isSep24TerminalStatus(status: Sep24ProviderStatus): boolean {
  return TERMINAL_PROVIDER_STATUSES.has(status);
}

export function isSep24UserActionStatus(status: Sep24ProviderStatus): boolean {
  return USER_ACTION_STATUSES.has(status);
}

/**
 * Orchestrates SEP-24 interactive deposit and withdrawal lifecycles, callback correlation,
 * status polling, and terminal-state mapping without coupling to campaign domain models.
 */
export class Sep24Orchestrator {
  private readonly sessionsByCorrelation = new Map<string, Sep24Session>();
  private readonly correlationByAnchorTx = new Map<string, string>();
  private readonly nowFn: () => number;

  constructor(
    private readonly client: Sep24AnchorClient,
    options: { now?: () => number } = {},
  ) {
    this.nowFn = options.now ?? (() => Date.now());
  }

  async initiateDeposit(request: Sep24InitiateRequest): Promise<Sep24Session> {
    return this.initiate('deposit', request);
  }

  async initiateWithdrawal(request: Sep24InitiateRequest): Promise<Sep24Session> {
    return this.initiate('withdrawal', request);
  }

  private async initiate(
    flowType: Sep24FlowType,
    request: Sep24InitiateRequest,
  ): Promise<Sep24Session> {
    if (!request.correlationId.trim()) {
      throw new Error('correlationId is required');
    }
    if (this.sessionsByCorrelation.has(request.correlationId)) {
      throw new Error(`Session already exists for correlationId "${request.correlationId}"`);
    }

    const response =
      flowType === 'deposit'
        ? await this.client.initiateDeposit(request)
        : await this.client.initiateWithdrawal(request);

    if (!response.id || !response.url) {
      throw new Error('Anchor interactive response missing id or url');
    }

    const now = this.nowFn();
    const session: Sep24Session = {
      correlationId: request.correlationId,
      flowType,
      anchorTransactionId: response.id,
      interactiveUrl: response.url,
      assetCode: request.assetCode,
      account: request.account,
      providerStatus: 'incomplete',
      domainStatus: 'awaiting_user_action',
      requiresUserInteraction: true,
      isTerminal: false,
      createdAt: now,
      updatedAt: now,
    };

    this.sessionsByCorrelation.set(session.correlationId, session);
    this.correlationByAnchorTx.set(session.anchorTransactionId, session.correlationId);
    return { ...session };
  }

  /**
   * Correlate an anchor callback payload to an active session and apply state transition.
   */
  handleCallback(payload: Sep24TransactionRecord): Sep24Session {
    const correlationId =
      this.correlationByAnchorTx.get(payload.id) ??
      (payload.external_transaction_id &&
      this.sessionsByCorrelation.has(payload.external_transaction_id)
        ? payload.external_transaction_id
        : undefined);

    if (!correlationId) {
      throw new Error(`Unknown SEP-24 transaction callback id: "${payload.id}"`);
    }

    const existing = this.sessionsByCorrelation.get(correlationId)!;
    if (existing.isTerminal) {
      return { ...existing };
    }

    return this.applyProviderRecord(existing, payload);
  }

  /**
   * Cancel a non-terminal session (e.g., user closed interactive popup).
   */
  cancelSession(correlationId: string, reason = 'Cancelled by user'): Sep24Session {
    const existing = this.sessionsByCorrelation.get(correlationId);
    if (!existing) {
      throw new Error(`Unknown SEP-24 session: "${correlationId}"`);
    }
    if (existing.isTerminal) {
      return { ...existing };
    }

    const updated: Sep24Session = {
      ...existing,
      domainStatus: 'cancelled',
      requiresUserInteraction: false,
      isTerminal: true,
      message: reason,
      updatedAt: this.nowFn(),
    };
    this.sessionsByCorrelation.set(correlationId, updated);
    return { ...updated };
  }

  /**
   * Poll the anchor for transaction status updates until terminal state, explicit user-action
   * pause (when `stopOnUserAction` is true), max attempts, or timeout.
   */
  async pollTransaction(
    correlationId: string,
    options: Sep24PollOptions = {},
  ): Promise<{ session: Sep24Session; timedOut: boolean; attempts: number }> {
    const existing = this.sessionsByCorrelation.get(correlationId);
    if (!existing) {
      throw new Error(`Unknown SEP-24 session: "${correlationId}"`);
    }
    if (existing.isTerminal) {
      return { session: { ...existing }, timedOut: false, attempts: 0 };
    }

    const maxAttempts = options.maxAttempts ?? 10;
    const intervalMs = options.intervalMs ?? 1_000;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const stopOnUserAction = options.stopOnUserAction ?? false;
    const nowFn = options.now ?? this.nowFn;
    const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

    const startedAt = nowFn();
    let attempts = 0;
    let current = existing;

    while (attempts < maxAttempts) {
      if (nowFn() - startedAt >= timeoutMs) {
        return { session: { ...current }, timedOut: true, attempts };
      }

      attempts += 1;
      const record = await this.client.getTransaction(current.anchorTransactionId);
      current = this.applyProviderRecord(current, record);

      if (current.isTerminal) {
        return { session: { ...current }, timedOut: false, attempts };
      }
      if (stopOnUserAction && current.requiresUserInteraction) {
        return { session: { ...current }, timedOut: false, attempts };
      }

      if (attempts < maxAttempts) {
        await sleep(intervalMs);
      }
    }

    return { session: { ...current }, timedOut: true, attempts };
  }

  getSession(correlationId: string): Sep24Session | undefined {
    const s = this.sessionsByCorrelation.get(correlationId);
    return s ? { ...s } : undefined;
  }

  private applyProviderRecord(
    existing: Sep24Session,
    record: Sep24TransactionRecord,
  ): Sep24Session {
    const mapped = mapSep24StatusToDomain(record.status);
    const updated: Sep24Session = {
      ...existing,
      providerStatus: record.status,
      domainStatus: mapped.domainStatus,
      requiresUserInteraction: mapped.requiresUserInteraction,
      isTerminal: mapped.isTerminal,
      stellarTransactionId: record.stellar_transaction_id ?? existing.stellarTransactionId,
      message: record.message ?? existing.message,
      updatedAt: this.nowFn(),
    };
    this.sessionsByCorrelation.set(existing.correlationId, updated);
    return { ...updated };
  }
}
