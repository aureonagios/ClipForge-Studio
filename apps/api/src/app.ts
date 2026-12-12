import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { ensureDirs } from './db/index.ts';
import { clipsRouter } from './routes/clips.ts';
import { healthRouter } from './routes/health.ts';
import { integrationsRouter } from './routes/integrations.ts';
import { jobsRouter } from './routes/jobs.ts';
import { publishRouter } from './routes/publish.ts';
import { sourcesRouter } from './routes/sources.ts';
import { devicesRouter } from './routes/devices.ts';

/** True when the Origin header points at the same host:port we serve on. */
function sameHost(origin: string, host: string | undefined): boolean {
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function createApp() {
  ensureDirs();
  const app = express();

  // CORS, handled explicitly so that same-origin requests always pass.
  //
  // The `cors` package's delegate form leaves the request hanging when the
  // origin is rejected, and it gives no clean way to compare the Origin
  // header with the request's own Host — which is exactly what the API
  // needs, because in production it serves the dashboard from its own
  // origin and the browser sends an Origin header on module-script fetches.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      const allowed =
        config.http.corsOrigins.includes('*') ||
        config.http.corsOrigins.includes(origin) ||
        sameHost(origin, req.headers.host);

      if (allowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        // Echo back whatever the browser is about to send, so a cross-origin
        // dashboard can carry the API key. Without this the preflight would
        // reject `X-Clipforge-Key` and the studio could never talk to an API
        // on another origin.
        const requested = req.headers['access-control-request-headers'];
        res.setHeader(
          'Access-Control-Allow-Headers',
          typeof requested === 'string' && requested.length > 0
            ? requested
            : 'Content-Type, Authorization, X-Clipforge-Key, X-Device-Token',
        );
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
        res.setHeader('Vary', 'Origin');
      }
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: config.http.bodyLimit }));
  app.use(express.urlencoded({ extended: true, limit: config.http.bodyLimit }));

  // Raw upload channel for the desktop / Android clients.
  app.use('/api/sources', sourcesRouter);
  app.use('/api/jobs', jobsRouter);
  app.use('/api/clips', clipsRouter);
  app.use('/api/publish', publishRouter);
  app.use('/api/integrations', integrationsRouter);
  app.use('/api/devices', devicesRouter);
  app.use('/api', healthRouter);

  // Rendered media.
  app.use(
    '/media',
    express.static(config.paths.media, {
      fallthrough: true,
      maxAge: '1h',
      setHeaders: (res) => res.setHeader('Accept-Ranges', 'bytes'),
    }),
  );

  // Serve the built dashboard from the same origin when it exists — this is
  // what the desktop and Android shells load.
  const dashboardDist = path.join(config.paths.repoRoot, 'apps/dashboard/dist');
  if (fs.existsSync(dashboardDist)) {
    app.use(express.static(dashboardDist));
    app.get(/^(?!\/api|\/media).*/, (_req, res) => {
      res.sendFile(path.join(dashboardDist, 'index.html'));
    });
  }

  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err.message });
  });

  return app;
}
