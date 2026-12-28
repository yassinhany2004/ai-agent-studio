import { createApp } from './app';

function main(): void {
  const services = createApp();
  const { config, app, runner, db } = services;
  const server = app.listen(config.port, config.host, () => {
    // eslint-disable-next-line no-console
    console.log(`AI Agent Studio server listening on http://${config.host}:${config.port}`);
    // eslint-disable-next-line no-console
    console.log(`Data directory: ${config.dataDir}`);
  });

  const shutdown = (signal: string) => {
    // eslint-disable-next-line no-console
    console.log(`\n[server] ${signal} received, shutting down...`);
    try {
      runner.shutdown();
    } catch {
      /* ignore */
    }
    server.close(() => {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
