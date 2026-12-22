/**
 * Network-aware data access boundary tests — issue #379
 *
 * Proves that identical contract addresses and transaction hashes on different
 * networks are stored, retrieved, and listed independently.  A record written
 * under "testnet" must never appear in results scoped to "mainnet" (and vice
 * versa), even when the contract address or transaction hash string is
 * byte-for-byte identical.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  DeploymentRegistry,
  DeploymentRegistryError,
  InMemoryDeploymentStore,
  type DeploymentRecord,
  type DeploymentRecordInput,
  type NetworkScopedRef,
} from '../deployer/DeploymentRegistry.js';

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

/** A syntactically valid Stellar contract address (C… 56 chars base-32). */
const SAME_ADDRESS = 'CA3DIUFFHMAWENXSH2NBI7OVOQ7MU6LZMKHRV5ABWGIT24IUG3QKGIJX';

/** A second valid address used in multi-contract tests. */
const OTHER_ADDRESS = 'CBX5CH2GDKOXXCHTR6OSPYM3HZX3PP2GJI7FYGGHREA232D2F7WV75IH';

/** 64-char lowercase hex strings — same value used on both networks. */
const SAME_WASM_HASH = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const SAME_TX_HASH   = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';

/** Different wasm/tx hashes so we can verify field-level isolation too. */
const MAINNET_WASM_HASH = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
const MAINNET_TX_HASH   = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

function makeInput(
  overrides: Partial<DeploymentRecordInput> = {},
): DeploymentRecordInput {
  return {
    environment: 'default',
    network: 'testnet',
    address: SAME_ADDRESS,
    ledger: 1_000_000,
    specVersion: '0.1.0',
    wasmHash: SAME_WASM_HASH,
    txHash: SAME_TX_HASH,
    state: 'active',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('DeploymentRegistry — network isolation (issue #379)', () => {
  let store: InMemoryDeploymentStore;
  let registry: DeploymentRegistry;

  beforeEach(() => {
    store = new InMemoryDeploymentStore();
    registry = new DeploymentRegistry({ store });
  });

  // ── 1. getDeployment does not cross network boundaries ──────────────────

  it('stores testnet and mainnet records for the same address independently', async () => {
    await registry.recordDeployment(
      makeInput({ network: 'testnet', ledger: 1_000_000 }),
    );
    await registry.recordDeployment(
      makeInput({
        network: 'mainnet',
        ledger: 2_000_000,
        wasmHash: MAINNET_WASM_HASH,
        txHash: MAINNET_TX_HASH,
      }),
    );

    const tn = await registry.getDeployment('default', 'testnet', SAME_ADDRESS);
    const mn = await registry.getDeployment('default', 'mainnet', SAME_ADDRESS);

    expect(tn.network).toBe('testnet');
    expect(tn.ledger).toBe(1_000_000);
    expect(tn.wasmHash).toBe(SAME_WASM_HASH);
    expect(tn.txHash).toBe(SAME_TX_HASH);

    expect(mn.network).toBe('mainnet');
    expect(mn.ledger).toBe(2_000_000);
    expect(mn.wasmHash).toBe(MAINNET_WASM_HASH);
    expect(mn.txHash).toBe(MAINNET_TX_HASH);
  });

  it('throws not_found when retrieving a testnet address under mainnet', async () => {
    await registry.recordDeployment(makeInput({ network: 'testnet' }));

    await expect(
      registry.getDeployment('default', 'mainnet', SAME_ADDRESS),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof DeploymentRegistryError && err.code === 'not_found'
      );
    });
  });

  it('throws not_found when retrieving a mainnet address under testnet', async () => {
    await registry.recordDeployment(
      makeInput({
        network: 'mainnet',
        wasmHash: MAINNET_WASM_HASH,
        txHash: MAINNET_TX_HASH,
      }),
    );

    await expect(
      registry.getDeployment('default', 'testnet', SAME_ADDRESS),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof DeploymentRegistryError && err.code === 'not_found'
      );
    });
  });

  // ── 2. listByNetwork only returns records for the requested network ──────

  it('listByNetwork returns only testnet records when queried for testnet', async () => {
    await registry.recordDeployment(makeInput({ network: 'testnet' }));
    await registry.recordDeployment(
      makeInput({
        network: 'mainnet',
        wasmHash: MAINNET_WASM_HASH,
        txHash: MAINNET_TX_HASH,
      }),
    );

    const results = await registry.listByNetwork('testnet');

    expect(results).toHaveLength(1);
    expect(results[0].network).toBe('testnet');
    expect(results[0].address).toBe(SAME_ADDRESS);
  });

  it('listByNetwork returns only mainnet records when queried for mainnet', async () => {
    await registry.recordDeployment(makeInput({ network: 'testnet' }));
    await registry.recordDeployment(
      makeInput({
        network: 'mainnet',
        wasmHash: MAINNET_WASM_HASH,
        txHash: MAINNET_TX_HASH,
      }),
    );

    const results = await registry.listByNetwork('mainnet');

    expect(results).toHaveLength(1);
    expect(results[0].network).toBe('mainnet');
  });

  it('listByNetwork returns empty array when no records exist for that network', async () => {
    await registry.recordDeployment(makeInput({ network: 'testnet' }));

    const results = await registry.listByNetwork('mainnet');
    expect(results).toHaveLength(0);
  });

  it('listByNetwork with multiple contracts on the same network returns all of them', async () => {
    await registry.recordDeployment(
      makeInput({ network: 'testnet', address: SAME_ADDRESS }),
    );
    await registry.recordDeployment(
      makeInput({
        network: 'testnet',
        address: OTHER_ADDRESS,
        txHash: MAINNET_TX_HASH, // different tx to avoid collision on same address
      }),
    );
    await registry.recordDeployment(
      makeInput({
        network: 'mainnet',
        wasmHash: MAINNET_WASM_HASH,
        txHash: MAINNET_TX_HASH,
      }),
    );

    const results = await registry.listByNetwork('testnet');
    expect(results).toHaveLength(2);
    expect(results.every(r => r.network === 'testnet')).toBe(true);
  });

  // ── 3. listByEnvironment does NOT leak cross-network records ─────────────

  it('listByEnvironment preserves network field on every returned record', async () => {
    await registry.recordDeployment(
      makeInput({ network: 'testnet', environment: 'default' }),
    );
    await registry.recordDeployment(
      makeInput({
        network: 'mainnet',
        environment: 'default',
        wasmHash: MAINNET_WASM_HASH,
        txHash: MAINNET_TX_HASH,
      }),
    );

    const results = await registry.listByEnvironment('default');
    expect(results).toHaveLength(2);

    const networks = new Set(results.map(r => r.network));
    expect(networks.has('testnet')).toBe(true);
    expect(networks.has('mainnet')).toBe(true);

    // Every record must carry a non-empty network — no record arrives "naked".
    for (const record of results) {
      expect(typeof record.network).toBe('string');
      expect(record.network.length).toBeGreaterThan(0);
    }
  });

  // ── 4. wasmHash and txHash travel with their network identity ────────────

  it('every returned DeploymentRecord exposes wasmHash and txHash alongside network', async () => {
    await registry.recordDeployment(makeInput({ network: 'testnet' }));

    const record = await registry.getDeployment('default', 'testnet', SAME_ADDRESS);

    // Chain-derived values are always co-located with their network.
    const ref: NetworkScopedRef = { network: record.network, value: record.address };
    expect(ref.network).toBe('testnet');
    expect(ref.value).toBe(SAME_ADDRESS);

    expect(record.wasmHash).toBe(SAME_WASM_HASH);
    expect(record.txHash).toBe(SAME_TX_HASH);
  });

  it('identical txHash on different networks are stored and read back independently', async () => {
    // Both records share the same txHash string but belong to different networks.
    await registry.recordDeployment(
      makeInput({ network: 'testnet', address: SAME_ADDRESS, txHash: SAME_TX_HASH }),
    );
    await registry.recordDeployment(
      makeInput({
        network: 'mainnet',
        address: SAME_ADDRESS,
        txHash: SAME_TX_HASH, // intentionally identical
        wasmHash: MAINNET_WASM_HASH,
      }),
    );

    const tn = await registry.getDeployment('default', 'testnet', SAME_ADDRESS);
    const mn = await registry.getDeployment('default', 'mainnet', SAME_ADDRESS);

    // Same txHash string — but records are unambiguously network-scoped.
    expect(tn.txHash).toBe(SAME_TX_HASH);
    expect(mn.txHash).toBe(SAME_TX_HASH);
    expect(tn.network).toBe('testnet');
    expect(mn.network).toBe('mainnet');

    // listByNetwork confirms each is isolated to its own network.
    const tnList = await registry.listByNetwork('testnet');
    const mnList = await registry.listByNetwork('mainnet');

    expect(tnList.every(r => r.network === 'testnet')).toBe(true);
    expect(mnList.every(r => r.network === 'mainnet')).toBe(true);
  });

  it('identical wasmHash on different networks does not cause record collision', async () => {
    // Same WASM binary deployed to both networks — common upgrade scenario.
    await registry.recordDeployment(
      makeInput({ network: 'testnet', address: SAME_ADDRESS, wasmHash: SAME_WASM_HASH }),
    );
    await registry.recordDeployment(
      makeInput({
        network: 'mainnet',
        address: SAME_ADDRESS,
        wasmHash: SAME_WASM_HASH, // intentionally identical
        txHash: MAINNET_TX_HASH,
      }),
    );

    const tnRecords = await registry.listByNetwork('testnet');
    const mnRecords = await registry.listByNetwork('mainnet');

    expect(tnRecords).toHaveLength(1);
    expect(mnRecords).toHaveLength(1);
    expect(tnRecords[0].network).toBe('testnet');
    expect(mnRecords[0].network).toBe('mainnet');
  });

  // ── 5. Validation rejects records missing required hash fields ───────────

  it('rejects a record with a missing wasmHash', async () => {
    const bad = { ...makeInput(), wasmHash: '' } as DeploymentRecordInput;
    await expect(registry.recordDeployment(bad)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DeploymentRegistryError && err.code === 'invalid_record',
    );
  });

  it('rejects a record with a non-hex wasmHash', async () => {
    const bad = makeInput({ wasmHash: 'not-a-hex-string-at-all-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' });
    await expect(registry.recordDeployment(bad)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DeploymentRegistryError && err.code === 'invalid_record',
    );
  });

  it('rejects a record with a missing txHash', async () => {
    const bad = { ...makeInput(), txHash: '' } as DeploymentRecordInput;
    await expect(registry.recordDeployment(bad)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DeploymentRegistryError && err.code === 'invalid_record',
    );
  });

  it('rejects a record with a 63-char (too short) txHash', async () => {
    const bad = makeInput({ txHash: 'a'.repeat(63) });
    await expect(registry.recordDeployment(bad)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DeploymentRegistryError && err.code === 'invalid_record',
    );
  });

  it('rejects a record with an invalid sourceCommit (not 40 hex chars)', async () => {
    const bad = makeInput({ sourceCommit: 'not-a-git-sha' });
    await expect(registry.recordDeployment(bad)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DeploymentRegistryError && err.code === 'invalid_record',
    );
  });

  it('accepts a record with a valid 40-char sourceCommit', async () => {
    const input = makeInput({ sourceCommit: 'abc1234def5678901234567890abcdef12345678' });
    const record = await registry.recordDeployment(input);
    expect(record.sourceCommit).toBe('abc1234def5678901234567890abcdef12345678');
  });

  it('accepts a record without sourceCommit', async () => {
    const input = makeInput();
    delete (input as Partial<DeploymentRecordInput>).sourceCommit;
    const record = await registry.recordDeployment(input);
    expect(record.sourceCommit).toBeUndefined();
  });

  // ── 6. listByNetwork rejects an empty network string ────────────────────

  it('listByNetwork throws invalid_record for an empty network string', async () => {
    await expect(registry.listByNetwork('')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DeploymentRegistryError && err.code === 'invalid_record',
    );
  });

  // ── 7. transitionState is network-scoped ─────────────────────────────────

  it('transitioning state on testnet does not affect the mainnet record', async () => {
    await registry.recordDeployment(
      makeInput({ network: 'testnet', state: 'pending' }),
    );
    await registry.recordDeployment(
      makeInput({
        network: 'mainnet',
        state: 'pending',
        wasmHash: MAINNET_WASM_HASH,
        txHash: MAINNET_TX_HASH,
      }),
    );

    await registry.transitionState('default', 'testnet', SAME_ADDRESS, 'active');

    const tn = await registry.getDeployment('default', 'testnet', SAME_ADDRESS);
    const mn = await registry.getDeployment('default', 'mainnet', SAME_ADDRESS);

    expect(tn.state).toBe('active');
    expect(mn.state).toBe('pending'); // mainnet record is untouched
  });
});
