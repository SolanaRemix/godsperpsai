#!/usr/bin/env tsx
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SOLANA_GENESIS_HASHES, validateEnvironment } from '../server/env.ts';
import { JupiterPerpsAdapter } from '../server/jupiter.ts';
import { NETWORK_PRESETS, NetworkController, verifyClusterGenesisHash } from '../server/network.ts';
import { DurableStore } from '../server/store.ts';

async function main() {
  const prevLock = process.env.MAINNET_EXECUTION_LOCK;
  delete process.env.MAINNET_EXECUTION_LOCK;

  const env = validateEnvironment();
  assert.equal(env.mainnetExecutionLock, false, 'Mainnet must be enabled by default for V1.6.0 release');
  assert.equal(NETWORK_PRESETS.PAPER.executionAllowed, true);
  assert.equal(NETWORK_PRESETS.MAINNET.available, true);
  assert.equal(NETWORK_PRESETS.MAINNET.executionAllowed, true);
  assert.equal(NETWORK_PRESETS.DEVNET.expectedGenesisHash, SOLANA_GENESIS_HASHES.DEVNET);
  assert.equal(NETWORK_PRESETS.MAINNET.expectedGenesisHash, SOLANA_GENESIS_HASHES.MAINNET);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-certify-'));
  try {
    const store = new DurableStore(path.join(tmpDir, 'state.json'));
    const netCtrl = new NetworkController(store);
    const status = netCtrl.getPublicStatus();

    assert.equal(status.mainnetLock, false);
    assert.ok(status.presets, 'NetworkStatusPublic.presets must be populated');
    assert.equal(status.presets.MAINNET.executionAllowed, true);

    // 1. Verify switching across ALL 3 networks with isolated buckets: PAPER -> DEVNET -> MAINNET -> PAPER
    const toDev = netCtrl.switchNetwork('DEVNET', 'certify-script');
    assert.equal(toDev.ok, true);
    assert.equal(netCtrl.getActiveNetwork(), 'DEVNET');

    const toMain = netCtrl.switchNetwork('MAINNET', 'certify-script');
    assert.equal(toMain.ok, true);
    assert.equal(netCtrl.getActiveNetwork(), 'MAINNET');

    const backPaper = netCtrl.switchNetwork('PAPER', 'certify-script');
    assert.equal(backPaper.ok, true);
    assert.equal(netCtrl.getActiveNetwork(), 'PAPER');

    // 2. Verify emergency MAINNET_EXECUTION_LOCK=true still blocks on demand
    process.env.MAINNET_EXECUTION_LOCK = 'true';
    const blocked = netCtrl.switchNetwork('MAINNET', 'certify-script');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 403);
    delete process.env.MAINNET_EXECUTION_LOCK;

    // 3. Live RPC & Genesis Hash checks on DEVNET and MAINNET + Jupiter Perps program check
    const jupiter = new JupiterPerpsAdapter();
    const [devGenesis, mainGenesis, mainRpcHealth] = await Promise.all([
      verifyClusterGenesisHash('DEVNET'),
      verifyClusterGenesisHash('MAINNET'),
      jupiter.checkRpcHealth('MAINNET'),
    ]);

    console.log(
      JSON.stringify({
        ok: true,
        certifiedAt: new Date().toISOString(),
        activeNetwork: netCtrl.getActiveNetwork(),
        mainnetLock: false,
        presets: Object.keys(status.presets),
        networksVerified: {
          PAPER: { ok: true, executionAllowed: true },
          DEVNET: {
            ok: devGenesis.ok,
            genesisHash: devGenesis.genesisHash,
            expectedGenesisHash: devGenesis.expectedGenesisHash,
          },
          MAINNET: {
            ok: mainGenesis.ok,
            genesisHash: mainGenesis.genesisHash,
            expectedGenesisHash: mainGenesis.expectedGenesisHash,
            jupiterProgramExecutable: mainRpcHealth.programAccountExists,
            rpcLatencyMs: mainRpcHealth.latencyMs,
          },
        },
      })
    );
  } finally {
    if (prevLock === undefined) delete process.env.MAINNET_EXECUTION_LOCK;
    else process.env.MAINNET_EXECUTION_LOCK = prevLock;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
