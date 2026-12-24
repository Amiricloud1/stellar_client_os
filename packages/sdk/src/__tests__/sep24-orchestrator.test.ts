import { describe, expect, it } from 'vitest';
import {
  mapSep24StatusToDomain,
  Sep24Orchestrator,
  type Sep24AnchorClient,
  type Sep24InitiateRequest,
  type Sep24InteractiveResponse,
  type Sep24ProviderStatus,
  type Sep24TransactionRecord,
} from '../sep24-orchestrator.js';

const ACCOUNT = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';

class SandboxSep24Anchor implements Sep24AnchorClient {
  private readonly queues = new Map<string, Sep24ProviderStatus[]>();
  private counter = 0;

  setStatusSequence(anchorTxId: string, statuses: Sep24ProviderStatus[]): void {
    this.queues.set(anchorTxId, [...statuses]);
  }

  async initiateDeposit(req: Sep24InitiateRequest): Promise<Sep24InteractiveResponse> {
    this.counter += 1;
    const id = `dep_${this.counter}`;
    return {
      type: 'interactive_customer_info_needed',
      id,
      url: `https://sandbox-anchor.example/sep24/deposit/${id}?account=${req.account}`,
    };
  }

  async initiateWithdrawal(req: Sep24InitiateRequest): Promise<Sep24InteractiveResponse> {
    this.counter += 1;
    const id = `wd_${this.counter}`;
    return {
      type: 'interactive_customer_info_needed',
      id,
      url: `https://sandbox-anchor.example/sep24/withdraw/${id}?account=${req.account}`,
    };
  }

  async getTransaction(anchorTransactionId: string): Promise<Sep24TransactionRecord> {
    const queue = this.queues.get(anchorTransactionId) ?? ['incomplete'];
    const status = queue.length > 1 ? queue.shift()! : queue[0];
    return {
      id: anchorTransactionId,
      kind: anchorTransactionId.startsWith('dep_') ? 'deposit' : 'withdrawal',
      status,
      stellar_transaction_id: status === 'completed' ? `stellar_tx_${anchorTransactionId}` : undefined,
      message: status === 'error' ? 'Provider settlement rejected' : undefined,
    };
  }
}

describe('SEP-24 anchor deposit & withdrawal orchestration (#326)', () => {
  it('completes a full deposit lifecycle with callback correlation and status polling', async () => {
    const anchor = new SandboxSep24Anchor();
    const orchestrator = new Sep24Orchestrator(anchor, { now: () => 1_700_000_000_000 });

    const session = await orchestrator.initiateDeposit({
      correlationId: 'corr_dep_1',
      assetCode: 'USDC',
      account: ACCOUNT,
      amount: '150.00',
    });

    expect(session.domainStatus).toBe('awaiting_user_action');
    expect(session.requiresUserInteraction).toBe(true);

    // Callback arrives while user completes bank transfer.
    const afterCallback = orchestrator.handleCallback({
      id: session.anchorTransactionId,
      kind: 'deposit',
      status: 'pending_anchor',
    });
    expect(afterCallback.domainStatus).toBe('processing');
    expect(afterCallback.requiresUserInteraction).toBe(false);

    anchor.setStatusSequence(session.anchorTransactionId, ['pending_stellar', 'completed']);
    const poll = await orchestrator.pollTransaction('corr_dep_1', {
      maxAttempts: 5,
      intervalMs: 0,
      sleep: async () => {},
    });

    expect(poll.timedOut).toBe(false);
    expect(poll.session.domainStatus).toBe('completed');
    expect(poll.session.isTerminal).toBe(true);
    expect(poll.session.stellarTransactionId).toBe(`stellar_tx_${session.anchorTransactionId}`);
  });

  it('handles withdrawal lifecycle and explicitly surfaces pending user interaction', async () => {
    const anchor = new SandboxSep24Anchor();
    const orchestrator = new Sep24Orchestrator(anchor);

    const session = await orchestrator.initiateWithdrawal({
      correlationId: 'corr_wd_1',
      assetCode: 'USDC',
      account: ACCOUNT,
      amount: '75.00',
    });

    anchor.setStatusSequence(session.anchorTransactionId, ['pending_user_transfer_start']);
    const paused = await orchestrator.pollTransaction('corr_wd_1', {
      maxAttempts: 3,
      stopOnUserAction: true,
      sleep: async () => {},
    });

    expect(paused.timedOut).toBe(false);
    expect(paused.session.domainStatus).toBe('awaiting_user_action');
    expect(paused.session.requiresUserInteraction).toBe(true);
    expect(paused.session.isTerminal).toBe(false);
  });

  it('handles polling timeout, user cancellation, and provider error terminal states', async () => {
    const anchor = new SandboxSep24Anchor();
    const orchestrator = new Sep24Orchestrator(anchor);

    // Timeout case
    const sTimeout = await orchestrator.initiateDeposit({
      correlationId: 'corr_timeout',
      assetCode: 'USDC',
      account: ACCOUNT,
    });
    anchor.setStatusSequence(sTimeout.anchorTransactionId, ['pending_external']);
    const timedOut = await orchestrator.pollTransaction('corr_timeout', {
      maxAttempts: 2,
      intervalMs: 0,
      sleep: async () => {},
    });
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.attempts).toBe(2);

    // Cancellation case
    await orchestrator.initiateWithdrawal({
      correlationId: 'corr_cancel',
      assetCode: 'USDC',
      account: ACCOUNT,
    });
    const cancelled = orchestrator.cancelSession('corr_cancel', 'User closed anchor window');
    expect(cancelled.domainStatus).toBe('cancelled');
    expect(cancelled.isTerminal).toBe(true);

    // Provider error case
    const sError = await orchestrator.initiateDeposit({
      correlationId: 'corr_error',
      assetCode: 'USDC',
      account: ACCOUNT,
    });
    anchor.setStatusSequence(sError.anchorTransactionId, ['error']);
    const errored = await orchestrator.pollTransaction('corr_error', {
      maxAttempts: 2,
      intervalMs: 0,
      sleep: async () => {},
    });
    expect(errored.timedOut).toBe(false);
    expect(errored.session.domainStatus).toBe('failed');
    expect(errored.session.isTerminal).toBe(true);
  });

  it('maps all SEP-24 terminal and non-terminal statuses deterministically', () => {
    expect(mapSep24StatusToDomain('completed')).toEqual({
      domainStatus: 'completed',
      requiresUserInteraction: false,
      isTerminal: true,
    });
    expect(mapSep24StatusToDomain('expired')).toEqual({
      domainStatus: 'expired',
      requiresUserInteraction: false,
      isTerminal: true,
    });
    expect(mapSep24StatusToDomain('too_large').domainStatus).toBe('failed');
    expect(mapSep24StatusToDomain('pending_trust').requiresUserInteraction).toBe(true);
  });
});
