#!/usr/bin/env tsx
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SOLANA_GENESIS_HASHES, validateEnvironment } from '../server/env.ts';
import { NETWORK_PRESETS, NetworkController } from '../server/network.ts';
import { DurableStore } from '../server/store.ts';

function main() {
  const env = validateEnvironment();
  assert.equal(env.mainnetExecutionLock, true, 'MAINNET_EXECUTION_LOCK must remain true');
  assert.equal(NETWORK_PRESETS.PAPER.executionAllowed, true);
  assert.equal(NETWORK_PRESETS.MAINNET.executionAllowed, false);
  assert.equal(NETWORK_PRESETS.DEVNET.expectedGenesisHash, SOLANA_GENESIS_HASHES.DEVNET);
  assert.equal(NETWORK_PRESETS.MAINNET.expectedGenesisHash, SOLANA_GENESIS_HASHES.MAINNET);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-certify-'));
  try {
    const store = new DurableStore(path.join(tmpDir, 'state.json'));
    const netCtrl = new NetworkController(store);
    const status = netCtrl.getPublicStatus();

    assert.equal(status.mainnetLock, true);
    assert.ok(status.presets, 'NetworkStatusPublic.presets must be populated');
    assert.equal(status.presets.MAINNET.executionAllowed, false);

    const blocked = netCtrl.switchNetwork('MAINNET', 'certify-script');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 403);

    console.log(
      JSON.stringify({
        ok: true,
        certifiedAt: new Date().toISOString(),
        activeNetwork: status.activeNetwork,
        mainnetLock: status.mainnetLock,
        presets: Object.keys(status.presets),
      })
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
