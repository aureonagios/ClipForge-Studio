import { Router } from 'express';
import { config } from '../config.ts';
import { listEngines } from '../engines/index.ts';
import { N8nIntegration } from '../integrations/n8n.ts';
import { PostizIntegration } from '../integrations/postiz.ts';

export const integrationsRouter = Router();

integrationsRouter.get('/', async (_req, res) => {
  const postiz = new PostizIntegration();
  const n8n = new N8nIntegration();
  const [p, n, engines] = await Promise.all([postiz.check(), n8n.check(), listEngines()]);

  res.json({
    integrations: [
      {
        ...p,
        // Never echo the secret back to the browser.
        detail: p.detail,
        configured: Boolean(config.postiz.agentApiKey || config.postiz.apiKey),
        url: config.postiz.url,
      },
      {
        ...n,
        configured: Boolean(config.n8n.apiKey || config.n8n.webhookUrl),
        url: config.n8n.url,
        hasWebhook: Boolean(config.n8n.webhookUrl),
      },
    ],
    engines,
  });
});

integrationsRouter.get('/n8n/workflows', async (_req, res) => {
  const n8n = new N8nIntegration();
  try {
    res.json({ items: await n8n.listWorkflows() });
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});
