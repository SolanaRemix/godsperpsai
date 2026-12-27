import 'dotenv/config';
import { AlertWebhookService } from './alerts.ts';
import { PostgresRepository } from './db.ts';
import { logStructured, validateEnvironment } from './env.ts';
import { detectGcpRuntimeMetadata, resolveWorkerRole } from './gcpKms.ts';
import { JupiterPerpsAdapter } from './jupiter.ts';
import { LiveMarketFeed } from './market.ts';
import { NetworkController } from './network.ts';
import { JupiterSmartMoneyProvider } from './smartMoney.ts';
import { DurableStore } from './store.ts';
import { AutopilotWorker } from './worker.ts';

/**
 * Standalone Headless Background Execution Worker (Zero Express / Vite / Browser Dependency).
 * Designed to run as an independent Node.js/TypeScript process or Cloud Run Worker container:
 *   npm run worker  (or `npx tsx server/workerMain.ts`)
 *
 * Responsibilities:
 * - Fail-closed PostgreSQL readiness check when REQUIRE_POSTGRES=true
 * - Hydrate persisted strategy, capital, sessions, positions, and idempotency keys on boot
 * - Acquire PostgreSQL distributed leader lease to avoid duplicate order execution
 * - Reconcile open positions and pending signatures against on-chain Jupiter Perps PDAs & API
 * - Safely resume autonomous state machine + periodic heartbeats/checkpoints
 * - Emit structured JSON telemetry to stdout and drain cleanly on SIGTERM / SIGINT
 */
export async function startHeadlessWorkerProcess(): Promise<{
  shutdown: (signal: string) => Promise<void>;
  worker: AutopilotWorker;
  store: DurableStore;
  db: PostgresRepository;
}> {
  const envReport = validateEnvironment();
  const configuredRole = resolveWorkerRole();
  const effectiveRole =
    configuredRole === 'API_SERVICE' ? 'EXECUTION_WORKER' : configuredRole;

  logStructured('info', 'headless_worker_booting', {
    nodeEnv: envReport.nodeEnv,
    configuredRole,
    effectiveRole,
    activeNetworkRequested: envReport.activeNetworkRequested,
    activeNetworkEffective: envReport.activeNetworkEffective,
    postgresConfigured: envReport.postgresConfigured,
    requirePostgres: envReport.requirePostgres,
    mainnetLock: true,
    headless: true,
  });

  for (const w of envReport.warnings) {
    logStructured('warn', 'headless_worker_env_notice', { message: w });
  }

  const store = new DurableStore();
  const db = new PostgresRepository();

  if (envReport.requirePostgres) {
    if (!db.isConfigured()) {
      logStructured('error', 'headless_worker_postgres_unconfigured', {
        nodeEnv: envReport.nodeEnv,
      });
      throw new Error(
        'REQUIRE_POSTGRES=true requires Cloud SQL / PostgreSQL credentials (refusing silent JSON WAL fallback).'
      );
    }
    const bootDbHealth = await db.checkHealth();
    if (!bootDbHealth.postgresConnected) {
      logStructured('error', 'headless_worker_postgres_unreachable', {
        error: bootDbHealth.error ?? 'Connection check failed',
      });
      throw new Error(
        bootDbHealth.error ?? 'REQUIRE_POSTGRES=true failed PostgreSQL readiness check on worker boot.'
      );
    }
  }

  const networkCtrl = new NetworkController(store);
  if (db.isConfigured()) {
    const checkpoint = await db.loadExecutionCheckpoint(networkCtrl.getActiveNetwork());
    store.hydrateFromCheckpoint(checkpoint);
    store.setAuditListener((event) => {
      void db.appendAuditMirror(event, networkCtrl.getActiveNetwork());
    });
  }

  const market = new LiveMarketFeed(store.getState().config.risk.maxPriceStaleMs);
  const jupiter = new JupiterPerpsAdapter();
  const alerts = new AlertWebhookService(store);
  const smartMoney = new JupiterSmartMoneyProvider();

  const worker = new AutopilotWorker(
    store,
    market,
    jupiter,
    undefined,
    alerts,
    smartMoney,
    {
      db,
      workerRole: effectiveRole,
      headlessMode: true,
      walletPubkeyResolver: (net) => networkCtrl.getWalletPubkeyForNetwork(net) || null,
    }
  );

  void detectGcpRuntimeMetadata().catch(() => {});

  // Always start market stream so execution & reconciliation have live mark prices
  market.startStream();
  smartMoney.startLoop();

  if (effectiveRole === 'RECONCILIATION_WORKER') {
    await worker.recoverAndResumeOnStartup();
    const reconTimer = setInterval(() => {
      void worker
        .reconcileWithJupiterOnChain('INTERVAL')
        .then(() => worker.persistCheckpointAndHeartbeat('HEARTBEAT'))
        .catch((err) => {
          logStructured('error', 'reconciliation_worker_interval_error', {
            error: err instanceof Error ? err.message : 'unknown',
          });
        });
    }, 60_000);
    reconTimer.unref?.();
  } else {
    worker.startLoop();
  }

  // Non-blocking Devnet program check
  void jupiter
    .checkRpcHealth('DEVNET')
    .then((res) => {
      networkCtrl.setDevnetProgramExecutable(res.programAccountExists);
    })
    .catch(() => {});

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logStructured('info', 'headless_worker_shutdown_started', {
      signal,
      workerId: store.getState().worker.workerId,
      effectiveRole,
    });
    await worker.stopLoopAndDrain(7_000);
    market.stopStream();
    smartMoney.stopLoop();
    await db.close();
    logStructured('info', 'headless_worker_shutdown_complete', {
      signal,
      workerId: store.getState().worker.workerId,
    });
  };

  return { shutdown, worker, store, db };
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]?.endsWith('workerMain.ts'));

if (isEntrypoint) {
  startHeadlessWorkerProcess()
    .then(({ shutdown }) => {
      const handleSignal = (sig: string) => {
        void shutdown(sig)
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
      process.on('SIGTERM', () => handleSignal('SIGTERM'));
      process.on('SIGINT', () => handleSignal('SIGINT'));
      process.on('unhandledRejection', (reason) => {
        logStructured('error', 'headless_worker_unhandled_rejection', {
          reason: reason instanceof Error ? reason.message : String(reason),
        });
      });
      process.on('uncaughtException', (err) => {
        logStructured('error', 'headless_worker_uncaught_exception', {
          message: err.message,
        });
        void shutdown('UNCAUGHT_EXCEPTION').finally(() => process.exit(1));
      });
    })
    .catch((err) => {
      logStructured('error', 'headless_worker_fatal_boot', {
        message: err instanceof Error ? err.message : 'Unknown worker boot error',
      });
      process.exit(1);
    });
}
