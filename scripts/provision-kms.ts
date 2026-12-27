#!/usr/bin/env tsx
/**
 * Idempotent Google Cloud KMS provisioning helper for GODS PERPS AI (V1.6).
 * Default mode (--dry-run) prints exact idempotent gcloud commands and outputs
 * the exact GCP_KMS_KEY_RESOURCE string. Pass --apply to execute via gcloud CLI.
 */
import { execFileSync } from 'node:child_process';

function argValue(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) {
    return process.argv[idx + 1].trim();
  }
  return fallback;
}

const applyMode = process.argv.includes('--apply');
const project = argValue(
  '--project',
  process.env.GOOGLE_CLOUD_PROJECT?.trim() || 'flowing-camera-sskhn'
);
const region = argValue('--region', 'us-west1');
const keyring = argValue('--keyring', 'gods-perps-keyring');
const keyName = argValue('--key', 'wallet-vault-kek');
const serviceAccount = argValue(
  '--service-account',
  `gods-perps-api-sa@${project}.iam.gserviceaccount.com`
);

if (region !== 'us-west1') {
  console.error(`ERROR: Authoritative GCP KMS region must be us-west1 (got ${region}).`);
  process.exit(1);
}

const kmsKeyResource = `projects/${project}/locations/${region}/keyRings/${keyring}/cryptoKeys/${keyName}`;

function runGcloud(args: string[], ignoreFailure = false): boolean {
  try {
    execFileSync('gcloud', args, { stdio: 'inherit' });
    return true;
  } catch (err) {
    if (!ignoreFailure) throw err;
    return false;
  }
}

console.log('=== GODS PERPS AI V1.6 — Cloud KMS Provisioning Plan ===');
console.log(`Project:         ${project}`);
console.log(`Region:          ${region}`);
console.log(`KeyRing:         ${keyring}`);
console.log(`CryptoKey:       ${keyName}`);
console.log(`Runtime SA:      ${serviceAccount}`);
console.log(`Resource String: ${kmsKeyResource}`);
console.log('');

const commands: string[][] = [
  ['services', 'enable', 'cloudkms.googleapis.com', `--project=${project}`],
  ['kms', 'keyrings', 'create', keyring, `--location=${region}`, `--project=${project}`],
  [
    'kms',
    'keys',
    'create',
    keyName,
    `--keyring=${keyring}`,
    `--location=${region}`,
    '--purpose=encryption',
    '--rotation-period=90d',
    '--next-rotation-time=+90d',
    `--project=${project}`,
  ],
  [
    'kms',
    'keys',
    'add-iam-policy-binding',
    keyName,
    `--keyring=${keyring}`,
    `--location=${region}`,
    `--member=serviceAccount:${serviceAccount}`,
    '--role=roles/cloudkms.cryptoKeyEncrypterDecrypter',
    `--project=${project}`,
  ],
];

if (!applyMode) {
  console.log('Dry-run mode (pass --apply when gcloud CLI is authenticated to execute):');
  for (const cmd of commands) {
    console.log(`  gcloud ${cmd.join(' ')}`);
  }
  console.log('');
  console.log(`GCP_KMS_KEY_RESOURCE=${kmsKeyResource}`);
  process.exit(0);
}

console.log('Applying Cloud KMS configuration idempotently via gcloud...');
runGcloud(commands[0]);
const ringExists = runGcloud(
  ['kms', 'keyrings', 'describe', keyring, `--location=${region}`, `--project=${project}`],
  true
);
if (!ringExists) runGcloud(commands[1]);

const keyExists = runGcloud(
  [
    'kms',
    'keys',
    'describe',
    keyName,
    `--keyring=${keyring}`,
    `--location=${region}`,
    `--project=${project}`,
  ],
  true
);
if (!keyExists) runGcloud(commands[2]);

runGcloud(commands[3]);

console.log('');
console.log(`Provisioned & bound successfully:`);
console.log(`GCP_KMS_KEY_RESOURCE=${kmsKeyResource}`);
