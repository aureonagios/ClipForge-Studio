import { createApp } from './app.ts';
import { config } from './config.ts';
import { ensureDirs } from './db/index.ts';
import { createLogger } from './lib/logger.ts';

const log = createLogger('clipforge');

ensureDirs();

const app = createApp();

const server = app.listen(config.port, config.host, () => {
  log.info(`ClipForge Studio API listening on http://${config.host}:${config.port}`);
  log.info(`data directory: ${config.paths.data}`);
});

function shutdown(signal: string): void {
  log.info(`${signal} received — closing`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
