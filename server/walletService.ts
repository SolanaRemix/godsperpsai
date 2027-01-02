import crypto from 'node:crypto';
import {
  Connection,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import { AuthService } from './auth.ts';
import {
  DEFAULT_SOLANA_DEVNET_RPC_URL,
  DEFAULT_SOLANA_MAINNET_RPC_URL,
  resolveMainnetExecutionLock,
  resolveNetworkRpcUrl,
  SOLANA_GENESIS_HASHES,
} from './env.ts';
import { getCloudKmsKeyResourceName } from './gcpKms.ts';
import { ALLOWED_SOLANA_PROGRAM_IDS, AutomationSignerPolicyGuard } from './signer.ts';
import { createEmptyMultiUserWalletState, DurableStore, getTodayUtcKey, redactSecrets } from './store.ts';
import {
  AssetSymbol,
  AuthUserPublic,
  AuditSeverity,
  DirectionMode,
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
  NetworkMode,
  TARGET_NOTIONAL_USD,
  TradeSide,
} from './types.ts';
import {
  EmbeddedWalletProvider,
  PaperSimulatedWalletProvider,
  TransactionSimulationResult,
  validateDelegatedSigningRequest,
} from './walletProvider.ts';
import {
  ALLOWED_DELEGATED_ACTIONS,
  AuthenticatedRecoveryBundle,
  CollateralValidationResult,
  DEFAULT_DELEGATED_SESSION_TTL_MS,
  DEFAULT_MIN_SOL_GAS_RESERVE,
  DEFAULT_POLICY_CEILINGS,
  DEFAULT_WALLET_DAILY_NOTIONAL_LIMIT_USD,
  DEFAULT_WALLET_DAILY_TX_LIMIT,
  DelegatedAllowedAction,
  DelegatedProhibitedAction,
  DelegatedWalletSession,
  EncryptedWalletKeyRecord,
  GasReserveEstimate,
  MAX_DELEGATED_SESSION_TTL_MS,
  MultiUserWalletStoreState,
  PROHIBITED_DELEGATED_ACTIONS,
  SupportedCollateralSymbol,
  SwapQuotePreview,
  UserWalletBalances,
  UserWalletDashboard,
  UserWalletRecord,
  VERIFIED_TOKEN_MINTS,
  WalletAuditEvent,
  WalletDepositRecord,
  WalletFeeLedgerEntry,
  WalletNetworkRecord,
  WalletPermissionPolicy,
  WalletRecoveryEvent,
  WalletTransactionRecord,
  WalletWithdrawalRecord,
  WithdrawalPreviewResult,
} from './walletTypes.ts';
import {
  createAuthenticatedRecoveryBackup,
  getWalletEncryptionVersion,
  parseWalletMasterKey,
  restoreVaultKeysFromRecoveryBackup,
  rotateVaultKeyRecord,
  zeroBuffer,
} from './walletVault.ts';

const JUPITER_SWAP_QUOTE_ORIGIN = 'https://lite-api.jup.ag';
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const SPL_TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const BASE_SOL_TX_FEE = 0.000005; // 5,000 lamports
const DEFAULT_PRIORITY_FEE_SOL = 0.00002; // 20,000 lamports
const ATA_RENT_ESTIMATE_SOL = 0.00203928; // Standard SPL Token account rent exemption

export async function deriveAssociatedTokenAddress(owner: PublicKey, mint: PublicKey): Promise<PublicKey> {
  const [ata] = await PublicKey.findProgramAddress(
    [Buffer.from(owner.toBytes()), Buffer.from(SPL_TOKEN_PROGRAM_ID.toBytes()), Buffer.from(mint.toBytes())],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata;
}

export function createAssociatedTokenIdempotentInstruction(params: {
  payer: PublicKey;
  associatedToken: PublicKey;
  owner: PublicKey;
  mint: PublicKey;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: params.payer, isSigner: true, isWritable: true },
      { pubkey: params.associatedToken, isSigner: false, isWritable: true },
      { pubkey: params.owner, isSigner: false, isWritable: false },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(SYSTEM_PROGRAM_ID), isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]), // CreateIdempotent instruction
  });
}

export function createSplTransferCheckedInstruction(params: {
  source: PublicKey;
  mint: PublicKey;
  destination: PublicKey;
  owner: PublicKey;
  amountRaw: bigint;
  decimals: number;
}): TransactionInstruction {
  const data = Buffer.alloc(10);
  data.writeUInt8(12, 0); // TransferChecked instruction opcode
  data.writeBigUInt64LE(params.amountRaw, 1);
  data.writeUInt8(params.decimals, 9);
  return new TransactionInstruction({
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: params.source, isSigner: false, isWritable: true },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: params.destination, isSigner: false, isWritable: true },
      { pubkey: params.owner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

export async function buildSolOrSplTransferTransaction(params: {
  sender: PublicKey;
  recipient: PublicKey;
  asset: SupportedCollateralSymbol;
  mint: string;
  decimals: number;
  amount: number;
  recentBlockhash: string;
  createRecipientAta?: boolean;
}): Promise<Transaction> {
  const tx = new Transaction({
    recentBlockhash: params.recentBlockhash as never,
    feePayer: params.sender,
  });
  if (params.asset === 'SOL') {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: params.sender,
        toPubkey: params.recipient,
        lamports: Math.round(params.amount * LAMPORTS_PER_SOL),
      })
    );
  } else {
    const mintPk = new PublicKey(params.mint);
    const sourceAta = await deriveAssociatedTokenAddress(params.sender, mintPk);
    const destAta = await deriveAssociatedTokenAddress(params.recipient, mintPk);
    if (params.createRecipientAta) {
      tx.add(
        createAssociatedTokenIdempotentInstruction({
          payer: params.sender,
          associatedToken: destAta,
          owner: params.recipient,
          mint: mintPk,
        })
      );
    }
    const scale = 10 ** params.decimals;
    const rawAmount = BigInt(Math.round(params.amount * scale));
    tx.add(
      createSplTransferCheckedInstruction({
        source: sourceAta,
        mint: mintPk,
        destination: destAta,
        owner: params.sender,
        amountRaw: rawAmount,
        decimals: params.decimals,
      })
    );
  }
  return tx;
}

export interface OnChainTxLookupResult {
  found: boolean;
  finalized: boolean;
  err: unknown | null;
  slot: number | null;
  fromAddress: string | null;
  solDeltaLamports: number;
  splDeltasByMint: Record<string, { amount: number; decimals: number }>;
  genesisHashValid: boolean;
  genesisHash: string | null;
  error: string | null;
}

export interface OnChainBalanceLookupResult {
  ok: boolean;
  balances?: UserWalletBalances;
  genesisHash?: string | null;
  error?: string;
}

export interface TransferPrepResult {
  ok: boolean;
  blockhash?: string;
  lastValidBlockHeight?: number;
  recipientAtaExists?: boolean;
  genesisHash?: string | null;
  error?: string;
}

export interface BroadcastTxResult {
  ok: boolean;
  txSignature?: string;
  error?: string;
}

export interface SolanaWalletRpcClient {
  verifyAndFetchTransaction(params: {
    network: 'DEVNET' | 'MAINNET';
    txSignature: string;
    destinationAddress: string;
  }): Promise<OnChainTxLookupResult>;
  fetchWalletBalances(params: {
    network: 'DEVNET' | 'MAINNET';
    walletAddress: string;
  }): Promise<OnChainBalanceLookupResult>;
  prepareTransferContext?(params: {
    network: 'DEVNET' | 'MAINNET';
    mint: string;
    isNativeSol: boolean;
    recipientAddress: string;
  }): Promise<TransferPrepResult>;
  broadcastAndConfirmTransaction?(params: {
    network: 'DEVNET' | 'MAINNET';
    signedTxBase64: string;
    blockhash: string;
    lastValidBlockHeight: number;
  }): Promise<BroadcastTxResult>;
}

function getRpcEndpointForCluster(network: 'DEVNET' | 'MAINNET'): string {
  const raw =
    network === 'DEVNET'
      ? process.env.SOLANA_DEVNET_RPC_URL ?? DEFAULT_SOLANA_DEVNET_RPC_URL
      : process.env.SOLANA_RPC_URL ?? DEFAULT_SOLANA_MAINNET_RPC_URL;
  const resolved = resolveNetworkRpcUrl(network, raw);
  return resolved.url;
}

/**
 * Default live Solana RPC client using strictly network-isolated Connection endpoints.
 * Validates cluster genesis hash BEFORE accepting any deposit or balance readback.
 */
export class LiveSolanaWalletRpcClient implements SolanaWalletRpcClient {
  private async verifyClusterIdentity(
    conn: Connection,
    network: 'DEVNET' | 'MAINNET'
  ): Promise<{ valid: boolean; actualGenesisHash: string | null; error: string | null }> {
    try {
      const actual = await conn.getGenesisHash();
      const expected = SOLANA_GENESIS_HASHES[network];
      if (actual !== expected) {
        return {
          valid: false,
          actualGenesisHash: actual,
          error: `NETWORK MISMATCH: ${network} RPC genesis hash (${actual}) does not match expected ${network} (${expected}).`,
        };
      }
      return { valid: true, actualGenesisHash: actual, error: null };
    } catch (err) {
      return {
        valid: false,
        actualGenesisHash: null,
        error: err instanceof Error ? err.message : `Unable to verify ${network} cluster genesis hash.`,
      };
    }
  }

  async verifyAndFetchTransaction(params: {
    network: 'DEVNET' | 'MAINNET';
    txSignature: string;
    destinationAddress: string;
  }): Promise<OnChainTxLookupResult> {
    const rpcUrl = getRpcEndpointForCluster(params.network);
    const conn = new Connection(rpcUrl, 'finalized');
    const idCheck = await this.verifyClusterIdentity(conn, params.network);
    if (!idCheck.valid) {
      return {
        found: false,
        finalized: false,
        err: 'NETWORK_IDENTITY_MISMATCH',
        slot: null,
        fromAddress: null,
        solDeltaLamports: 0,
        splDeltasByMint: {},
        genesisHashValid: false,
        genesisHash: idCheck.actualGenesisHash,
        error: idCheck.error ?? `Solana RPC cluster genesis hash does not match ${params.network}.`,
      };
    }

    try {
      const sigStatus = await conn.getSignatureStatuses([params.txSignature], {
        searchTransactionHistory: true,
      });
      const st = sigStatus.value[0];
      if (!st || st.confirmationStatus !== 'finalized') {
        return {
          found: Boolean(st),
          finalized: false,
          err: st?.err ?? null,
          slot: st?.slot !== undefined && st?.slot !== null ? Number(st.slot) : null,
          fromAddress: null,
          solDeltaLamports: 0,
          splDeltasByMint: {},
          genesisHashValid: true,
          genesisHash: idCheck.actualGenesisHash,
          error: 'Transaction is not yet finalized on Solana. Unconfirmed transfers are never credited.',
        };
      }

      const tx = await conn.getTransaction(params.txSignature, {
        commitment: 'finalized',
        maxSupportedTransactionVersion: 0,
      });

      if (!tx || !tx.meta) {
        return {
          found: false,
          finalized: false,
          err: 'TX_NOT_FOUND',
          slot: st.slot !== undefined && st.slot !== null ? Number(st.slot) : null,
          fromAddress: null,
          solDeltaLamports: 0,
          splDeltasByMint: {},
          genesisHashValid: true,
          genesisHash: idCheck.actualGenesisHash,
          error: 'Finalized transaction details could not be retrieved from Solana RPC.',
        };
      }

      if (tx.meta.err) {
        return {
          found: true,
          finalized: true,
          err: tx.meta.err,
          slot: Number(tx.slot),
          fromAddress: null,
          solDeltaLamports: 0,
          splDeltasByMint: {},
          genesisHashValid: true,
          genesisHash: idCheck.actualGenesisHash,
          error: 'On-chain transaction failed execution (meta.err non-null).',
        };
      }

      const accountKeys = tx.transaction.message.getAccountKeys();
      const staticKeys: string[] = accountKeys.staticAccountKeys.map((k) => String(k.toBase58()));
      const fromAddress = staticKeys[0] ?? null;
      const destIdx = staticKeys.indexOf(params.destinationAddress);

      let solDeltaLamports = 0;
      if (destIdx >= 0 && tx.meta.preBalances[destIdx] !== undefined && tx.meta.postBalances[destIdx] !== undefined) {
        solDeltaLamports = Number(tx.meta.postBalances[destIdx]) - Number(tx.meta.preBalances[destIdx]);
      }

      const splDeltasByMint: Record<string, { amount: number; decimals: number }> = {};
      const preTokens = tx.meta.preTokenBalances ?? [];
      const postTokens = tx.meta.postTokenBalances ?? [];

      const preMap = new Map<string, number>();
      for (const t of preTokens) {
        if (String(t.owner) === params.destinationAddress) {
          preMap.set(String(t.mint), Number(t.uiTokenAmount.uiAmountString ?? t.uiTokenAmount.uiAmount ?? 0));
        }
      }
      for (const t of postTokens) {
        if (String(t.owner) === params.destinationAddress) {
          const mintStr = String(t.mint);
          const postAmt = Number(t.uiTokenAmount.uiAmountString ?? t.uiTokenAmount.uiAmount ?? 0);
          const preAmt = preMap.get(mintStr) ?? 0;
          const delta = postAmt - preAmt;
          if (delta > 0) {
            splDeltasByMint[mintStr] = {
              amount: delta,
              decimals: Number(t.uiTokenAmount.decimals),
            };
          }
        }
      }

      return {
        found: true,
        finalized: true,
        err: null,
        slot: Number(tx.slot),
        fromAddress,
        solDeltaLamports,
        splDeltasByMint,
        genesisHashValid: true,
        genesisHash: idCheck.actualGenesisHash,
        error: null,
      };
    } catch (err) {
      return {
        found: false,
        finalized: false,
        err: 'RPC_ERROR',
        slot: null,
        fromAddress: null,
        solDeltaLamports: 0,
        splDeltasByMint: {},
        genesisHashValid: true,
        genesisHash: idCheck.actualGenesisHash,
        error: err instanceof Error ? err.message : 'Solana RPC deposit verification failed.',
      };
    }
  }

  async fetchWalletBalances(params: {
    network: 'DEVNET' | 'MAINNET';
    walletAddress: string;
  }): Promise<OnChainBalanceLookupResult> {
    const rpcUrl = getRpcEndpointForCluster(params.network);
    const conn = new Connection(rpcUrl, 'confirmed');
    const idCheck = await this.verifyClusterIdentity(conn, params.network);
    if (!idCheck.valid) {
      return {
        ok: false,
        error: idCheck.error ?? `Cluster genesis hash mismatch for ${params.network}.`,
      };
    }
    try {
      const owner = new PublicKey(params.walletAddress);
      const lamports = await conn.getBalance(owner, 'confirmed');
      const tokenAccounts = await conn.getParsedTokenAccountsByOwner(owner, {
        programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
      });

      const balances: UserWalletBalances = {
        SOL: Number((Number(lamports) / LAMPORTS_PER_SOL).toFixed(9)),
        USDC: 0,
        USDT: 0,
        WBTC: 0,
        WETH: 0,
      };
      const mintRegistry = VERIFIED_TOKEN_MINTS[params.network];
      const mintToSymbol = new Map<string, SupportedCollateralSymbol>();
      for (const info of Object.values(mintRegistry)) {
        if (!info.isNativeSol) mintToSymbol.set(info.mint, info.symbol);
      }

      for (const acct of tokenAccounts.value) {
        const parsed = acct.account.data.parsed as {
          info?: { mint?: string; tokenAmount?: { uiAmountString?: string; uiAmount?: number } };
        };
        const mint = parsed?.info?.mint;
        if (!mint) continue;
        const sym = mintToSymbol.get(mint);
        if (!sym) continue;
        const amt = Number(parsed?.info?.tokenAmount?.uiAmountString ?? parsed?.info?.tokenAmount?.uiAmount ?? 0);
        if (Number.isFinite(amt) && amt >= 0) {
          balances[sym] = Number((balances[sym] + amt).toFixed(8));
        }
      }

      return {
        ok: true,
        balances,
        genesisHash: idCheck.actualGenesisHash,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to fetch on-chain wallet balances.',
      };
    }
  }

  async prepareTransferContext(params: {
    network: 'DEVNET' | 'MAINNET';
    mint: string;
    isNativeSol: boolean;
    recipientAddress: string;
  }): Promise<TransferPrepResult> {
    const rpcUrl = getRpcEndpointForCluster(params.network);
    const conn = new Connection(rpcUrl, 'confirmed');
    const idCheck = await this.verifyClusterIdentity(conn, params.network);
    if (!idCheck.valid) {
      return {
        ok: false,
        error: idCheck.error ?? `Cluster genesis hash mismatch for ${params.network}.`,
      };
    }
    try {
      const latest = await conn.getLatestBlockhash('confirmed');
      let recipientAtaExists = true;
      if (!params.isNativeSol) {
        const destAta = await deriveAssociatedTokenAddress(
          new PublicKey(params.recipientAddress),
          new PublicKey(params.mint)
        );
        const info = await conn.getAccountInfo(destAta, 'confirmed');
        recipientAtaExists = Boolean(info);
      }
      return {
        ok: true,
        blockhash: latest.blockhash,
        lastValidBlockHeight: Number(latest.lastValidBlockHeight),
        recipientAtaExists,
        genesisHash: idCheck.actualGenesisHash,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to prepare on-chain transfer context.',
      };
    }
  }

  async broadcastAndConfirmTransaction(params: {
    network: 'DEVNET' | 'MAINNET';
    signedTxBase64: string;
    blockhash: string;
    lastValidBlockHeight: number;
  }): Promise<BroadcastTxResult> {
    const rpcUrl = getRpcEndpointForCluster(params.network);
    const conn = new Connection(rpcUrl, 'confirmed');
    const idCheck = await this.verifyClusterIdentity(conn, params.network);
    if (!idCheck.valid) {
      return {
        ok: false,
        error: idCheck.error ?? `Cluster genesis hash mismatch for ${params.network}.`,
      };
    }
    try {
      const raw = Buffer.from(params.signedTxBase64, 'base64');
      const sig = await conn.sendRawTransaction(raw, {
        skipPreflight: false,
        preflightCommitment: 'confirmed',
        maxRetries: 3n,
      });
      const confirmation = await conn.confirmTransaction(sig, 'confirmed');
      if (confirmation.value?.err) {
        return {
          ok: false,
          txSignature: sig,
          error: `On-chain transaction failed: ${JSON.stringify(confirmation.value.err)}`,
        };
      }
      return { ok: true, txSignature: sig };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to broadcast Solana transaction.',
      };
    }
  }
}

export function computeWalletAuditHash(entry: Omit<WalletAuditEvent, 'hash'>): string {
  const canonical = JSON.stringify({
    seq: entry.seq,
    id: entry.id,
    walletId: entry.walletId,
    userId: entry.userId,
    network: entry.network,
    category: entry.category,
    severity: entry.severity,
    message: entry.message,
    data: entry.data ?? null,
    prevHash: entry.prevHash,
    timestamp: entry.timestamp,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function verifyWalletAuditChain(events: WalletAuditEvent[]): {
  valid: boolean;
  checkedCount: number;
  brokenAtSeq: number | null;
} {
  let expectedPrev = 'WALLET_GENESIS';
  for (let i = 0; i < events.length; i++) {
    const evt = events[i];
    if (evt.prevHash !== expectedPrev) {
      return { valid: false, checkedCount: i + 1, brokenAtSeq: evt.seq };
    }
    const { hash, ...rest } = evt;
    if (hash !== computeWalletAuditHash(rest)) {
      return { valid: false, checkedCount: i + 1, brokenAtSeq: evt.seq };
    }
    expectedPrev = hash;
  }
  return { valid: true, checkedCount: events.length, brokenAtSeq: null };
}

export interface PriceLookupFn {
  (symbol: SupportedCollateralSymbol | AssetSymbol): number;
}

const FALLBACK_UNIT_PRICES: Record<SupportedCollateralSymbol | AssetSymbol, number> = {
  SOL: 150,
  USDC: 1,
  USDT: 1,
  WBTC: 90_000,
  BTC: 90_000,
  WETH: 3_000,
  ETH: 3_000,
};

export class SmartWalletService {
  private store: DurableStore;
  private liveProvider: EmbeddedWalletProvider;
  private paperProvider: PaperSimulatedWalletProvider;
  private auth: AuthService;
  private rpcClient: SolanaWalletRpcClient;
  private priceLookup: PriceLookupFn;
  private fetchFn: typeof fetch;
  private signerGuard = new AutomationSignerPolicyGuard();

  constructor(params: {
    store: DurableStore;
    provider: EmbeddedWalletProvider;
    auth: AuthService;
    rpcClient?: SolanaWalletRpcClient;
    priceLookup?: PriceLookupFn;
    fetchFn?: typeof fetch;
  }) {
    this.store = params.store;
    this.liveProvider = params.provider;
    this.paperProvider = new PaperSimulatedWalletProvider();
    this.auth = params.auth;
    this.rpcClient = params.rpcClient ?? new LiveSolanaWalletRpcClient();
    this.priceLookup = params.priceLookup ?? ((sym) => FALLBACK_UNIT_PRICES[sym] ?? 1);
    this.fetchFn = params.fetchFn ?? fetch;
  }

  getProviderHealth() {
    return this.liveProvider.getHealth();
  }

  private getWalletState(): MultiUserWalletStoreState {
    const st = this.store.getState();
    if (!st.userWalletsState) {
      return this.store.mutate((s) => {
        s.userWalletsState = createEmptyMultiUserWalletState();
        return s.userWalletsState;
      });
    }
    return st.userWalletsState;
  }

  private appendWalletAudit(
    ws: MultiUserWalletStoreState,
    input: {
      walletId: string | null;
      userId: string;
      network: NetworkMode;
      category: WalletAuditEvent['category'];
      severity: AuditSeverity;
      message: string;
      data?: Record<string, unknown>;
    }
  ): WalletAuditEvent {
    const prev = ws.auditEvents[ws.auditEvents.length - 1];
    const seq = prev ? prev.seq + 1 : 1;
    const prevHash = prev ? prev.hash : 'WALLET_GENESIS';
    const partial: Omit<WalletAuditEvent, 'hash'> = {
      seq,
      id: `wevt-${seq}-${crypto.randomBytes(3).toString('hex')}`,
      walletId: input.walletId,
      userId: input.userId,
      network: input.network,
      category: input.category,
      severity: input.severity,
      message: String(redactSecrets(input.message)),
      data: input.data ? (redactSecrets(input.data) as Record<string, unknown>) : undefined,
      prevHash,
      timestamp: Date.now(),
    };
    const event: WalletAuditEvent = {
      ...partial,
      hash: computeWalletAuditHash(partial),
    };
    ws.auditEvents.push(event);
    return event;
  }

  /**
   * Strict tenant isolation guard.
   * Ensures User A can NEVER read, modify, deposit into, sign with, revoke, or withdraw from User B's wallet.
   */
  getWalletForUserById(
    actor: AuthUserPublic,
    walletId: string
  ): { ok: true; wallet: UserWalletRecord } | { ok: false; status: number; error: string } {
    const ws = this.getWalletState();
    const wallet = ws.wallets.find((w) => w.id === walletId);
    if (!wallet) {
      return { ok: false, status: 404, error: 'Wallet not found.' };
    }
    if (wallet.userId !== actor.id) {
      this.store.mutate((s) => {
        const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = state;
        this.appendWalletAudit(state, {
          walletId: wallet.id,
          userId: actor.id,
          network: wallet.network,
          category: 'TENANT_ISOLATION_VIOLATION',
          severity: 'CRITICAL',
          message: `Blocked cross-tenant wallet access attempt by user ${actor.username} (${actor.id}) on wallet ${wallet.id}.`,
        });
      });
      this.store.appendAudit({
        category: 'SECURITY',
        severity: 'CRITICAL',
        message: `Tenant isolation violation blocked: user ${actor.id} attempted to access wallet ${wallet.id}.`,
      });
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: wallet belongs to another user. Cross-tenant wallet access is strictly prohibited.',
      };
    }
    return { ok: true, wallet };
  }

  getUserWalletForNetwork(userId: string, network: NetworkMode): UserWalletRecord | null {
    const ws = this.getWalletState();
    return ws.wallets.find((w) => w.userId === userId && w.network === network) ?? null;
  }

  /**
   * Creates an isolated native Smart Wallet for the authenticated user on a single network.
   * - PAPER -> PaperSimulatedWalletProvider (clearly labeled simulated; zero private keys; zero WALLET_MASTER_KEY required).
   * - DEVNET / MAINNET -> NativeSolanaWalletProvider (AES-256-GCM encrypted dual keypairs: PRIMARY_OWNER + TRADING_AUTHORITY).
   * - Enforces unique wallet addresses across all users, roles, and DEVNET vs MAINNET.
   */
  async createWalletForUser(
    actor: AuthUserPublic,
    network: NetworkMode
  ): Promise<{ ok: boolean; status: number; wallet?: UserWalletRecord; policy?: WalletPermissionPolicy; error?: string; code?: string }> {
    const existing = this.getUserWalletForNetwork(actor.id, network);
    if (existing) {
      const ws = this.getWalletState();
      const policy = ws.permissions.find((p) => p.walletId === existing.id);
      return { ok: true, status: 200, wallet: existing, policy };
    }

    const walletId = `wlt-${network.toLowerCase()}-${crypto.randomBytes(5).toString('hex')}`;
    const provider = network === 'PAPER' ? this.paperProvider : this.liveProvider;
    const created = await provider.createUserWallet({
      userId: actor.id,
      username: actor.username,
      walletId,
      network,
    });

    if (
      !created.ok ||
      !created.publicKey ||
      !created.tradingAuthorityPublicKey ||
      !created.providerSubOrgId ||
      !created.providerWalletId
    ) {
      this.store.mutate((s) => {
        const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = ws;
        this.appendWalletAudit(ws, {
          walletId: null,
          userId: actor.id,
          network,
          category: 'SIGNING_BLOCKED',
          severity: 'WARN',
          message: `Smart Wallet creation blocked on ${network}: ${created.error ?? 'Vault unavailable.'}`,
          data: { code: created.code, provider: provider.providerId },
        });
      });
      return {
        ok: false,
        status: created.status === 'BLOCKED' ? 503 : 502,
        code: created.code ?? 'WALLET_CREATION_FAILED',
        error: created.error ?? 'Unable to provision native Smart Wallet.',
      };
    }

    // Enforce global address uniqueness across users, networks, and key roles
    const wsSnapshot = this.getWalletState();
    const existingPubs = new Set<string>();
    for (const w of wsSnapshot.wallets) {
      existingPubs.add(w.publicKey);
      if (w.tradingAuthorityPublicKey) existingPubs.add(w.tradingAuthorityPublicKey);
    }
    if (
      existingPubs.has(created.publicKey) ||
      existingPubs.has(created.tradingAuthorityPublicKey) ||
      created.publicKey === created.tradingAuthorityPublicKey
    ) {
      return {
        ok: false,
        status: 409,
        code: 'DUPLICATE_WALLET_ADDRESS',
        error: 'Generated wallet public key collided with an existing user/network address.',
      };
    }

    const now = Date.now();
    const wallet: UserWalletRecord = {
      id: walletId,
      userId: actor.id,
      username: actor.username,
      network,
      provider: created.provider,
      providerSubOrgId: created.providerSubOrgId,
      providerWalletId: created.providerWalletId,
      publicKey: created.publicKey,
      tradingAuthorityPublicKey: created.tradingAuthorityPublicKey,
      allocatedTradingCapitalUsd: network === 'PAPER' ? TARGET_NOTIONAL_USD : 0,
      encryptionVersion: created.encryptionVersion ?? getWalletEncryptionVersion(),
      simulated: Boolean(created.simulated),
      status: 'ACTIVE',
      balances:
        network === 'PAPER'
          ? { SOL: 2.0, USDC: 10_000, USDT: 0, WBTC: 0, WETH: 0 }
          : { SOL: 0, USDC: 0, USDT: 0, WBTC: 0, WETH: 0 },
      lockedCollateralUsd: 0,
      minSolGasReserve: DEFAULT_MIN_SOL_GAS_RESERVE,
      autoReinvestProfits: false,
      autopilotEnabled: false,
      directionMode: 'BOTH',
      lastSyncedAt: network === 'PAPER' ? now : null,
      lastSyncError: null,
      createdAt: now,
      updatedAt: now,
    };

    const policy: WalletPermissionPolicy = {
      id: `pol-${crypto.randomBytes(4).toString('hex')}`,
      walletId,
      userId: actor.id,
      network,
      providerPolicyId: null,
      allowedActions: [...ALLOWED_DELEGATED_ACTIONS],
      prohibitedActions: [...PROHIBITED_DELEGATED_ACTIONS],
      allowedProgramIds: Array.from(ALLOWED_SOLANA_PROGRAM_IDS),
      maxLeverage: DEFAULT_POLICY_CEILINGS.maxLeverage,
      targetNotionalUsd: DEFAULT_POLICY_CEILINGS.targetNotionalUsd,
      maxNotionalUsd: DEFAULT_POLICY_CEILINGS.maxNotionalUsd,
      riskPerTradePct: DEFAULT_POLICY_CEILINGS.riskPerTradePct,
      maxAggregateOpenRiskPct: DEFAULT_POLICY_CEILINGS.maxAggregateOpenRiskPct,
      maxDailyLossPct: DEFAULT_POLICY_CEILINGS.maxDailyLossPct,
      maxDrawdownPct: DEFAULT_POLICY_CEILINGS.maxDrawdownPct,
      dailyTxLimit: DEFAULT_WALLET_DAILY_TX_LIMIT,
      dailyNotionalLimitUsd: DEFAULT_WALLET_DAILY_NOTIONAL_LIMIT_USD,
      minSolGasReserve: DEFAULT_MIN_SOL_GAS_RESERVE,
      autoReinvestProfits: false,
      directionMode: 'BOTH',
      autopilotEnabled: false,
      updatedAt: now,
    };

    // Apply native vault policy binding
    const polRes = await provider.configureDelegatedPolicy({
      subOrgId: wallet.providerSubOrgId,
      walletId: wallet.providerWalletId,
      network,
      policy,
    });
    if (polRes.ok && polRes.providerPolicyId) {
      policy.providerPolicyId = polRes.providerPolicyId;
    }

    const walletNetwork: WalletNetworkRecord = {
      id: `wnet-${crypto.randomBytes(4).toString('hex')}`,
      walletId,
      userId: actor.id,
      network,
      rpcEndpointMasked:
        network === 'PAPER'
          ? 'PAPER_SIMULATED'
          : network === 'DEVNET'
          ? 'https://api.devnet.solana.com'
          : 'https://api.mainnet-beta.solana.com',
      genesisHashVerified: null,
      jupiterPerpsExecutable: network === 'MAINNET' ? true : network === 'DEVNET' ? false : null,
      mainnetLocked: true,
      lastVerifiedAt: null,
    };

    const encryptedKeysToStore: EncryptedWalletKeyRecord[] = created.encryptedKeys ?? [];

    this.store.mutate((s) => {
      const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = ws;
      ws.wallets.push(wallet);
      ws.permissions.push(policy);
      ws.walletNetworks.push(walletNetwork);
      if (encryptedKeysToStore.length > 0) {
        ws.encryptedKeys = ws.encryptedKeys ?? [];
        ws.encryptedKeys.push(...encryptedKeysToStore);
      }
      this.appendWalletAudit(ws, {
        walletId: wallet.id,
        userId: actor.id,
        network,
        category: 'WALLET_CREATED',
        severity: 'INFO',
        message: `Provisioned isolated ${network} Smart Wallet (${wallet.provider}, AES-256-GCM v${wallet.encryptionVersion}) for user ${actor.username}.`,
        data: {
          publicKey: wallet.publicKey,
          tradingAuthorityPublicKey: wallet.tradingAuthorityPublicKey,
          simulated: wallet.simulated,
          providerPolicyId: policy.providerPolicyId,
          encryptedKeyCount: encryptedKeysToStore.length,
        },
      });
    });

    return { ok: true, status: 201, wallet, policy };
  }

  /**
   * Computes transparent SOL Gas Reserve & Balance Feasibility.
   * Never consumes all user SOL; enforces configurable minSolGasReserve and zero undisclosed platform fees.
   */
  estimateGasReserve(
    wallet: UserWalletRecord,
    opts?: {
      priorityFeeSol?: number;
      needsAtaOrPositionRent?: boolean;
      solCollateralToSpend?: number;
    }
  ): GasReserveEstimate {
    const baseTxFeeSol = BASE_SOL_TX_FEE;
    const priorityFeeSol = Math.max(0, opts?.priorityFeeSol ?? DEFAULT_PRIORITY_FEE_SOL);
    const rentEstimateSol = opts?.needsAtaOrPositionRent ? ATA_RENT_ESTIMATE_SOL : 0;
    const totalRequiredGasSol = Number((baseTxFeeSol + priorityFeeSol + rentEstimateSol).toFixed(9));
    const solCollateralSpend = Math.max(0, opts?.solCollateralToSpend ?? 0);
    const remainingSolAfterTx = Number(
      (wallet.balances.SOL - totalRequiredGasSol - solCollateralSpend).toFixed(9)
    );
    const sufficient = remainingSolAfterTx >= wallet.minSolGasReserve;

    return {
      availableSol: wallet.balances.SOL,
      minSolGasReserve: wallet.minSolGasReserve,
      baseTxFeeSol,
      priorityFeeSol,
      rentEstimateSol,
      totalRequiredGasSol,
      remainingSolAfterTx,
      sufficient,
      platformFeeUsd: 0,
      reason: sufficient
        ? null
        : `Insufficient SOL gas reserve: remaining ${remainingSolAfterTx.toFixed(6)} SOL would breach configured reserve floor (${wallet.minSolGasReserve.toFixed(4)} SOL). Deposit additional SOL before executing.`,
    };
  }

  /**
   * Verifies and credits an on-chain deposit (SOL or verified SPL token mint) into the user's wallet.
   * - Rejects duplicate tx signatures idempotently.
   * - Rejects unverified token mints or mismatched decimals.
   * - Rejects amounts below minimum deposit threshold.
   * - On DEVNET / MAINNET: verifies cluster genesis hash, finalized confirmation status, meta.err === null,
   *   and actual positive balance delta to the user's destination wallet via Solana RPC.
   * - NEVER credits balances from a tx signature string alone.
   */
  async verifyAndCreditDeposit(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      txSignature: string;
      asset: SupportedCollateralSymbol;
      mint?: string;
      decimals?: number;
      paperSimulatedAmount?: number;
    }
  ): Promise<{ ok: boolean; status: number; deposit?: WalletDepositRecord; error?: string; code?: string }> {
    const wallet = this.getUserWalletForNetwork(actor.id, params.network);
    if (!wallet) {
      return {
        ok: false,
        status: 404,
        code: 'WALLET_NOT_FOUND',
        error: `No ${params.network} Smart Wallet exists for this user. Create one first.`,
      };
    }

    const txSig = (params.txSignature ?? '').trim();
    if (!txSig || txSig.length < 16 || txSig.length > 128) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TX_SIGNATURE',
        error: 'Valid Solana transaction signature is required.',
      };
    }

    const tokenSpec = VERIFIED_TOKEN_MINTS[params.network]?.[params.asset];
    if (!tokenSpec) {
      return {
        ok: false,
        status: 400,
        code: 'UNVERIFIED_ASSET',
        error: `Unsupported deposit asset: ${String(params.asset)}.`,
      };
    }

    if (params.mint && params.mint.trim() !== tokenSpec.mint) {
      this.recordDepositRejection(actor.id, wallet.id, params.network, 'INVALID_TOKEN_MINT', `Rejected unverified mint ${params.mint} for ${params.asset}.`);
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TOKEN_MINT',
        error: `Token mint mismatch for ${params.asset} on ${params.network}. Expected verified mint ${tokenSpec.mint}.`,
      };
    }

    if (params.decimals !== undefined && Number(params.decimals) !== tokenSpec.decimals) {
      this.recordDepositRejection(actor.id, wallet.id, params.network, 'INVALID_TOKEN_DECIMALS', `Rejected invalid decimals ${params.decimals} for ${params.asset}.`);
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TOKEN_DECIMALS',
        error: `Decimals mismatch for ${params.asset}: expected ${tokenSpec.decimals}, received ${params.decimals}.`,
      };
    }

    const ws = this.getWalletState();
    const duplicate = ws.deposits.find(
      (d) => d.network === params.network && d.txSignature === txSig
    );
    if (duplicate) {
      return {
        ok: false,
        status: 409,
        code: 'DUPLICATE_DEPOSIT',
        error: `Deposit signature ${txSig.slice(0, 14)}... has already been processed on ${params.network}.`,
      };
    }

    let verifiedAmount = 0;
    let slot: number | null = null;
    let fromAddress: string | null = null;
    let confirmationStatus: WalletDepositRecord['confirmationStatus'] = 'FINALIZED';

    if (params.network === 'PAPER') {
      const simAmount = Number(params.paperSimulatedAmount ?? 0);
      if (!Number.isFinite(simAmount) || simAmount <= 0) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_DEPOSIT_AMOUNT',
          error: 'PAPER simulated deposit requires a positive paperSimulatedAmount.',
        };
      }
      verifiedAmount = simAmount;
      confirmationStatus = 'PAPER_SIMULATED';
      fromAddress = 'PAPER_SIMULATED_FAUCET';
    } else {
      const lookup = await this.rpcClient.verifyAndFetchTransaction({
        network: params.network,
        txSignature: txSig,
        destinationAddress: wallet.publicKey,
      });

      if (!lookup.genesisHashValid) {
        this.recordDepositRejection(actor.id, wallet.id, params.network, 'WRONG_NETWORK', lookup.error ?? 'Cluster genesis hash mismatch.');
        return {
          ok: false,
          status: 400,
          code: 'WRONG_NETWORK',
          error: lookup.error ?? `RPC cluster does not match ${params.network}.`,
        };
      }

      if (!lookup.found || !lookup.finalized || lookup.err) {
        this.recordDepositRejection(actor.id, wallet.id, params.network, 'DEPOSIT_NOT_FINALIZED', lookup.error ?? 'Transaction not finalized.');
        return {
          ok: false,
          status: 400,
          code: 'DEPOSIT_NOT_FINALIZED',
          error: lookup.error ?? 'Transaction is not finalized or failed on-chain.',
        };
      }

      if (tokenSpec.isNativeSol) {
        verifiedAmount = Number((lookup.solDeltaLamports / LAMPORTS_PER_SOL).toFixed(9));
      } else {
        const spl = lookup.splDeltasByMint[tokenSpec.mint];
        if (!spl) {
          this.recordDepositRejection(actor.id, wallet.id, params.network, 'NO_MATCHING_SPL_TRANSFER', `No finalized ${params.asset} transfer to ${wallet.publicKey}.`);
          return {
            ok: false,
            status: 400,
            code: 'NO_MATCHING_SPL_TRANSFER',
            error: `Transaction contains no verified ${params.asset} (${tokenSpec.mint}) transfer to wallet ${wallet.publicKey}.`,
          };
        }
        if (spl.decimals !== tokenSpec.decimals) {
          return {
            ok: false,
            status: 400,
            code: 'INVALID_TOKEN_DECIMALS',
            error: `On-chain SPL decimals (${spl.decimals}) do not match verified ${params.asset} decimals (${tokenSpec.decimals}).`,
          };
        }
        verifiedAmount = spl.amount;
      }

      slot = lookup.slot;
      fromAddress = lookup.fromAddress;
    }

    if (verifiedAmount < tokenSpec.minDepositAmount) {
      this.recordDepositRejection(
        actor.id,
        wallet.id,
        params.network,
        'BELOW_MIN_DEPOSIT',
        `Deposit ${verifiedAmount} ${params.asset} below minimum threshold (${tokenSpec.minDepositAmount}).`
      );
      return {
        ok: false,
        status: 400,
        code: 'BELOW_MIN_DEPOSIT',
        error: `Deposit amount (${verifiedAmount} ${params.asset}) is below minimum deposit (${tokenSpec.minDepositAmount} ${params.asset}).`,
      };
    }

    const unitPrice = this.priceLookup(params.asset);
    const usdValueAtCredit = Number((verifiedAmount * unitPrice).toFixed(4));
    const now = Date.now();
    const depositRecord: WalletDepositRecord = {
      id: `dep-${crypto.randomBytes(5).toString('hex')}`,
      walletId: wallet.id,
      userId: actor.id,
      network: params.network,
      txSignature: txSig,
      asset: params.asset,
      mint: tokenSpec.mint,
      decimals: tokenSpec.decimals,
      amount: verifiedAmount,
      usdValueAtCredit,
      confirmationStatus,
      slot,
      fromAddress,
      toAddress: wallet.publicKey,
      createdAt: now,
    };

    const txRecord: WalletTransactionRecord = {
      id: `wtx-${crypto.randomBytes(5).toString('hex')}`,
      walletId: wallet.id,
      userId: actor.id,
      network: params.network,
      txType: 'DEPOSIT',
      status: params.network === 'PAPER' ? 'SIMULATED' : 'CONFIRMED',
      txSignature: txSig,
      asset: params.asset,
      amount: verifiedAmount,
      usdValue: usdValueAtCredit,
      networkFeeSol: 0,
      programIds: [tokenSpec.isNativeSol ? SYSTEM_PROGRAM_ID : 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'],
      idempotencyKey: `dep:${params.network}:${txSig}`,
      error: null,
      createdAt: now,
      updatedAt: now,
    };

    this.store.mutate((s) => {
      const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = state;
      const target = state.wallets.find((w) => w.id === wallet.id && w.userId === actor.id);
      if (!target) return;
      target.balances[params.asset] = Number((target.balances[params.asset] + verifiedAmount).toFixed(9));
      target.updatedAt = now;
      state.deposits.push(depositRecord);
      state.transactions.push(txRecord);
      this.appendWalletAudit(state, {
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        category: 'DEPOSIT_VERIFIED',
        severity: 'INFO',
        message: `Credited ${verifiedAmount} ${params.asset} ($${usdValueAtCredit.toFixed(2)}) [${confirmationStatus}] to wallet ${wallet.publicKey.slice(0, 8)}...`,
        data: { txSignature: txSig, slot, mint: tokenSpec.mint },
      });
    });

    return { ok: true, status: 201, deposit: depositRecord };
  }

  private recordDepositRejection(
    userId: string,
    walletId: string,
    network: NetworkMode,
    code: string,
    message: string
  ) {
    this.store.mutate((s) => {
      const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = state;
      this.appendWalletAudit(state, {
        walletId,
        userId,
        network,
        category: 'DEPOSIT_REJECTED',
        severity: 'WARN',
        message,
        data: { code },
      });
    });
  }

  /**
   * Synchronizes real on-chain SOL + verified SPL balances for DEVNET/MAINNET wallets.
   * Never fabricates balances when RPC is unreachable.
   */
  async syncWalletBalances(
    actor: AuthUserPublic,
    network: NetworkMode
  ): Promise<{ ok: boolean; status: number; balances?: UserWalletBalances; error?: string }> {
    const wallet = this.getUserWalletForNetwork(actor.id, network);
    if (!wallet) {
      return { ok: false, status: 404, error: `No ${network} Smart Wallet found for this user.` };
    }
    if (network === 'PAPER') {
      return { ok: true, status: 200, balances: { ...wallet.balances } };
    }

    const res = await this.rpcClient.fetchWalletBalances({
      network,
      walletAddress: wallet.publicKey,
    });
    const now = Date.now();
    if (!res.ok || !res.balances) {
      this.store.mutate((s) => {
        const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = state;
        const target = state.wallets.find((w) => w.id === wallet.id && w.userId === actor.id);
        if (target) {
          target.lastSyncError = res.error ?? 'RPC balance sync failed.';
          target.updatedAt = now;
        }
      });
      return { ok: false, status: 502, error: res.error ?? 'On-chain balance sync failed.' };
    }

    this.store.mutate((s) => {
      const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = state;
      const target = state.wallets.find((w) => w.id === wallet.id && w.userId === actor.id);
      if (target) {
        target.balances = { ...res.balances! };
        target.lastSyncedAt = now;
        target.lastSyncError = null;
        target.updatedAt = now;
      }
      const wnet = state.walletNetworks.find((n) => n.walletId === wallet.id);
      if (wnet && res.genesisHash) {
        wnet.genesisHashVerified = res.genesisHash;
        wnet.lastVerifiedAt = now;
      }
      this.appendWalletAudit(state, {
        walletId: wallet.id,
        userId: actor.id,
        network,
        category: 'BALANCE_SYNC',
        severity: 'INFO',
        message: `Synchronized live ${network} balances: ${res.balances!.SOL} SOL, ${res.balances!.USDC} USDC.`,
      });
    });

    return { ok: true, status: 200, balances: res.balances };
  }

  /**
   * Automatically synchronizes live on-chain balances for all active non-simulated
   * Smart Wallets on the specified live network (DEVNET or MAINNET).
   * Writes an audit log only when a wallet balance changes or an RPC error occurs.
   */
  async syncAllActiveWalletsForNetwork(
    network: NetworkMode
  ): Promise<{ synced: number; updated: number; errors: number }> {
    if (network === 'PAPER') {
      return { synced: 0, updated: 0, errors: 0 };
    }
    const ws = this.getWalletState();
    const targets = ws.wallets.filter(
      (w) => w.network === network && w.status === 'ACTIVE' && !w.simulated
    );
    let synced = 0;
    let updated = 0;
    let errors = 0;

    for (const wallet of targets) {
      try {
        const prev = wallet.balances;
        const res = await this.rpcClient.fetchWalletBalances({
          network,
          walletAddress: wallet.publicKey,
        });
        const now = Date.now();
        if (!res.ok || !res.balances) {
          errors += 1;
          this.store.mutate((s) => {
            const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
            s.userWalletsState = state;
            const target = state.wallets.find((w) => w.id === wallet.id);
            if (target) {
              target.lastSyncError = res.error ?? 'Auto-sync RPC failure.';
              target.updatedAt = now;
            }
          });
          continue;
        }
        const next = res.balances;
        const changed =
          Math.abs(prev.SOL - next.SOL) > 1e-8 ||
          Math.abs(prev.USDC - next.USDC) > 1e-6 ||
          Math.abs(prev.USDT - next.USDT) > 1e-6 ||
          Math.abs(prev.WBTC - next.WBTC) > 1e-8 ||
          Math.abs(prev.WETH - next.WETH) > 1e-8;
        synced += 1;
        if (changed) updated += 1;

        this.store.mutate((s) => {
          const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
          s.userWalletsState = state;
          const target = state.wallets.find((w) => w.id === wallet.id);
          if (target) {
            target.balances = { ...next };
            target.lastSyncedAt = now;
            target.lastSyncError = null;
            target.updatedAt = now;
          }
          const wnet = state.walletNetworks.find((n) => n.walletId === wallet.id);
          if (wnet && res.genesisHash) {
            wnet.genesisHashVerified = res.genesisHash;
            wnet.lastVerifiedAt = now;
          }
          if (changed) {
            this.appendWalletAudit(state, {
              walletId: wallet.id,
              userId: wallet.userId,
              network,
              category: 'BALANCE_SYNC',
              severity: 'INFO',
              message: `Auto-synced ${network} balances: ${next.SOL} SOL, ${next.USDC} USDC.`,
            });
          }
        });
      } catch {
        errors += 1;
      }
    }
    return { synced, updated, errors };
  }

  /**
   * Validates Jupiter Perpetuals collateral compatibility before trade execution.
   * - SOL LONG -> SOL collateral (after reserving minSolGasReserve).
   * - BTC LONG -> WBTC collateral.
   * - ETH LONG -> WETH collateral.
   * - ANY SHORT -> USDC or USDT collateral ONLY (never assumes SOL alone can margin a short).
   * When direct collateral is insufficient but another verified balance exists, fetches a
   * verified Jupiter Swap Quote preview with expected output, price impact, fees, and slippage <= 20 bps.
   */
  async validateTradingCollateral(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      asset: AssetSymbol;
      side: TradeSide;
      requiredCollateralUsd: number;
      maxSlippageBps?: number;
    }
  ): Promise<{ ok: boolean; status: number; result?: CollateralValidationResult; error?: string }> {
    const wallet = this.getUserWalletForNetwork(actor.id, params.network);
    if (!wallet) {
      return { ok: false, status: 404, error: `No ${params.network} Smart Wallet found.` };
    }

    const requiredCollateralSymbols: SupportedCollateralSymbol[] =
      params.side === 'SHORT'
        ? ['USDC', 'USDT']
        : params.asset === 'SOL'
        ? ['SOL']
        : params.asset === 'BTC'
        ? ['WBTC']
        : ['WETH'];

    const spendableAmount = (sym: SupportedCollateralSymbol): number => {
      if (sym === 'SOL') {
        return Math.max(0, wallet.balances.SOL - wallet.minSolGasReserve - BASE_SOL_TX_FEE - DEFAULT_PRIORITY_FEE_SOL);
      }
      return Math.max(0, wallet.balances[sym]);
    };

    let bestDirect: { sym: SupportedCollateralSymbol; amt: number; usd: number } | null = null;
    for (const sym of requiredCollateralSymbols) {
      const amt = spendableAmount(sym);
      const usd = amt * this.priceLookup(sym);
      if (!bestDirect || usd > bestDirect.usd) {
        bestDirect = { sym, amt, usd };
      }
    }

    if (bestDirect && bestDirect.usd >= params.requiredCollateralUsd) {
      return {
        ok: true,
        status: 200,
        result: {
          compatible: true,
          asset: params.asset,
          side: params.side,
          requiredCollateralSymbols,
          heldCollateralSymbol: bestDirect.sym,
          heldCollateralAmount: Number(bestDirect.amt.toFixed(6)),
          heldCollateralUsd: Number(bestDirect.usd.toFixed(2)),
          swapRequired: false,
          swapQuote: null,
          reason: `Direct ${bestDirect.sym} collateral available ($${bestDirect.usd.toFixed(2)} >= $${params.requiredCollateralUsd.toFixed(2)} required).`,
        },
      };
    }

    // Check if user holds another verified asset that could be swapped via Jupiter
    const allSymbols: SupportedCollateralSymbol[] = ['USDC', 'USDT', 'SOL', 'WBTC', 'WETH'];
    const fallbackAsset = allSymbols
      .filter((s) => !requiredCollateralSymbols.includes(s))
      .map((s) => ({ sym: s, amt: spendableAmount(s), usd: spendableAmount(s) * this.priceLookup(s) }))
      .sort((a, b) => b.usd - a.usd)[0];

    if (!fallbackAsset || fallbackAsset.usd < params.requiredCollateralUsd) {
      return {
        ok: true,
        status: 200,
        result: {
          compatible: false,
          asset: params.asset,
          side: params.side,
          requiredCollateralSymbols,
          heldCollateralSymbol: bestDirect?.sym ?? null,
          heldCollateralAmount: Number((bestDirect?.amt ?? 0).toFixed(6)),
          heldCollateralUsd: Number((bestDirect?.usd ?? 0).toFixed(2)),
          swapRequired: false,
          swapQuote: null,
          reason:
            params.side === 'SHORT'
              ? `Insufficient USDC/USDT collateral for ${params.asset} SHORT ($${(bestDirect?.usd ?? 0).toFixed(2)} available vs $${params.requiredCollateralUsd.toFixed(2)} required). SOL alone is not valid collateral for Jupiter Perps shorts.`
              : `Insufficient ${requiredCollateralSymbols.join('/')} collateral ($${(bestDirect?.usd ?? 0).toFixed(2)} available vs $${params.requiredCollateralUsd.toFixed(2)} required).`,
        },
      };
    }

    const targetSym = requiredCollateralSymbols[0];
    const slippageBps = Math.max(1, Math.min(20, Math.round(params.maxSlippageBps ?? 20)));
    const inputUnitPrice = this.priceLookup(fallbackAsset.sym);
    const inputAmountNeeded = Number(Math.min(fallbackAsset.amt, (params.requiredCollateralUsd * 1.005) / inputUnitPrice).toFixed(6));
    const swapQuote = await this.fetchJupiterSwapQuote({
      network: params.network,
      inputSymbol: fallbackAsset.sym,
      outputSymbol: targetSym,
      inputAmount: inputAmountNeeded,
      slippageBps,
    });

    return {
      ok: true,
      status: 200,
      result: {
        compatible: false,
        asset: params.asset,
        side: params.side,
        requiredCollateralSymbols,
        heldCollateralSymbol: fallbackAsset.sym,
        heldCollateralAmount: Number(fallbackAsset.amt.toFixed(6)),
        heldCollateralUsd: Number(fallbackAsset.usd.toFixed(2)),
        swapRequired: true,
        swapQuote,
        reason: `Direct ${requiredCollateralSymbols.join('/')} collateral insufficient. Verified Jupiter swap ${fallbackAsset.sym} -> ${targetSym} required with wallet policy authorization before opening ${params.asset} ${params.side}.`,
      },
    };
  }

  private async fetchJupiterSwapQuote(params: {
    network: NetworkMode;
    inputSymbol: SupportedCollateralSymbol;
    outputSymbol: SupportedCollateralSymbol;
    inputAmount: number;
    slippageBps: number;
  }): Promise<SwapQuotePreview> {
    const inSpec = VERIFIED_TOKEN_MINTS[params.network][params.inputSymbol];
    const outSpec = VERIFIED_TOKEN_MINTS[params.network][params.outputSymbol];
    const atomicIn = Math.max(1, Math.round(params.inputAmount * 10 ** inSpec.decimals));

    if (params.network === 'PAPER') {
      const inUsd = params.inputAmount * this.priceLookup(params.inputSymbol);
      const feeUsd = Number((inUsd * 0.001).toFixed(4));
      const outPrice = this.priceLookup(params.outputSymbol);
      return {
        inputMint: inSpec.mint,
        outputMint: outSpec.mint,
        inputSymbol: params.inputSymbol,
        outputSymbol: params.outputSymbol,
        inputAmount: params.inputAmount,
        expectedOutputAmount: Number(((inUsd - feeUsd) / outPrice).toFixed(6)),
        priceImpactPct: 0.05,
        slippageBps: params.slippageBps,
        estimatedRouteFeeUsd: feeUsd,
        source: 'PAPER_ESTIMATE',
        requiresPolicyAuthorization: true,
        error: null,
      };
    }

    try {
      const url = new URL('/swap/v1/quote', JUPITER_SWAP_QUOTE_ORIGIN);
      url.searchParams.set('inputMint', inSpec.mint);
      url.searchParams.set('outputMint', outSpec.mint);
      url.searchParams.set('amount', String(atomicIn));
      url.searchParams.set('slippageBps', String(params.slippageBps));

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        const res = await this.fetchFn(url.toString(), { signal: controller.signal });
        if (!res.ok) {
          return {
            inputMint: inSpec.mint,
            outputMint: outSpec.mint,
            inputSymbol: params.inputSymbol,
            outputSymbol: params.outputSymbol,
            inputAmount: params.inputAmount,
            expectedOutputAmount: 0,
            priceImpactPct: 0,
            slippageBps: params.slippageBps,
            estimatedRouteFeeUsd: 0,
            source: 'UNAVAILABLE',
            requiresPolicyAuthorization: true,
            error: `Jupiter Swap Quote API returned HTTP ${res.status}.`,
          };
        }
        const data = (await res.json()) as {
          outAmount?: string;
          priceImpactPct?: string;
        };
        const outAmt = Number(data.outAmount ?? 0) / 10 ** outSpec.decimals;
        const impact = Math.abs(Number(data.priceImpactPct ?? 0)) * 100;
        const inUsd = params.inputAmount * this.priceLookup(params.inputSymbol);
        return {
          inputMint: inSpec.mint,
          outputMint: outSpec.mint,
          inputSymbol: params.inputSymbol,
          outputSymbol: params.outputSymbol,
          inputAmount: params.inputAmount,
          expectedOutputAmount: Number(outAmt.toFixed(6)),
          priceImpactPct: Number(impact.toFixed(4)),
          slippageBps: params.slippageBps,
          estimatedRouteFeeUsd: Number((inUsd * 0.0008).toFixed(4)),
          source: 'JUPITER_SWAP_API',
          requiresPolicyAuthorization: true,
          error: null,
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        inputMint: inSpec.mint,
        outputMint: outSpec.mint,
        inputSymbol: params.inputSymbol,
        outputSymbol: params.outputSymbol,
        inputAmount: params.inputAmount,
        expectedOutputAmount: 0,
        priceImpactPct: 0,
        slippageBps: params.slippageBps,
        estimatedRouteFeeUsd: 0,
        source: 'UNAVAILABLE',
        requiresPolicyAuthorization: true,
        error: err instanceof Error ? err.message : 'Jupiter Swap Quote API unreachable.',
      };
    }
  }

  /**
   * Grants a time-bounded, restricted delegated AI Autopilot trading session for the user's wallet.
   */
  createDelegatedSession(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      ttlMinutes?: number;
      now?: number;
    }
  ): { ok: boolean; status: number; session?: DelegatedWalletSession; error?: string } {
    const wallet = this.getUserWalletForNetwork(actor.id, params.network);
    if (!wallet) {
      return { ok: false, status: 404, error: `No ${params.network} Smart Wallet found for this user.` };
    }
    if (wallet.status === 'RECOVERING') {
      return { ok: false, status: 409, error: 'Wallet recovery is in progress. Delegated sessions cannot be granted until recovery completes.' };
    }

    const now = params.now ?? Date.now();
    const requestedMs = params.ttlMinutes
      ? Math.max(5 * 60_000, Math.min(MAX_DELEGATED_SESSION_TTL_MS, Math.round(params.ttlMinutes * 60_000)))
      : DEFAULT_DELEGATED_SESSION_TTL_MS;

    const session = this.store.mutate((s) => {
      const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = ws;
      const policy = ws.permissions.find((p) => p.walletId === wallet.id && p.userId === actor.id);
      if (!policy) return null;

      // Revoke any prior active session for this wallet cleanly
      for (const prev of ws.sessions) {
        if (prev.walletId === wallet.id && prev.status === 'ACTIVE') {
          prev.status = 'REVOKED';
          prev.revokedAt = now;
          prev.revokeReason = 'Superseded by newly authorized delegated session.';
        }
      }

      const next: DelegatedWalletSession = {
        id: `sess-${crypto.randomBytes(5).toString('hex')}`,
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        providerSessionRef: `${wallet.provider.toLowerCase()}-sess-${crypto.randomBytes(6).toString('hex')}`,
        status: 'ACTIVE',
        grantedAt: now,
        expiresAt: now + requestedMs,
        revokedAt: null,
        revokeReason: null,
        txCountUsed: 0,
        notionalUsedUsd: 0,
        dayKey: getTodayUtcKey(now),
        policySnapshot: {
          maxLeverage: Math.min(MAX_LEVERAGE, policy.maxLeverage),
          maxNotionalUsd: Math.min(MAX_NOTIONAL_USD, policy.maxNotionalUsd),
          dailyTxLimit: policy.dailyTxLimit,
          dailyNotionalLimitUsd: policy.dailyNotionalLimitUsd,
          allowedProgramIds: [...policy.allowedProgramIds],
        },
      };

      const targetWallet = ws.wallets.find((w) => w.id === wallet.id);
      if (targetWallet) {
        targetWallet.status = 'ACTIVE';
        targetWallet.autopilotEnabled = true;
        targetWallet.updatedAt = now;
      }
      policy.autopilotEnabled = true;
      policy.updatedAt = now;

      ws.sessions.push(next);
      this.appendWalletAudit(ws, {
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        category: 'SESSION_GRANTED',
        severity: 'INFO',
        message: `Granted delegated Autopilot session (${Math.round(requestedMs / 60_000)}m TTL, max ${next.policySnapshot.maxLeverage}x, max $${next.policySnapshot.maxNotionalUsd}).`,
        data: { sessionId: next.id, expiresAt: next.expiresAt },
      });
      return next;
    });

    if (!session) {
      return { ok: false, status: 500, error: 'Wallet policy missing for user wallet.' };
    }
    return { ok: true, status: 201, session };
  }

  /**
   * Immediately revokes active delegated signing session(s) for the authenticated user's wallet and pauses Autopilot.
   */
  revokeDelegatedSessions(
    actor: AuthUserPublic,
    params: { network: NetworkMode; reason?: string; walletId?: string }
  ): { ok: boolean; status: number; revokedCount?: number; error?: string } {
    let wallet: UserWalletRecord | null = null;
    if (params.walletId) {
      const check = this.getWalletForUserById(actor, params.walletId);
      if (!check.ok) return { ok: false, status: check.status, error: check.error };
      wallet = check.wallet;
    } else {
      wallet = this.getUserWalletForNetwork(actor.id, params.network);
    }
    if (!wallet) {
      return { ok: false, status: 404, error: `No ${params.network} Smart Wallet found.` };
    }

    const now = Date.now();
    const reason = (params.reason ?? 'User revoked delegated Autopilot permissions.').slice(0, 180);
    const revokedCount = this.store.mutate((s) => {
      const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = ws;
      let count = 0;
      for (const sess of ws.sessions) {
        if (sess.walletId === wallet!.id && sess.userId === actor.id && sess.status === 'ACTIVE') {
          sess.status = 'REVOKED';
          sess.revokedAt = now;
          sess.revokeReason = reason;
          count += 1;
        }
      }
      const targetWallet = ws.wallets.find((w) => w.id === wallet!.id && w.userId === actor.id);
      if (targetWallet) {
        targetWallet.autopilotEnabled = false;
        targetWallet.status = 'PAUSED';
        targetWallet.updatedAt = now;
      }
      const policy = ws.permissions.find((p) => p.walletId === wallet!.id && p.userId === actor.id);
      if (policy) {
        policy.autopilotEnabled = false;
        policy.updatedAt = now;
      }
      this.appendWalletAudit(ws, {
        walletId: wallet!.id,
        userId: actor.id,
        network: wallet!.network,
        category: 'SESSION_REVOKED',
        severity: 'WARN',
        message: `Revoked ${count} delegated session(s) and paused Autopilot: ${reason}`,
      });
      return count;
    });

    return { ok: true, status: 200, revokedCount };
  }

  /**
   * Explicitly allocates (or adjusts) the USD trading capital ceiling that the restricted
   * Autopilot trading authority is permitted to deploy for this user's wallet.
   * Clamped to [0, min(MAX_NOTIONAL_USD, availableWalletCapitalUsd)].
   */
  updateCapitalAllocation(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      allocatedTradingCapitalUsd: number;
    }
  ): { ok: boolean; status: number; allocatedTradingCapitalUsd?: number; error?: string } {
    const wallet = this.getUserWalletForNetwork(actor.id, params.network);
    if (!wallet) {
      return { ok: false, status: 404, error: `No ${params.network} Smart Wallet found.` };
    }
    const requested = Number(params.allocatedTradingCapitalUsd);
    if (!Number.isFinite(requested) || requested < 0) {
      return { ok: false, status: 400, error: 'Allocated trading capital must be a non-negative USD amount.' };
    }
    if (requested > MAX_NOTIONAL_USD) {
      return {
        ok: false,
        status: 400,
        error: `Allocated trading capital cannot exceed the universal $${MAX_NOTIONAL_USD.toLocaleString()} exposure ceiling.`,
      };
    }

    const solPrice = this.priceLookup('SOL');
    const totalWalletUsd =
      wallet.balances.SOL * solPrice +
      wallet.balances.USDC +
      wallet.balances.USDT +
      wallet.balances.WBTC * this.priceLookup('WBTC') +
      wallet.balances.WETH * this.priceLookup('WETH');
    const availableUsd = Math.max(0, totalWalletUsd - wallet.minSolGasReserve * solPrice);

    if (requested > 0 && requested > availableUsd + 0.01) {
      return {
        ok: false,
        status: 400,
        error: `Cannot allocate $${requested.toFixed(2)} — available wallet capital after SOL gas reserve is $${availableUsd.toFixed(2)}.`,
      };
    }

    const clamped = Number(Math.min(MAX_NOTIONAL_USD, requested).toFixed(2));
    this.store.mutate((s) => {
      const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = ws;
      const target = ws.wallets.find((w) => w.id === wallet.id && w.userId === actor.id);
      if (target) {
        target.allocatedTradingCapitalUsd = clamped;
        target.updatedAt = Date.now();
      }
      this.appendWalletAudit(ws, {
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        category: 'ALLOCATION_UPDATED',
        severity: 'INFO',
        message: `User ${actor.username} set explicit Autopilot capital allocation to $${clamped.toFixed(2)} on ${params.network}.`,
        data: { allocatedTradingCapitalUsd: clamped, availableWalletUsd: Number(availableUsd.toFixed(2)) },
      });
    });

    return { ok: true, status: 200, allocatedTradingCapitalUsd: clamped };
  }

  /**
   * Authorizes and signs a delegated Autopilot Jupiter Perps transaction strictly for the wallet owner.
   * Uses ONLY the isolated TRADING_AUTHORITY encrypted key (NEVER PRIMARY_OWNER).
   * Enforces: tenant isolation, gas reserve, collateral, explicit capital allocation,
   * session expiry/revocation, prohibited actions, Solana program allowlist, optional RPC simulation,
   * 5x leverage, $5,000 notional, and MAINNET_EXECUTION_LOCK=true.
   */
  async authorizeAndSignDelegatedTrade(
    actor: AuthUserPublic,
    params: {
      walletId: string;
      network: NetworkMode;
      asset: AssetSymbol;
      side: TradeSide;
      action: DelegatedAllowedAction | DelegatedProhibitedAction;
      notionalUsd: number;
      collateralUsd: number;
      requestedLeverage: number;
      serializedTxBase64: string;
      requireSimulation?: boolean;
      now?: number;
    }
  ): Promise<{
    ok: boolean;
    status: number;
    code: string;
    signedTransactionBase64?: string;
    simulation?: TransactionSimulationResult;
    error?: string;
  }> {
    const owned = this.getWalletForUserById(actor, params.walletId);
    if (!owned.ok) {
      return { ok: false, status: owned.status, code: 'TENANT_ISOLATION_VIOLATION', error: owned.error };
    }
    const wallet = owned.wallet;
    if (wallet.network !== params.network) {
      return {
        ok: false,
        status: 400,
        code: 'WRONG_NETWORK',
        error: `Wallet ${wallet.id} belongs to ${wallet.network}, not ${params.network}. Cross-network signing is forbidden.`,
      };
    }

    const ws = this.getWalletState();
    const policy = ws.permissions.find((p) => p.walletId === wallet.id && p.userId === actor.id);
    if (!policy) {
      return { ok: false, status: 500, code: 'MISSING_POLICY', error: 'Wallet signing policy missing.' };
    }

    const now = params.now ?? Date.now();
    const session =
      ws.sessions
        .filter((s) => s.walletId === wallet.id && s.userId === actor.id)
        .reverse()
        .sort((a, b) => b.grantedAt - a.grantedAt)[0] ?? null;

    // 0. Enforce global backend secure automation signer policy (kill switch, signer revocation,
    // deterministic daily drawdown / account drawdown / consecutive-loss cooldown, replay protection, drain/ALT guard)
    const appState = this.store.getState();
    const globalSignerDecision = this.signerGuard.evaluate(
      {
        network: params.network,
        action: params.action,
        serializedTxBase64: params.serializedTxBase64,
        notionalUsd: params.notionalUsd,
        requestedLeverage: params.requestedLeverage,
        config: appState.config,
        capital: appState.capital,
        dailyTxCount: appState.dailyTxCount ?? 0,
        walletPubkey: wallet.tradingAuthorityPublicKey,
        allowEmergencyReduceOnly:
          params.action === 'CLOSE_POSITION' ||
          params.action === 'REDUCE_POSITION' ||
          params.action === 'CANCEL_TPSL',
        now,
      },
      { recordOnApproval: false }
    );
    if (!globalSignerDecision.allowed) {
      this.store.mutate((s) => {
        const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = state;
        this.appendWalletAudit(state, {
          walletId: wallet.id,
          userId: actor.id,
          network: params.network,
          category: 'SIGNING_BLOCKED',
          severity: 'BLOCKED',
          message: `Global automation signer guard rejected (${globalSignerDecision.code}): ${globalSignerDecision.reason}`,
          data: { action: params.action, notionalUsd: params.notionalUsd, requestedLeverage: params.requestedLeverage },
        });
      });
      return { ok: false, status: 403, code: globalSignerDecision.code, error: globalSignerDecision.reason };
    }

    // 1. Validate delegated policy, expiry, revocation, prohibited actions, capital allocation, and Solana tx program allowlist
    const policyCheck = validateDelegatedSigningRequest({
      network: params.network,
      action: params.action,
      serializedTxBase64: params.serializedTxBase64,
      session,
      policy,
      notionalUsd: params.notionalUsd,
      requestedLeverage: params.requestedLeverage,
      allocatedTradingCapitalUsd: wallet.allocatedTradingCapitalUsd,
      now,
    });
    if (!policyCheck.allowed) {
      this.store.mutate((s) => {
        const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = state;
        if (session && policyCheck.code === 'SESSION_EXPIRED') {
          const targetSess = state.sessions.find((x) => x.id === session.id);
          if (targetSess && targetSess.status === 'ACTIVE') targetSess.status = 'EXPIRED';
        }
        this.appendWalletAudit(state, {
          walletId: wallet.id,
          userId: actor.id,
          network: params.network,
          category: 'SIGNING_BLOCKED',
          severity: 'BLOCKED',
          message: `Delegated signing rejected (${policyCheck.code}): ${policyCheck.reason}`,
          data: { action: params.action, notionalUsd: params.notionalUsd, requestedLeverage: params.requestedLeverage },
        });
      });
      return { ok: false, status: 403, code: policyCheck.code, error: policyCheck.reason };
    }

    // 2. Enforce SOL Gas Reserve before signing
    const solSpend =
      params.side === 'LONG' && params.asset === 'SOL'
        ? params.collateralUsd / Math.max(1, this.priceLookup('SOL'))
        : 0;
    const gas = this.estimateGasReserve(wallet, {
      needsAtaOrPositionRent: params.action === 'OPEN_POSITION',
      solCollateralToSpend: solSpend,
    });
    if (!gas.sufficient) {
      return {
        ok: false,
        status: 400,
        code: 'INSUFFICIENT_SOL_GAS_RESERVE',
        error: gas.reason ?? 'Insufficient SOL gas reserve.',
      };
    }

    // 3. Enforce Jupiter Perps collateral compatibility on position open/increase
    if (params.action === 'OPEN_POSITION' || params.action === 'INCREASE_POSITION') {
      const colCheck = await this.validateTradingCollateral(actor, {
        network: params.network,
        asset: params.asset,
        side: params.side,
        requiredCollateralUsd: params.collateralUsd,
      });
      if (!colCheck.ok || !colCheck.result?.compatible) {
        return {
          ok: false,
          status: 400,
          code: 'INSUFFICIENT_OR_INCOMPATIBLE_COLLATERAL',
          error: colCheck.result?.reason ?? colCheck.error ?? 'Incompatible or insufficient Jupiter Perps collateral.',
        };
      }
    }

    // 4. Locate strictly isolated TRADING_AUTHORITY encrypted key record (NEVER PRIMARY_OWNER)
    const tradingKeyRecord =
      params.network === 'PAPER'
        ? null
        : (ws.encryptedKeys ?? []).find(
            (k) =>
              k.walletId === wallet.id &&
              k.userId === actor.id &&
              k.network === params.network &&
              k.keyRole === 'TRADING_AUTHORITY'
          ) ?? null;

    // 5. Sign via NativeSolanaWalletProvider (DEVNET/MAINNET) or PaperSimulatedWalletProvider (PAPER)
    const provider = params.network === 'PAPER' ? this.paperProvider : this.liveProvider;
    const signRes = await provider.signDelegatedTransaction({
      userId: actor.id,
      subOrgId: wallet.providerSubOrgId,
      walletId: wallet.id,
      walletAddress: wallet.publicKey,
      tradingAuthorityAddress: wallet.tradingAuthorityPublicKey,
      tradingAuthorityKeyRecord: tradingKeyRecord,
      network: params.network,
      action: params.action,
      serializedTxBase64: params.serializedTxBase64,
      session: session!,
      policy,
      notionalUsd: params.notionalUsd,
      requestedLeverage: params.requestedLeverage,
      allocatedTradingCapitalUsd: wallet.allocatedTradingCapitalUsd,
      requireSimulation: params.requireSimulation,
    });

    if (!signRes.ok) {
      this.store.mutate((s) => {
        const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = state;
        this.appendWalletAudit(state, {
          walletId: wallet.id,
          userId: actor.id,
          network: params.network,
          category: 'SIGNING_BLOCKED',
          severity: 'WARN',
          message: `Native vault signing failed/blocked (${signRes.code ?? 'VAULT_ERROR'}): ${signRes.error}`,
        });
      });
      return {
        ok: false,
        status: signRes.status === 'BLOCKED' ? 403 : 502,
        code: signRes.code ?? 'VAULT_SIGN_FAILED',
        simulation: signRes.simulation,
        error: signRes.error ?? 'Native vault declined to sign transaction.',
      };
    }

    if (globalSignerDecision.txDigest) {
      this.signerGuard.recordApprovedDigest(globalSignerDecision.txDigest, undefined, now);
    }

    // Update session usage counters + append audit
    this.store.mutate((s) => {
      const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = state;
      const targetSess = state.sessions.find((x) => x.id === session!.id);
      if (targetSess) {
        targetSess.txCountUsed += 1;
        targetSess.notionalUsedUsd = Number((targetSess.notionalUsedUsd + params.notionalUsd).toFixed(2));
      }
      this.appendWalletAudit(state, {
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        category: 'SIGNING_APPROVED',
        severity: 'INFO',
        message: `Restricted TRADING_AUTHORITY signed ${params.action} (${signRes.status}) for ${params.asset} ${params.side} ($${params.notionalUsd.toFixed(2)} @ ${params.requestedLeverage}x).`,
        data: {
          providerActivityId: signRes.providerActivityId,
          programIds: policyCheck.programIds,
          simulationOk: signRes.simulation ? signRes.simulation.ok : null,
        },
      });
    });

    return {
      ok: true,
      status: 200,
      code: signRes.status,
      signedTransactionBase64: signRes.signedTransactionBase64,
      simulation: signRes.simulation,
    };
  }

  /**
   * Updates user-configurable Smart Wallet preferences while clamping all V1.1 safety caps.
   */
  updateWalletSettings(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      minSolGasReserve?: number;
      autoReinvestProfits?: boolean;
      autopilotEnabled?: boolean;
      directionMode?: DirectionMode;
      targetNotionalUsd?: number;
      maxLeverage?: number;
      dailyTxLimit?: number;
      dailyNotionalLimitUsd?: number;
    }
  ): { ok: boolean; status: number; wallet?: UserWalletRecord; policy?: WalletPermissionPolicy; error?: string } {
    const wallet = this.getUserWalletForNetwork(actor.id, params.network);
    if (!wallet) {
      return { ok: false, status: 404, error: `No ${params.network} Smart Wallet found.` };
    }

    if (params.maxLeverage !== undefined && Number(params.maxLeverage) > MAX_LEVERAGE) {
      return {
        ok: false,
        status: 400,
        error: `Requested leverage ${params.maxLeverage}x exceeds universal GODS PERPS AI safety ceiling (${MAX_LEVERAGE}x).`,
      };
    }
    if (params.targetNotionalUsd !== undefined && Number(params.targetNotionalUsd) > MAX_NOTIONAL_USD) {
      return {
        ok: false,
        status: 400,
        error: `Requested target notional $${params.targetNotionalUsd} exceeds universal ceiling ($${MAX_NOTIONAL_USD}).`,
      };
    }

    const updated = this.store.mutate((s) => {
      const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = ws;
      const targetWallet = ws.wallets.find((w) => w.id === wallet.id && w.userId === actor.id);
      const targetPolicy = ws.permissions.find((p) => p.walletId === wallet.id && p.userId === actor.id);
      if (!targetWallet || !targetPolicy) return null;

      const now = Date.now();
      if (params.minSolGasReserve !== undefined) {
        const clamped = Math.max(0.01, Math.min(10, Number(params.minSolGasReserve)));
        if (Number.isFinite(clamped)) {
          targetWallet.minSolGasReserve = clamped;
          targetPolicy.minSolGasReserve = clamped;
        }
      }
      if (params.autoReinvestProfits !== undefined) {
        targetWallet.autoReinvestProfits = Boolean(params.autoReinvestProfits);
        targetPolicy.autoReinvestProfits = Boolean(params.autoReinvestProfits);
      }
      if (params.autopilotEnabled !== undefined) {
        targetWallet.autopilotEnabled = Boolean(params.autopilotEnabled);
        targetPolicy.autopilotEnabled = Boolean(params.autopilotEnabled);
      }
      if (params.directionMode && ['LONG', 'SHORT', 'BOTH'].includes(params.directionMode)) {
        targetWallet.directionMode = params.directionMode;
        targetPolicy.directionMode = params.directionMode;
      }
      if (params.targetNotionalUsd !== undefined) {
        const clamped = Math.max(50, Math.min(MAX_NOTIONAL_USD, Number(params.targetNotionalUsd)));
        if (Number.isFinite(clamped)) targetPolicy.targetNotionalUsd = clamped;
      }
      if (params.maxLeverage !== undefined) {
        const clamped = Math.max(1, Math.min(MAX_LEVERAGE, Number(params.maxLeverage)));
        if (Number.isFinite(clamped)) targetPolicy.maxLeverage = clamped;
      }
      if (params.dailyTxLimit !== undefined) {
        const clamped = Math.max(1, Math.min(200, Math.round(Number(params.dailyTxLimit))));
        if (Number.isFinite(clamped)) targetPolicy.dailyTxLimit = clamped;
      }
      if (params.dailyNotionalLimitUsd !== undefined) {
        const clamped = Math.max(100, Math.min(250_000, Number(params.dailyNotionalLimitUsd)));
        if (Number.isFinite(clamped)) targetPolicy.dailyNotionalLimitUsd = clamped;
      }

      targetWallet.updatedAt = now;
      targetPolicy.updatedAt = now;
      this.appendWalletAudit(ws, {
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        category: 'POLICY_UPDATED',
        severity: 'INFO',
        message: `Updated wallet settings (gasReserve=${targetWallet.minSolGasReserve} SOL, autoReinvest=${targetWallet.autoReinvestProfits}, maxLev=${targetPolicy.maxLeverage}x, targetNotional=$${targetPolicy.targetNotionalUsd}).`,
      });
      return { wallet: targetWallet, policy: targetPolicy };
    });

    if (!updated) {
      return { ok: false, status: 500, error: 'Failed to update wallet settings.' };
    }
    return { ok: true, status: 200, wallet: updated.wallet, policy: updated.policy };
  }

  /**
   * Computes withdrawable balance for a given asset respecting locked collateral and SOL gas reserve.
   */
  computeWithdrawableByAsset(wallet: UserWalletRecord): UserWalletBalances {
    const lockedUsd = Math.max(0, wallet.lockedCollateralUsd);
    const usdcAvail = Math.max(0, wallet.balances.USDC - lockedUsd);
    const solGasAndFee = wallet.minSolGasReserve + BASE_SOL_TX_FEE + DEFAULT_PRIORITY_FEE_SOL;
    const solAvail = Math.max(0, wallet.balances.SOL - solGasAndFee);
    return {
      SOL: Number(solAvail.toFixed(9)),
      USDC: Number(usdcAvail.toFixed(6)),
      USDT: Number(wallet.balances.USDT.toFixed(6)),
      WBTC: Number(wallet.balances.WBTC.toFixed(8)),
      WETH: Number(wallet.balances.WETH.toFixed(8)),
    };
  }

  /**
   * Validates recipient, network, balances, and SOL gas reserve and produces a withdrawal review preview.
   * Does NOT execute or deduct funds.
   */
  previewWithdrawal(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      recipientAddress: string;
      asset: SupportedCollateralSymbol;
      amount: number;
    }
  ): WithdrawalPreviewResult {
    const wallet = this.getUserWalletForNetwork(actor.id, params.network);
    if (!wallet) {
      return { ok: false, status: 404, error: `No ${params.network} Smart Wallet found.` };
    }

    const recipient = (params.recipientAddress ?? '').trim();
    let recipientPk: PublicKey;
    try {
      recipientPk = new PublicKey(recipient);
    } catch {
      return { ok: false, status: 400, error: 'Invalid recipient Solana base58 address.' };
    }
    if (recipientPk.toBase58() === wallet.publicKey) {
      return { ok: false, status: 400, error: 'Recipient address cannot be the same as your Smart Wallet address.' };
    }
    if (recipientPk.toBase58() === SYSTEM_PROGRAM_ID) {
      return { ok: false, status: 400, error: 'Cannot withdraw to the Solana System Program address.' };
    }

    const tokenSpec = VERIFIED_TOKEN_MINTS[params.network]?.[params.asset];
    if (!tokenSpec) {
      return { ok: false, status: 400, error: `Unsupported withdrawal asset: ${String(params.asset)}.` };
    }

    const amount = Number(params.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, status: 400, error: 'Withdrawal amount must be greater than zero.' };
    }

    const gas = this.estimateGasReserve(wallet, {
      solCollateralToSpend: params.asset === 'SOL' ? amount : 0,
    });
    if (!gas.sufficient) {
      return { ok: false, status: 400, error: gas.reason ?? 'Insufficient SOL for withdrawal network fee and gas reserve.' };
    }

    const withdrawable = this.computeWithdrawableByAsset(wallet);
    const maxAllowed = withdrawable[params.asset];
    if (amount > maxAllowed) {
      return {
        ok: false,
        status: 400,
        error: `Requested withdrawal (${amount} ${params.asset}) exceeds withdrawable balance (${maxAllowed} ${params.asset}) after locked collateral and SOL gas reserve.`,
      };
    }

    // Build deterministic unsigned SOL or SPL Token transfer transaction preview
    let unsignedTxBase64: string | null = null;
    try {
      if (params.asset === 'SOL') {
        const tx = new Transaction({
          recentBlockhash: '11111111111111111111111111111111' as never,
          feePayer: new PublicKey(wallet.publicKey),
        }).add(
          SystemProgram.transfer({
            fromPubkey: new PublicKey(wallet.publicKey),
            toPubkey: recipientPk,
            lamports: Math.round(amount * LAMPORTS_PER_SOL),
          })
        );
        const serialized = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
        if (serialized && typeof (serialized as unknown as Promise<Uint8Array>).then !== 'function') {
          unsignedTxBase64 = Buffer.from(serialized as unknown as Uint8Array).toString('base64');
        }
      }
    } catch {
      unsignedTxBase64 = null;
    }

    const ataRentSol = params.asset !== 'SOL' && params.network !== 'PAPER' ? ATA_RENT_ESTIMATE_SOL : 0;
    const mainnetLocked = params.network === 'MAINNET' && resolveMainnetExecutionLock();
    const authMethod = actor.source === 'FIREBASE' ? 'FIREBASE_REAUTH' : 'PASSWORD';

    this.store.mutate((s) => {
      const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = ws;
      this.appendWalletAudit(ws, {
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        category: 'WITHDRAWAL_PREVIEW',
        severity: 'INFO',
        message: `Previewed send of ${amount} ${params.asset} to ${recipientPk.toBase58().slice(0, 8)}... on ${params.network}.`,
      });
    });

    return {
      ok: true,
      status: 200,
      preview: {
        walletId: wallet.id,
        walletAddress: wallet.publicKey,
        network: params.network,
        recipientAddress: recipientPk.toBase58(),
        asset: params.asset,
        mint: tokenSpec.mint,
        amount,
        availableBalance: wallet.balances[params.asset],
        withdrawableMax: maxAllowed,
        estimatedNetworkFeeSol: Number((gas.totalRequiredGasSol + ataRentSol).toFixed(8)),
        solGasReserveRemaining: Number(Math.max(0, gas.remainingSolAfterTx - ataRentSol).toFixed(8)),
        mainnetLocked,
        requiresPasswordConfirmation: authMethod === 'PASSWORD',
        authMethod,
        requiresRecipientAtaCreation: params.asset !== 'SOL' && params.network !== 'PAPER',
        ataRentSol,
        unsignedTxBase64,
      },
    };
  }

  /**
   * Executes a user-authorized withdrawal.
   * Requires:
   * 1. Explicit user confirmation (confirmWithdrawal === true)
   * 2. Separate authenticated user password re-verification (delegated AI sessions can NEVER withdraw!)
   * 3. Idempotency key (rejects duplicate withdrawals)
   * 4. MAINNET_EXECUTION_LOCK=true check (always blocks Mainnet withdrawals while locked)
   */
  async executeWithdrawal(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      recipientAddress: string;
      asset: SupportedCollateralSymbol;
      amount: number;
      password?: string;
      confirmPhrase?: string;
      confirmWithdrawal: boolean;
      idempotencyKey: string;
      fromDelegatedSession?: boolean;
    }
  ): Promise<{ ok: boolean; status: number; withdrawal?: WalletWithdrawalRecord; code?: string; error?: string }> {
    if (params.fromDelegatedSession) {
      return {
        ok: false,
        status: 403,
        code: 'DELEGATED_WITHDRAWAL_FORBIDDEN',
        error: 'Delegated AI Autopilot sessions are strictly prohibited from initiating withdrawals.',
      };
    }

    if (!params.confirmWithdrawal) {
      return {
        ok: false,
        status: 400,
        code: 'CONFIRMATION_REQUIRED',
        error: 'Explicit withdrawal confirmation is required after reviewing transaction preview.',
      };
    }

    const idemKey = (params.idempotencyKey ?? '').trim();
    if (!idemKey || idemKey.length < 8 || idemKey.length > 128) {
      return {
        ok: false,
        status: 400,
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        error: 'A unique idempotencyKey (8–128 chars) is required for every withdrawal.',
      };
    }

    const wsSnapshot = this.getWalletState();
    const existingWd = wsSnapshot.withdrawals.find(
      (w) => w.userId === actor.id && w.idempotencyKey === idemKey
    );
    if (existingWd) {
      return {
        ok: false,
        status: 409,
        code: 'DUPLICATE_WITHDRAWAL',
        error: `Withdrawal idempotency key "${idemKey}" was already processed.`,
      };
    }

    // Separate user authorization check:
    // - Password accounts strictly verify password hash.
    // - Verified Google/Firebase SSO accounts require explicit typed SEND confirmation phrase.
    const isFirebaseSso = actor.source === 'FIREBASE';
    const authOk = isFirebaseSso
      ? actor.emailVerified !== false && (params.confirmPhrase ?? '').trim().toUpperCase() === 'SEND'
      : this.auth.verifyUserPassword(actor, params.password ?? '');

    if (!authOk) {
      const wallet = this.getUserWalletForNetwork(actor.id, params.network);
      this.store.mutate((s) => {
        const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = ws;
        this.appendWalletAudit(ws, {
          walletId: wallet?.id ?? null,
          userId: actor.id,
          network: params.network,
          category: 'WITHDRAWAL_BLOCKED',
          severity: 'WARN',
          message: isFirebaseSso
            ? `Send authorization rejected: missing SEND confirmation phrase or unverified SSO email for ${actor.username}.`
            : `Withdrawal authorization rejected: invalid password re-verification for user ${actor.username}.`,
        });
      });
      return {
        ok: false,
        status: 401,
        code: 'WITHDRAWAL_AUTH_FAILED',
        error: isFirebaseSso
          ? 'Please type SEND to confirm this transfer from your verified Google/Firebase session.'
          : 'Invalid password confirmation. Separate authenticated user authorization is required to send funds.',
      };
    }

    const previewRes = this.previewWithdrawal(actor, {
      network: params.network,
      recipientAddress: params.recipientAddress,
      asset: params.asset,
      amount: params.amount,
    });
    if (!previewRes.ok || !previewRes.preview) {
      return {
        ok: false,
        status: previewRes.status,
        code: 'WITHDRAWAL_VALIDATION_FAILED',
        error: previewRes.error ?? 'Withdrawal preview validation failed.',
      };
    }

    const preview = previewRes.preview;
    const now = Date.now();
    const wallet = this.getUserWalletForNetwork(actor.id, params.network)!;

    // Enforce MAINNET_EXECUTION_LOCK=true when enabled by configuration
    if (params.network === 'MAINNET' && resolveMainnetExecutionLock()) {
      const blockedRec: WalletWithdrawalRecord = {
        id: `wd-${crypto.randomBytes(5).toString('hex')}`,
        idempotencyKey: idemKey,
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        recipientAddress: preview.recipientAddress,
        asset: params.asset,
        mint: preview.mint,
        amount: preview.amount,
        estimatedNetworkFeeSol: preview.estimatedNetworkFeeSol,
        status: 'BLOCKED',
        txSignature: null,
        error: 'MAINNET_EXECUTION_LOCK=true blocks Mainnet transfers until owner unlock.',
        userReauthenticatedAt: now,
        createdAt: now,
        updatedAt: now,
      };
      this.store.mutate((s) => {
        const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = ws;
        ws.withdrawals.push(blockedRec);
        this.appendWalletAudit(ws, {
          walletId: wallet.id,
          userId: actor.id,
          network: params.network,
          category: 'WITHDRAWAL_BLOCKED',
          severity: 'BLOCKED',
          message: `Mainnet transfer blocked by MAINNET_EXECUTION_LOCK=true (${preview.amount} ${params.asset}).`,
        });
      });
      return {
        ok: false,
        status: 403,
        code: 'MAINNET_EXECUTION_LOCKED',
        withdrawal: blockedRec,
        error: blockedRec.error ?? 'MAINNET_EXECUTION_LOCK=true.',
      };
    }

    const wsSnap = this.getWalletState();
    const primaryOwnerKeyRecord =
      params.network === 'PAPER'
        ? null
        : (wsSnap.encryptedKeys ?? []).find(
            (k) =>
              k.walletId === wallet.id &&
              k.userId === actor.id &&
              k.network === params.network &&
              k.keyRole === 'PRIMARY_OWNER'
          ) ?? null;

    const tokenSpec = VERIFIED_TOKEN_MINTS[params.network][params.asset];
    let serializedForSigning =
      preview.unsignedTxBase64 ??
      Buffer.from('paper-withdraw-placeholder-00000000000000000000').toString('base64');
    let livePrep: TransferPrepResult | null = null;

    // On live Solana clusters (DEVNET/MAINNET), verify genesis hash, fetch fresh blockhash,
    // and check recipient ATA existence before signing and broadcasting.
    if (params.network !== 'PAPER' && this.rpcClient.prepareTransferContext) {
      livePrep = await this.rpcClient.prepareTransferContext({
        network: params.network,
        mint: tokenSpec.mint,
        isNativeSol: tokenSpec.isNativeSol,
        recipientAddress: preview.recipientAddress,
      });
      if (!livePrep.ok || !livePrep.blockhash) {
        return {
          ok: false,
          status: 502,
          code: 'RPC_PREPARE_FAILED',
          error: livePrep.error ?? `Unable to prepare ${params.network} transaction blockhash.`,
        };
      }
      const liveTx = await buildSolOrSplTransferTransaction({
        sender: new PublicKey(wallet.publicKey),
        recipient: new PublicKey(preview.recipientAddress),
        asset: params.asset,
        mint: tokenSpec.mint,
        decimals: tokenSpec.decimals,
        amount: preview.amount,
        recentBlockhash: livePrep.blockhash,
        createRecipientAta: !tokenSpec.isNativeSol && !livePrep.recipientAtaExists,
      });
      const rawUnsigned = await liveTx.serialize({ requireAllSignatures: false, verifySignatures: false });
      serializedForSigning = Buffer.from(rawUnsigned).toString('base64');
    }

    const provider = params.network === 'PAPER' ? this.paperProvider : this.liveProvider;
    const signRes = await provider.signUserWithdrawal({
      userId: actor.id,
      subOrgId: wallet.providerSubOrgId,
      walletId: wallet.id,
      walletAddress: wallet.publicKey,
      primaryOwnerKeyRecord,
      network: params.network,
      recipientAddress: preview.recipientAddress,
      asset: params.asset,
      amount: preview.amount,
      serializedTxBase64: serializedForSigning,
    });

    if (!signRes.ok) {
      return {
        ok: false,
        status: signRes.status === 'BLOCKED' ? 503 : 502,
        code: signRes.code ?? 'VAULT_WITHDRAWAL_FAILED',
        error: signRes.error ?? 'Native vault declined withdrawal signing.',
      };
    }

    let txSig: string;
    if (params.network === 'PAPER') {
      txSig = `paper-send-${crypto.randomBytes(12).toString('hex')}`;
    } else if (
      this.rpcClient.broadcastAndConfirmTransaction &&
      livePrep?.blockhash &&
      livePrep?.lastValidBlockHeight !== undefined &&
      signRes.signedTransactionBase64
    ) {
      const bcast = await this.rpcClient.broadcastAndConfirmTransaction({
        network: params.network,
        signedTxBase64: signRes.signedTransactionBase64,
        blockhash: livePrep.blockhash,
        lastValidBlockHeight: livePrep.lastValidBlockHeight,
      });
      if (!bcast.ok || !bcast.txSignature) {
        const failedRec: WalletWithdrawalRecord = {
          id: `wd-${crypto.randomBytes(5).toString('hex')}`,
          idempotencyKey: idemKey,
          walletId: wallet.id,
          userId: actor.id,
          network: params.network,
          recipientAddress: preview.recipientAddress,
          asset: params.asset,
          mint: preview.mint,
          amount: preview.amount,
          estimatedNetworkFeeSol: preview.estimatedNetworkFeeSol,
          status: 'FAILED',
          txSignature: bcast.txSignature ?? null,
          error: bcast.error ?? 'On-chain broadcast failed.',
          userReauthenticatedAt: now,
          createdAt: now,
          updatedAt: now,
        };
        this.store.mutate((s) => {
          const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
          s.userWalletsState = ws;
          ws.withdrawals.push(failedRec);
          this.appendWalletAudit(ws, {
            walletId: wallet.id,
            userId: actor.id,
            network: params.network,
            category: 'WITHDRAWAL_BLOCKED',
            severity: 'WARN',
            message: `On-chain send failed (${preview.amount} ${params.asset}): ${failedRec.error}`,
          });
        });
        return {
          ok: false,
          status: 502,
          code: 'BROADCAST_FAILED',
          withdrawal: failedRec,
          error: failedRec.error ?? 'On-chain broadcast failed.',
        };
      }
      txSig = bcast.txSignature;
    } else {
      txSig = `devnet-signed-${signRes.providerActivityId ?? crypto.randomBytes(8).toString('hex')}`;
    }

    const wdRecord: WalletWithdrawalRecord = {
      id: `wd-${crypto.randomBytes(5).toString('hex')}`,
      idempotencyKey: idemKey,
      walletId: wallet.id,
      userId: actor.id,
      network: params.network,
      recipientAddress: preview.recipientAddress,
      asset: params.asset,
      mint: preview.mint,
      amount: preview.amount,
      estimatedNetworkFeeSol: preview.estimatedNetworkFeeSol,
      status: 'CONFIRMED',
      txSignature: txSig,
      error: null,
      userReauthenticatedAt: now,
      createdAt: now,
      updatedAt: now,
    };

    const feeEntry: WalletFeeLedgerEntry = {
      id: `wfee-${crypto.randomBytes(5).toString('hex')}`,
      walletId: wallet.id,
      userId: actor.id,
      network: params.network,
      feeType: 'NETWORK_GAS',
      asset: 'SOL',
      amount: preview.estimatedNetworkFeeSol,
      usdValue: Number((preview.estimatedNetworkFeeSol * this.priceLookup('SOL')).toFixed(4)),
      platformFeeUsd: 0,
      txSignature: txSig,
      createdAt: now,
    };

    const txEntry: WalletTransactionRecord = {
      id: `wtx-${crypto.randomBytes(5).toString('hex')}`,
      walletId: wallet.id,
      userId: actor.id,
      network: params.network,
      txType: 'WITHDRAWAL',
      status: params.network === 'PAPER' ? 'SIMULATED' : 'CONFIRMED',
      txSignature: txSig,
      asset: params.asset,
      amount: preview.amount,
      usdValue: Number((preview.amount * this.priceLookup(params.asset)).toFixed(4)),
      networkFeeSol: preview.estimatedNetworkFeeSol,
      programIds: [
        params.asset === 'SOL'
          ? SYSTEM_PROGRAM_ID
          : 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      ],
      idempotencyKey: idemKey,
      error: null,
      createdAt: now,
      updatedAt: now,
    };

    this.store.mutate((s) => {
      const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = ws;
      const target = ws.wallets.find((w) => w.id === wallet.id && w.userId === actor.id);
      if (!target) return;
      target.balances[params.asset] = Number(Math.max(0, target.balances[params.asset] - preview.amount).toFixed(9));
      target.balances.SOL = Number(Math.max(0, target.balances.SOL - preview.estimatedNetworkFeeSol).toFixed(9));
      target.updatedAt = now;
      ws.withdrawals.push(wdRecord);
      ws.feeLedger.push(feeEntry);
      ws.transactions.push(txEntry);
      this.appendWalletAudit(ws, {
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        category: 'WITHDRAWAL_SUBMITTED',
        severity: 'INFO',
        message: `Sent ${preview.amount} ${params.asset} to ${preview.recipientAddress.slice(0, 8)}... (${params.network}).`,
        data: { withdrawalId: wdRecord.id, txSignature: txSig, networkFeeSol: preview.estimatedNetworkFeeSol },
      });
    });

    // Trigger immediate live balance re-sync on DEVNET/MAINNET after confirmation
    if (params.network !== 'PAPER') {
      void this.syncWalletBalances(actor, params.network).catch(() => {});
    }

    return { ok: true, status: 201, withdrawal: wdRecord };
  }

  /**
   * Creates an authenticated, passphrase-encrypted recovery bundle for the user's native wallet.
   * - Requires user password re-authentication (delegated Autopilot sessions CANNOT invoke this).
   * - Immediately revokes active delegated sessions.
   * - NEVER returns plaintext private keys — only AES-256-GCM ciphertext protected by scrypt(recoveryPassphrase).
   */
  async createWalletRecoveryBackup(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      password: string;
      recoveryPassphrase: string;
      reason?: string;
      masterKeyOverride?: string;
    }
  ): Promise<{
    ok: boolean;
    status: number;
    bundle?: AuthenticatedRecoveryBundle;
    recovery?: WalletRecoveryEvent;
    code?: string;
    error?: string;
  }> {
    if (!this.auth.verifyUserPassword(actor, params.password)) {
      return {
        ok: false,
        status: 401,
        code: 'REAUTHENTICATION_FAILED',
        error: 'Account password verification failed. Recovery backup requires explicit user re-authentication.',
      };
    }

    const wallet = this.getUserWalletForNetwork(actor.id, params.network);
    if (!wallet) {
      return { ok: false, status: 404, code: 'WALLET_NOT_FOUND', error: `No ${params.network} Smart Wallet found.` };
    }

    // Revoke active delegated sessions immediately during recovery operations
    const revRes = this.revokeDelegatedSessions(actor, {
      network: params.network,
      reason: 'Delegated sessions frozen during authenticated wallet recovery backup.',
    });

    const now = Date.now();
    if (params.network === 'PAPER') {
      const event: WalletRecoveryEvent = {
        id: `wrec-${crypto.randomBytes(5).toString('hex')}`,
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        provider: 'PAPER_SIMULATED',
        providerActivityId: `paper-rec-${crypto.randomBytes(4).toString('hex')}`,
        recoveryMethod: 'PAPER_RESET',
        status: 'COMPLETED',
        reason: (params.reason || 'PAPER simulated wallet recovery reset').slice(0, 200),
        sessionsRevokedCount: revRes.revokedCount ?? 0,
        createdAt: now,
      };
      this.store.mutate((s) => {
        const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = ws;
        ws.recoveryEvents.push(event);
        this.appendWalletAudit(ws, {
          walletId: wallet.id,
          userId: actor.id,
          network: params.network,
          category: 'RECOVERY_INITIATED',
          severity: 'WARN',
          message: `PAPER simulated wallet recovery verified (sessions revoked: ${event.sessionsRevokedCount}).`,
        });
      });
      return { ok: true, status: 201, recovery: event };
    }

    const ws = this.getWalletState();
    const primaryRecord = (ws.encryptedKeys ?? []).find(
      (k) =>
        k.walletId === wallet.id &&
        k.userId === actor.id &&
        k.network === params.network &&
        k.keyRole === 'PRIMARY_OWNER'
    );
    const tradingRecord = (ws.encryptedKeys ?? []).find(
      (k) =>
        k.walletId === wallet.id &&
        k.userId === actor.id &&
        k.network === params.network &&
        k.keyRole === 'TRADING_AUTHORITY'
    );
    if (!primaryRecord || !tradingRecord) {
      return {
        ok: false,
        status: 404,
        code: 'VAULT_KEYS_NOT_FOUND',
        error: 'Encrypted vault key records not found for this wallet.',
      };
    }

    const usesKms =
      primaryRecord.envelopeMode === 'GCP_KMS_ENVELOPE' &&
      tradingRecord.envelopeMode === 'GCP_KMS_ENVELOPE';
    const mk = usesKms
      ? null
      : parseWalletMasterKey(params.masterKeyOverride ?? process.env.WALLET_MASTER_KEY);
    if (!usesKms && (!mk || !mk.ok || !mk.key)) {
      return {
        ok: false,
        status: 503,
        code: mk?.code ?? 'WALLET_MASTER_KEY_MISSING',
        error:
          mk?.error ??
          'WALLET_MASTER_KEY is required to create an authenticated recovery backup.',
      };
    }

    try {
      const bundle = await createAuthenticatedRecoveryBackup({
        primaryRecord,
        tradingRecord,
        masterKey: mk?.key,
        userPassphrase: params.recoveryPassphrase,
      });

      const event: WalletRecoveryEvent = {
        id: `wrec-${crypto.randomBytes(5).toString('hex')}`,
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        provider: 'NATIVE',
        providerActivityId: `native-bkp-${crypto.randomBytes(4).toString('hex')}`,
        recoveryMethod: usesKms ? 'GCP_KMS_PASSPHRASE_BACKUP' : 'NATIVE_VAULT_PASSPHRASE_BACKUP',
        status: 'COMPLETED',
        reason: (params.reason || 'Authenticated encrypted recovery backup created').slice(0, 200),
        sessionsRevokedCount: revRes.revokedCount ?? 0,
        createdAt: now,
      };

      this.store.mutate((s) => {
        const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = state;
        state.recoveryEvents.push(event);
        this.appendWalletAudit(state, {
          walletId: wallet.id,
          userId: actor.id,
          network: params.network,
          category: 'RECOVERY_INITIATED',
          severity: 'WARN',
          message: `Created AES-256-GCM passphrase-protected recovery backup for ${params.network} wallet (plaintext keys never exposed).`,
          data: { recoveryId: event.id, aadHash: bundle.aadHash.slice(0, 16) },
        });
      });

      return { ok: true, status: 201, bundle, recovery: event };
    } catch (err) {
      return {
        ok: false,
        status: 400,
        code: 'RECOVERY_BACKUP_FAILED',
        error: err instanceof Error ? err.message : 'Unable to create encrypted recovery backup.',
      };
    } finally {
      if (mk?.key) zeroBuffer(mk.key);
    }
  }

  /**
   * Restores a user's native wallet keys from an AuthenticatedRecoveryBundle into the active
   * WALLET_MASTER_KEY vault after verifying user password, recovery passphrase, AAD, and Solana pubkeys.
   */
  async restoreWalletFromRecoveryBackup(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      password: string;
      recoveryPassphrase: string;
      bundle: AuthenticatedRecoveryBundle;
      targetMasterKeyOverride?: string;
    }
  ): Promise<{
    ok: boolean;
    status: number;
    recovery?: WalletRecoveryEvent;
    code?: string;
    error?: string;
  }> {
    if (!this.auth.verifyUserPassword(actor, params.password)) {
      return {
        ok: false,
        status: 401,
        code: 'REAUTHENTICATION_FAILED',
        error: 'Account password verification failed. Wallet restoration requires explicit user re-authentication.',
      };
    }

    const wallet = this.getUserWalletForNetwork(actor.id, params.network);
    if (!wallet) {
      return { ok: false, status: 404, code: 'WALLET_NOT_FOUND', error: `No ${params.network} Smart Wallet found.` };
    }

    const useKms = Boolean(getCloudKmsKeyResourceName());
    const mk = useKms
      ? null
      : parseWalletMasterKey(params.targetMasterKeyOverride ?? process.env.WALLET_MASTER_KEY);
    if (!useKms && (!mk || !mk.ok || !mk.key)) {
      return {
        ok: false,
        status: 503,
        code: mk?.code ?? 'WALLET_MASTER_KEY_MISSING',
        error:
          mk?.error ??
          'GCP_KMS_KEY_RESOURCE or WALLET_MASTER_KEY is required to restore encrypted vault keys.',
      };
    }

    try {
      const restored = await restoreVaultKeysFromRecoveryBackup({
        bundle: params.bundle,
        userPassphrase: params.recoveryPassphrase,
        targetMasterKey: mk?.key,
        useCloudKmsEnvelope: useKms,
        expectedUserId: actor.id,
        expectedWalletId: wallet.id,
        expectedNetwork: params.network,
      });

      const revRes = this.revokeDelegatedSessions(actor, {
        network: params.network,
        reason: 'Delegated sessions reset upon authenticated wallet key restoration.',
      });

      const now = Date.now();
      const event: WalletRecoveryEvent = {
        id: `wrec-${crypto.randomBytes(5).toString('hex')}`,
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        provider: 'NATIVE',
        providerActivityId: `native-rst-${crypto.randomBytes(4).toString('hex')}`,
        recoveryMethod: 'NATIVE_VAULT_PASSPHRASE_RESTORE',
        status: 'COMPLETED',
        reason: 'Wallet keys authenticated and restored into native AES-256-GCM vault.',
        sessionsRevokedCount: revRes.revokedCount ?? 0,
        createdAt: now,
      };

      this.store.mutate((s) => {
        const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = state;
        state.encryptedKeys = (state.encryptedKeys ?? []).filter(
          (k) => !(k.walletId === wallet.id && k.userId === actor.id && k.network === params.network)
        );
        state.encryptedKeys.push(restored.primaryRecord, restored.tradingRecord);
        const target = state.wallets.find((w) => w.id === wallet.id && w.userId === actor.id);
        if (target) {
          target.status = 'ACTIVE';
          target.encryptionVersion = restored.primaryRecord.version;
          target.updatedAt = now;
        }
        state.recoveryEvents.push(event);
        this.appendWalletAudit(state, {
          walletId: wallet.id,
          userId: actor.id,
          network: params.network,
          category: 'RECOVERY_RESTORED',
          severity: 'WARN',
          message: `Authenticated recovery restoration succeeded for ${params.network} wallet (pubkeys verified, re-encrypted under active master key).`,
          data: { recoveryId: event.id, encryptionVersion: restored.primaryRecord.version },
        });
      });

      return { ok: true, status: 200, recovery: event };
    } catch (err) {
      return {
        ok: false,
        status: 400,
        code: 'RECOVERY_RESTORE_FAILED',
        error: err instanceof Error ? err.message : 'Wallet recovery restoration failed.',
      };
    } finally {
      if (mk?.key) zeroBuffer(mk.key);
    }
  }

  /**
   * Rotates encrypted vault keys for a user wallet (or all live wallets if OWNER invokes global rotation)
   * from oldMasterKey to newMasterKey with fresh salts, fresh nonces, and incremented version.
   */
  async rotateVaultKeysForWallet(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      oldMasterKeyRaw: string;
      newMasterKeyRaw: string;
      newVersion?: number;
    }
  ): Promise<{ ok: boolean; status: number; rotatedCount?: number; newVersion?: number; error?: string }> {
    const wallet = this.getUserWalletForNetwork(actor.id, params.network);
    if (!wallet) {
      return { ok: false, status: 404, error: `No ${params.network} Smart Wallet found.` };
    }
    const oldMk = parseWalletMasterKey(params.oldMasterKeyRaw);
    const newMk = parseWalletMasterKey(params.newMasterKeyRaw);
    if (!oldMk.ok || !oldMk.key || !newMk.ok || !newMk.key) {
      if (oldMk.key) zeroBuffer(oldMk.key);
      if (newMk.key) zeroBuffer(newMk.key);
      return {
        ok: false,
        status: 400,
        error: oldMk.error ?? newMk.error ?? 'Both old and new WALLET_MASTER_KEY values must be valid 32-byte keys.',
      };
    }

    try {
      const ws = this.getWalletState();
      const targetKeys = (ws.encryptedKeys ?? []).filter(
        (k) => k.walletId === wallet.id && k.userId === actor.id && k.network === params.network
      );
      if (targetKeys.length === 0) {
        return { ok: false, status: 404, error: 'No encrypted vault keys found for this wallet.' };
      }

      const rotated: EncryptedWalletKeyRecord[] = [];
      for (const rec of targetKeys) {
        rotated.push(
          await rotateVaultKeyRecord({
            record: rec,
            oldMasterKey: oldMk.key,
            newMasterKey: newMk.key,
            newVersion: params.newVersion ?? rec.version + 1,
          })
        );
      }

      const nextVer = rotated[0].version;
      const now = Date.now();
      const event: WalletRecoveryEvent = {
        id: `wrec-${crypto.randomBytes(5).toString('hex')}`,
        walletId: wallet.id,
        userId: actor.id,
        network: params.network,
        provider: 'NATIVE',
        providerActivityId: `native-rot-${crypto.randomBytes(4).toString('hex')}`,
        recoveryMethod: 'NATIVE_VAULT_KEY_ROTATION',
        status: 'COMPLETED',
        reason: `Master encryption key rotated to version ${nextVer}.`,
        sessionsRevokedCount: 0,
        createdAt: now,
      };

      this.store.mutate((s) => {
        const state = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = state;
        state.encryptedKeys = (state.encryptedKeys ?? []).filter(
          (k) => !(k.walletId === wallet.id && k.userId === actor.id && k.network === params.network)
        );
        state.encryptedKeys.push(...rotated);
        const w = state.wallets.find((x) => x.id === wallet.id && x.userId === actor.id);
        if (w) {
          w.encryptionVersion = nextVer;
          w.updatedAt = now;
        }
        state.recoveryEvents.push(event);
        this.appendWalletAudit(state, {
          walletId: wallet.id,
          userId: actor.id,
          network: params.network,
          category: 'VAULT_KEY_ROTATED',
          severity: 'INFO',
          message: `Rotated ${rotated.length} AES-256-GCM vault keys to encryption version v${nextVer}.`,
          data: { rotatedCount: rotated.length, newVersion: nextVer },
        });
      });

      return { ok: true, status: 200, rotatedCount: rotated.length, newVersion: nextVer };
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: err instanceof Error ? err.message : 'Vault key rotation failed.',
      };
    } finally {
      zeroBuffer(oldMk.key);
      zeroBuffer(newMk.key);
    }
  }

  /**
   * Initiates wallet recovery (creates encrypted recovery backup on DEVNET/MAINNET or PAPER reset).
   * Immediately revokes all active delegated Autopilot sessions during recovery.
   */
  async initiateWalletRecovery(
    actor: AuthUserPublic,
    params: {
      network: NetworkMode;
      password?: string;
      recoveryPassphrase?: string;
      reason: string;
    }
  ): Promise<{
    ok: boolean;
    status: number;
    recovery?: WalletRecoveryEvent;
    bundle?: AuthenticatedRecoveryBundle;
    code?: string;
    error?: string;
  }> {
    if (params.network === 'PAPER') {
      const wallet = this.getUserWalletForNetwork(actor.id, 'PAPER');
      if (!wallet) {
        return { ok: false, status: 404, code: 'WALLET_NOT_FOUND', error: 'No PAPER Smart Wallet found.' };
      }
      const revRes = this.revokeDelegatedSessions(actor, {
        network: 'PAPER',
        reason: 'Delegated sessions frozen during PAPER wallet recovery.',
      });
      const now = Date.now();
      const event: WalletRecoveryEvent = {
        id: `wrec-${crypto.randomBytes(5).toString('hex')}`,
        walletId: wallet.id,
        userId: actor.id,
        network: 'PAPER',
        provider: 'PAPER_SIMULATED',
        providerActivityId: `paper-rec-${crypto.randomBytes(4).toString('hex')}`,
        recoveryMethod: 'PAPER_RESET',
        status: 'COMPLETED',
        reason: (params.reason || 'PAPER wallet recovery reset').slice(0, 200),
        sessionsRevokedCount: revRes.revokedCount ?? 0,
        createdAt: now,
      };
      this.store.mutate((s) => {
        const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
        s.userWalletsState = ws;
        ws.recoveryEvents.push(event);
        this.appendWalletAudit(ws, {
          walletId: wallet.id,
          userId: actor.id,
          network: 'PAPER',
          category: 'RECOVERY_INITIATED',
          severity: 'WARN',
          message: `PAPER wallet recovery completed (revoked ${event.sessionsRevokedCount} session(s)).`,
        });
      });
      return { ok: true, status: 201, recovery: event };
    }

    if (!params.password || !params.recoveryPassphrase) {
      return {
        ok: false,
        status: 400,
        code: 'RECOVERY_CREDENTIALS_REQUIRED',
        error:
          'Native vault recovery requires both your account password and a recovery passphrase (10+ characters). Plaintext private keys are never exposed.',
      };
    }

    return this.createWalletRecoveryBackup(actor, {
      network: params.network,
      password: params.password,
      recoveryPassphrase: params.recoveryPassphrase,
      reason: params.reason,
    });
  }

  /**
   * Emergency STOP ALL for a user's wallet:
   * Immediately revokes delegated Autopilot sessions, pauses wallet Autopilot,
   * and logs a CRITICAL audit event.
   */
  emergencyStopUserWallet(
    actor: AuthUserPublic,
    network: NetworkMode,
    reason = 'User triggered Smart Wallet Emergency STOP ALL.'
  ): { ok: boolean; status: number; revokedSessions: number; error?: string } {
    const rev = this.revokeDelegatedSessions(actor, { network, reason });
    const wallet = this.getUserWalletForNetwork(actor.id, network);
    this.store.mutate((s) => {
      const ws = s.userWalletsState ?? createEmptyMultiUserWalletState();
      s.userWalletsState = ws;
      this.appendWalletAudit(ws, {
        walletId: wallet?.id ?? null,
        userId: actor.id,
        network,
        category: 'EMERGENCY_STOP',
        severity: 'CRITICAL',
        message: `Emergency STOP ALL executed by ${actor.username} on ${network}: ${reason}`,
      });
    });
    return { ok: true, status: 200, revokedSessions: rev.revokedCount ?? 0 };
  }

  /**
   * Returns the complete, tenant-isolated Smart Wallet dashboard strictly for actor.id.
   * Never exposes any other user's wallets, ledgers, sessions, or audit events.
   */
  getUserWalletDashboard(
    actor: AuthUserPublic,
    activeNetwork: NetworkMode
  ): UserWalletDashboard {
    const ws = this.getWalletState();
    const userWallets = ws.wallets.filter((w) => w.userId === actor.id);
    const wallet = userWallets.find((w) => w.network === activeNetwork) ?? null;

    const allNetworkWallets = userWallets.map((w) => ({
      id: w.id,
      network: w.network,
      publicKey: w.publicKey,
      tradingAuthorityPublicKey: w.tradingAuthorityPublicKey ?? w.publicKey,
      provider: w.provider,
      simulated: w.simulated,
      status: w.status,
    }));

    const policy = wallet
      ? ws.permissions.find((p) => p.walletId === wallet.id && p.userId === actor.id) ?? null
      : null;

    const networkStatus = wallet
      ? ws.walletNetworks.find((n) => n.walletId === wallet.id && n.userId === actor.id) ?? null
      : null;

    const now = Date.now();
    const activeSession = wallet
      ? ws.sessions
          .filter((s) => s.walletId === wallet.id && s.userId === actor.id && s.status === 'ACTIVE' && s.expiresAt > now)
          .sort((a, b) => b.grantedAt - a.grantedAt)[0] ?? null
      : null;

    const gasReserve = wallet ? this.estimateGasReserve(wallet) : null;

    const deposits = ws.deposits
      .filter((d) => d.userId === actor.id && (!wallet || d.walletId === wallet.id))
      .slice(-100)
      .reverse();
    const withdrawals = ws.withdrawals
      .filter((w) => w.userId === actor.id && (!wallet || w.walletId === wallet.id))
      .slice(-100)
      .reverse();
    const transactions = ws.transactions
      .filter((t) => t.userId === actor.id && (!wallet || t.walletId === wallet.id))
      .slice(-150)
      .reverse();
    const fees = ws.feeLedger
      .filter((f) => f.userId === actor.id && (!wallet || f.walletId === wallet.id))
      .slice(-150)
      .reverse();
    const profits = ws.profitLedger
      .filter((p) => p.userId === actor.id && (!wallet || p.walletId === wallet.id))
      .slice(-150)
      .reverse();
    const recoveryEvents = ws.recoveryEvents
      .filter((r) => r.userId === actor.id && (!wallet || r.walletId === wallet.id))
      .slice(-50)
      .reverse();
    const auditEvents = ws.auditEvents
      .filter((e) => e.userId === actor.id && (!wallet || e.walletId === wallet.id || e.walletId === null))
      .slice(-150)
      .reverse();

    let summary: UserWalletDashboard['summary'] = null;
    if (wallet) {
      const solPriceUsd = this.priceLookup('SOL');
      const totalWalletValueUsd = Number(
        (
          wallet.balances.SOL * solPriceUsd +
          wallet.balances.USDC +
          wallet.balances.USDT +
          wallet.balances.WBTC * this.priceLookup('WBTC') +
          wallet.balances.WETH * this.priceLookup('WETH')
        ).toFixed(2)
      );
      const gasReserveUsd = wallet.minSolGasReserve * solPriceUsd;
      const availableTradingCapitalUsd = Number(
        Math.max(0, totalWalletValueUsd - wallet.lockedCollateralUsd - gasReserveUsd).toFixed(2)
      );
      const realizedProfitUsd = Number(
        profits.reduce((acc, p) => acc + p.netProfitUsd, 0).toFixed(2)
      );
      const tradingFeesUsd = Number(
        fees
          .filter((f) => f.feeType === 'TRADING_OPEN' || f.feeType === 'TRADING_CLOSE' || f.feeType === 'SWAP_ROUTE')
          .reduce((acc, f) => acc + f.usdValue, 0)
          .toFixed(4)
      );
      const borrowFeesUsd = Number(
        fees
          .filter((f) => f.feeType === 'BORROW')
          .reduce((acc, f) => acc + f.usdValue, 0)
          .toFixed(4)
      );
      const networkFeesSol = Number(
        fees
          .filter((f) => f.feeType === 'NETWORK_GAS' || f.feeType === 'PRIORITY_FEE' || f.feeType === 'RENT')
          .reduce((acc, f) => acc + f.amount, 0)
          .toFixed(9)
      );
      const networkFeesUsd = Number((networkFeesSol * solPriceUsd).toFixed(4));
      const unrealizedProfitUsd =
        activeNetwork === 'PAPER'
          ? Number(
              this.store
                .getState()
                .positions.filter((p) => p.status !== 'CLOSED' && p.mode === 'PAPER')
                .reduce((acc, p) => acc + p.unrealizedPnlUsd, 0)
                .toFixed(2)
            )
          : 0;
      const netProfitUsd = Number(
        (realizedProfitUsd + unrealizedProfitUsd - networkFeesUsd).toFixed(2)
      );

      summary = {
        solBalance: wallet.balances.SOL,
        usdcBalance: wallet.balances.USDC,
        usdtBalance: wallet.balances.USDT,
        wbtcBalance: wallet.balances.WBTC,
        wethBalance: wallet.balances.WETH,
        solPriceUsd,
        totalWalletValueUsd,
        availableTradingCapitalUsd,
        allocatedTradingCapitalUsd: wallet.allocatedTradingCapitalUsd ?? 0,
        lockedCollateralUsd: wallet.lockedCollateralUsd,
        realizedProfitUsd,
        unrealizedProfitUsd,
        tradingFeesUsd,
        borrowFeesUsd,
        networkFeesSol,
        networkFeesUsd,
        netProfitUsd,
        withdrawableByAsset: this.computeWithdrawableByAsset(wallet),
        autoReinvestProfits: wallet.autoReinvestProfits,
        platformFeeUsd: 0,
      };
    }

    const isPaper = activeNetwork === 'PAPER';
    return {
      user: {
        id: actor.id,
        username: actor.username,
        role: actor.role,
      },
      activeNetwork,
      providerHealth: this.getProviderHealth(),
      custodyDisclosure: {
        custodyModel: isPaper ? 'PAPER_SIMULATED' : 'SERVER_ENCRYPTED_CUSTODIAL_VAULT',
        pureSelfCustody: false,
        serverCanSignEncryptedKey: !isPaper,
        automatedTradingRestrictedFromWithdrawals: true,
        userRecoveryExportSupported: true,
        disclosureText: isPaper
          ? 'PAPER mode uses simulated balances and keys with zero real funds at risk.'
          : 'This native wallet uses server-controlled AES-256-GCM encrypted custody (protected by WALLET_MASTER_KEY / Google Cloud KMS) rather than pure browser-only self-custody. Automated trading keys are strictly isolated from withdrawal authority, and you retain full user-authenticated withdrawal and encrypted recovery export control.',
      },
      wallet,
      allNetworkWallets,
      networkStatus,
      policy,
      activeSession,
      gasReserve,
      summary,
      history: {
        deposits,
        withdrawals,
        transactions,
        fees,
        profits,
        recoveryEvents,
        auditEvents,
      },
    };
  }
}
