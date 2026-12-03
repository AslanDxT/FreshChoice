import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { closePool, initPool } from './db/pool.js';
import { startJobs } from './jobs.js';
import { startEventListener } from './realtime/sse.js';
import { userCount } from './routes/setup.js';

async function main() {
  const config = loadConfig();
  if (process.env.MIGRATE_ON_START !== 'false') await migrate(config.DATABASE_URL, (m) => console.log(m));
  initPool(config.DATABASE_URL, config.DATABASE_POOL_MAX);
  const app = await buildApp(config);
  const stopListener = await startEventListener(config.DATABASE_URL, app.log);
  const stopJobs = startJobs(app.log);

  if ((await userCount()) === 0) {
    app.log.warn(
      config.SETUP_TOKEN
        ? 'No accounts exist yet. Open the app and complete the first-run setup with your SETUP_TOKEN.'
        : 'No accounts exist yet. Run the create-admin command (see docs/DEPLOYMENT.md) to create the first administrator.',
    );
  } else if (config.SETUP_TOKEN) {
    app.log.warn('SETUP_TOKEN is still set although setup is complete. Remove it from the environment.');
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    stopJobs();
    await app.close();
    await stopListener();
    await closePool();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
