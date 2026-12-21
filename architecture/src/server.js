import { pathToFileURL } from 'node:url';
import { resolve, isAbsolute } from 'node:path';
import { createPostgresSuperwomanRuntime } from './production-factory.js';

/** Production entrypoint. Platform integrations are injected by deployment. */
export async function startGmmBackend({ adapters, env = process.env, logger = (entry) => console.error(JSON.stringify(entry)) } = {}) {
  if (!adapters || typeof adapters !== 'object') throw new Error('GMM_HOST_ADAPTERS_REQUIRED');
  // settlementAccountId is intentionally not required: null until
  // provisioned, fail-closed at settlement time.
  const required = [
    'pool', 'railAdapter', 'recipientVerifier',
    'verifyStatusEvidence', 'resolveSourceAccount',
    'getReadiness', 'verifyMandate', 'verifySponsorApproval',
    'verifyInstitutionLink', 'limits', 'consent', 'webhookSecretProvider',
    'providerStatement', 'verifyStatement'
  ];
  const missing = required.filter(key => adapters[key] === undefined || adapters[key] === null);
  if (missing.length) throw new Error(`GMM_HOST_ADAPTERS_MISSING:${missing.join(',')}`);

  const runtime = createPostgresSuperwomanRuntime({ ...adapters, ownerId:env.GMM_OWNER_ID, ownerPasswordHash:env.GMM_OWNER_PASSWORD_HASH, inboundClearingAccountId:typeof adapters.verifyInboundEvidence === 'function' ? (env.GMM_INBOUND_CLEARING_ACCOUNT_ID?.trim() || adapters.inboundClearingAccountId) : undefined, verifyInboundEvidence:adapters.verifyInboundEvidence, logger });
  const port = Number(env.PORT || 10000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    await runtime.close();
    throw new Error('GMM_INVALID_PORT');
  }
  try {
    await new Promise((resolveListen, rejectListen) => {
      runtime.server.once('error', rejectListen);
      runtime.server.listen(port, '0.0.0.0', resolveListen);
    });
  } catch (error) {
    await runtime.close();
    throw error;
  }
  if (env.GMM_RECOVERY_WORKER_ENABLED === 'true') {
    const intervalMs = Number(env.GMM_RECOVERY_WORKER_INTERVAL_MS || 5000);
    runtime.recoveryWorker.start({ intervalMs });
  }
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    runtime.recoveryWorker.stop();
    await new Promise(resolveClose => runtime.server.close(() => resolveClose()));
    await runtime.close();
  };
  return Object.freeze({ ...runtime, port, close });
}

async function main() {
  const configuredPath = process.env.GMM_HOST_ADAPTER_MODULE;
  if (!configuredPath) throw new Error('GMM_HOST_ADAPTER_MODULE_REQUIRED');
  const absolutePath = isAbsolute(configuredPath) ? configuredPath : resolve(process.cwd(), configuredPath);
  const hostModule = await import(pathToFileURL(absolutePath).href);
  if (typeof hostModule.createGmmHostAdapters !== 'function') throw new Error('GMM_HOST_ADAPTER_FACTORY_REQUIRED');
  const adapters = await hostModule.createGmmHostAdapters({ env: process.env });
  const runtime = await startGmmBackend({ adapters });
  const shutdown = async () => { await runtime.close(); process.exitCode = 0; };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    process.stderr.write(`GMM_BACKEND_STARTUP_BLOCKED:${error?.message ?? 'UNKNOWN'}\n`);
    process.exitCode = 1;
  });
}
