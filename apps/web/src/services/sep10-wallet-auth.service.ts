import {
  Account,
  Keypair,
  Operation,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-sdk";

export interface Sep10ChallengeOptions {
  serverAccountId: string;
  serverSecret: string;
  clientAccountId: string;
  homeDomain: string;
  webAuthDomain: string;
  networkPassphrase: string;
  nonce: string;
  sequence?: string;
  timeoutSeconds?: number;
}

export interface Sep10VerificationOptions {
  challengeXdr: string;
  serverAccountId: string;
  clientAccountId: string;
  homeDomain: string;
  webAuthDomain: string;
  networkPassphrase: string;
  nonce: string;
  nowMs?: number;
}

export interface Sep10VerificationResult {
  accountId: string;
  nonce: string;
  networkPassphrase: string;
}

export interface Sep10ReplayStore {
  has(nonce: string): boolean;
  add(nonce: string): void;
}

export class InMemorySep10ReplayStore implements Sep10ReplayStore {
  private readonly nonces = new Set<string>();

  has(nonce: string): boolean {
    return this.nonces.has(nonce);
  }

  add(nonce: string): void {
    this.nonces.add(nonce);
  }
}

export interface Sep10WalletAuthServiceContract {
  createChallenge(options: Sep10ChallengeOptions): string;
  verifyChallenge(
    options: Sep10VerificationOptions,
    replayStore: Sep10ReplayStore,
  ): Sep10VerificationResult;
}

export class Sep10WalletAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Sep10WalletAuthError";
  }
}

export class Sep10WalletAuthService implements Sep10WalletAuthServiceContract {
  createChallenge(options: Sep10ChallengeOptions): string {
    const server = Keypair.fromSecret(options.serverSecret);
    if (server.publicKey() !== options.serverAccountId) {
      throw new Sep10WalletAuthError("Server secret does not match server account");
    }

    const nonce = Buffer.from(options.nonce);
    const account = new Account(options.serverAccountId, options.sequence ?? "0");
    const transaction = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: options.networkPassphrase,
    })
      .addOperation(
        Operation.manageData({
          source: options.serverAccountId,
          name: "web_auth_domain",
          value: options.webAuthDomain,
        }),
      )
      .addOperation(
        Operation.manageData({
          source: options.clientAccountId,
          name: `${options.homeDomain} auth`,
          value: nonce,
        }),
      )
      .setTimeout(options.timeoutSeconds ?? 300)
      .build();

    transaction.sign(server);
    return transaction.toXDR();
  }

  verifyChallenge(
    options: Sep10VerificationOptions,
    replayStore: Sep10ReplayStore,
  ): Sep10VerificationResult {
    let transaction: Transaction;
    try {
      transaction = TransactionBuilder.fromXDR(
        options.challengeXdr,
        options.networkPassphrase,
      ) as Transaction;
    } catch {
      throw new Sep10WalletAuthError("Invalid challenge transaction");
    }

    if (transaction.constructor.name === "FeeBumpTransaction") {
      throw new Sep10WalletAuthError("Fee bump challenges are not accepted");
    }

    const maxTime = transaction.timeBounds?.maxTime;
    if (!maxTime || maxTime === "0") {
      throw new Sep10WalletAuthError("Challenge expiration is required");
    }
    const nowSeconds = (options.nowMs ?? Date.now()) / 1000;
    if (Number(maxTime) <= nowSeconds) {
      throw new Sep10WalletAuthError("Challenge has expired");
    }

    const domainOp = transaction.operations.find(
      (operation) =>
        operation.type === "manageData" &&
        operation.name === "web_auth_domain",
    );
    const domainValue =
      domainOp?.type === "manageData" && Buffer.isBuffer(domainOp.value)
        ? domainOp.value.toString("utf8")
        : domainOp?.type === "manageData"
          ? domainOp.value
          : undefined;
    if (
      !domainOp ||
      domainOp.type !== "manageData" ||
      domainOp.source !== options.serverAccountId ||
      domainValue !== options.webAuthDomain
    ) {
      throw new Sep10WalletAuthError("Invalid web authentication domain");
    }

    const authOp = transaction.operations.find(
      (operation) =>
        operation.type === "manageData" &&
        operation.name === `${options.homeDomain} auth`,
    );
    if (
      !authOp ||
      authOp.type !== "manageData" ||
      authOp.source !== options.clientAccountId
    ) {
      throw new Sep10WalletAuthError("Invalid client authentication operation");
    }

    const nonceValue =
      Buffer.isBuffer(authOp.value)
        ? authOp.value.toString("utf8")
        : authOp.value;
    if (nonceValue !== options.nonce) {
      throw new Sep10WalletAuthError("Challenge nonce mismatch");
    }

    const transactionHash = transaction.hash(options.networkPassphrase);
    if (!this.hasValidSignature(transaction, transactionHash, options.serverAccountId)) {
      throw new Sep10WalletAuthError("Invalid server signature");
    }
    if (!this.hasValidSignature(transaction, transactionHash, options.clientAccountId)) {
      throw new Sep10WalletAuthError("Invalid client signature");
    }

    if (replayStore.has(options.nonce)) {
      throw new Sep10WalletAuthError("Challenge nonce has already been used");
    }
    replayStore.add(options.nonce);

    return {
      accountId: options.clientAccountId,
      nonce: options.nonce,
      networkPassphrase: options.networkPassphrase,
    };
  }

  private hasValidSignature(
    transaction: Transaction,
    transactionHash: Buffer,
    accountId: string,
  ): boolean {
    const keypair = Keypair.fromPublicKey(accountId);
    return transaction.signatures.some((signature) =>
      keypair.verify(transactionHash, signature.signature),
    );
  }
}

export const defaultSep10WalletAuthService = new Sep10WalletAuthService();
