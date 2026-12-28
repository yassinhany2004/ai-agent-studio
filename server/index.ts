import { createApp } from './app';

// A single failed background query must not take the whole studio down.
process.on('unhandledRejection', (reason) => {
  // eslint-disable-next-line no-console
  console.error('[server] unhandled rejection:', reason instanceof Error ? reason.message : reason);
});

async function main(): Promise<void> {
  const services = await createApp();
  const { config, app, runner, db } = services;
  const server = app.listen(config.port, config.host, () => {
    // eslint-disable-next-line no-console
    console.log(`AI Agent Studio server listening on http://${config.host}:${config.port}`);
    // eslint-disable-next-line no-console
    console.log(`Data directory: ${config.dataDir}`);
    // eslint-disable-next-line no-console
    console.log(`Data store: ${db.storeLabel}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // eslint-disable-next-line no-console
    console.log(`\n[server] ${signal} received, shutting down...`);
    try {
      runner.shutdown();
    } catch {
      /* ignore */
    }
    const finish = async () => {
      try {
        await db.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    };
    server.close(() => {
      void finish();
    });
    setTimeout(() => {
      void finish();
    }, 8000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('[server] failed to start:', err);
  process.exit(1);
});
