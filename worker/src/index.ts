import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import type { Bindings } from './bindings.js';
import { buildHealthReport } from './health-status.js';
import { runPipelineProbes } from './services/pipeline-probes.js';
import { errorHandler } from './middleware/error-handler.js';
import { handleImageQueue } from './queue/image-consumer.js';
import type { ImageJobMessage } from './queue/image-consumer.js';
import { handleScheduledSync } from './scheduled/corpus-sync.js';
import { handleJobberSessionKeepAlive, JOBBER_SESSION_KEEPALIVE_CRON } from './scheduled/jobber-session-keepalive.js';
import { EmailContextService } from './services/email-context-service.js';
import { INVOICE_INBOX_CRON, runInvoiceInboxScan } from './services/invoice-inbox-scan.js';
import invoiceInboxRoutes from './routes/invoice-inbox.js';
import authRoutes from './routes/auth.js';
import mediaRoutes from './routes/media.js';
import postRoutes from './routes/posts.js';
import channelRoutes from './routes/channels.js';
import contentRoutes from './routes/content.js';
import settingsRoutes from './routes/settings.js';
import activityLogRoutes from './routes/activity-log.js';
import contentIdeasRoutes from './routes/content-ideas.js';
import quoteRoutes from './routes/quotes.js';
import webhookRoutes from './routes/webhooks.js';
import jobberAuthRoutes from './routes/jobber-auth.js';
import systemsRoutes from './routes/systems.js';
import dashboardRoutes from './routes/dashboard.js';
import reviewRoutes from './routes/reviews.js';
import mediaServeRoutes from './routes/media-serve.js';
import assistantReceiptRoutes, { sweepExpiredReceipts } from './routes/assistant-receipt.js';
import reportRoutes from './routes/reports.js';
import opsAssistantRoutes from './routes/ops-assistant.js';
import leadRoutes from './routes/leads.js';
import mailboxConnectRoutes, { officeMailboxKey } from './routes/mailbox-connect.js';

const app = new Hono<{ Bindings: Bindings }>();

// Public R2 media delivery (must be before CORS body limits — img tags cannot auth)
app.route('/', mediaServeRoutes);
app.route('/', assistantReceiptRoutes);

// Webhook routes — no CORS or auth, verified via HMAC signature
app.route('/api/webhooks', webhookRoutes);

// CORS – allow the Pages frontend to call the Worker API
app.use('*', cors({
  origin: [
    'https://cotiza-e4h.pages.dev',
    'http://localhost:5173',
    'http://192.168.0.31:5173',
    'https://chatgpt.com',
    'https://chat.openai.com',
  ],
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Accept'],
}));

// Default 10 MB body size limit for non-upload routes
app.use('*', bodyLimit({ maxSize: 10 * 1024 * 1024 }));

// Override with 50 MB limit for media upload endpoints
app.use('/api/media/*', bodyLimit({ maxSize: 50 * 1024 * 1024 }));

// Health check — validates critical environment bindings and DB connectivity
app.get('/health', async (c) => {
  let dbOk = false;
  try {
    const result = await c.env.DB.prepare('SELECT COUNT(*) as count FROM rule_groups').first() as { count: number } | null;
    dbOk = Boolean(result);
  } catch (err) {
    console.warn(`[health] DB check failed: ${err instanceof Error ? err.message : 'unknown'}`);
  }

  const report = buildHealthReport(c.env, dbOk);

  if (report.missingEnv.length > 0) {
    console.warn(`[health] Missing env vars: ${report.missingEnv.join(', ')}`);
  }
  if (report.status !== 'ok') {
    console.warn(`[health] ${JSON.stringify(report.checks)}`);
  }

  return c.json({
    status: report.status,
    checks: report.checks,
    ...(report.missingEnv.length > 0 ? { missingEnv: report.missingEnv } : {}),
    ...(report.optionalMissingEnv.length > 0 ? { optionalMissingEnv: report.optionalMissingEnv } : {}),
  });
});

/**
 * GET /health/pipelines
 * Deep, READ-ONLY connectivity probes for the external pipelines (OpenAI image
 * model access, GitHub cookie-refresh workflow, Instagram Graph account). These
 * make outbound calls, so the route is guarded by HEALTHCHECK_KEY and intended
 * for the post-deploy CI smoke test. Returns 503 when the key is unset
 * (skipped), 401 on a bad key, 200 when all probes pass, 503 when any fails.
 */
app.get('/health/pipelines', async (c) => {
  const expected = (c.env.HEALTHCHECK_KEY || '').trim();
  if (!expected) {
    return c.json({ status: 'skipped', reason: 'HEALTHCHECK_KEY is not configured on this worker.' }, 503);
  }
  const provided = (c.req.header('X-Health-Key') || '').trim();
  if (provided !== expected) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const checks = await runPipelineProbes(c.env, c.req.url);
  const ok = Object.values(checks).every((probe) => probe.ok);
  return c.json({ status: ok ? 'ok' : 'error', checks }, ok ? 200 : 503);
});

/**
 * POST /api/admin/backfill-deathclock
 * One-shot endpoint to backfill deathclock metrics for pre-existing requests.
 *
 * Protected by a secret key passed in the `Authorization: Bearer <key>` header.
 * The key must match the `BACKFILL_SECRET_KEY` env var.
 *
 * Response:
 *   { success: true, summary: { totalRequests, markedRequests, noDataDrafts, unchangedDrafts, sentDrafts, errors } }
 */
app.post('/api/admin/backfill-deathclock', async (c) => {
  const authHeader = c.req.header('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

  if (!token || token !== c.env.BACKFILL_SECRET_KEY) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const { runBackfill } = await import('./scripts/backfill-deathclock.js');
  try {
    const summary = await runBackfill(c.env.DB);
    return c.json({ success: true, summary });
  } catch (err) {
    console.error(`[backfill] Failed: ${err instanceof Error ? err.message : String(err)}`);
    return c.json({ success: false, error: 'Backfill failed. See server logs.' }, 500);
  }
});

/**
 * GET /api/admin/dev-secrets/gmail
 * Export Gmail OAuth credentials for local .dev.vars setup.
 * Protected by Authorization: Bearer <DEV_SECRETS_KEY> — a dedicated secret,
 * not CLOUDFLARE_API_TOKEN. Route returns 404 when DEV_SECRETS_KEY is unset.
 */
app.get('/api/admin/dev-secrets/gmail', async (c) => {
  const expected = (c.env.DEV_SECRETS_KEY || '').trim();
  if (!expected) {
    return c.json({ error: 'Not found' }, 404);
  }

  const authHeader = c.req.header('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';

  if (!token || token !== expected) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN } = c.env;
  if (!GMAIL_CLIENT_ID?.trim() || !GMAIL_CLIENT_SECRET?.trim() || !GMAIL_REFRESH_TOKEN?.trim()) {
    return c.json({ error: 'Gmail secrets not configured on this worker' }, 404);
  }

  return c.json({
    GMAIL_CLIENT_ID,
    GMAIL_CLIENT_SECRET,
    GMAIL_REFRESH_TOKEN,
  }, 200, {
    'Cache-Control': 'no-store',
  });
});

// Assistant MCP + its own OAuth. Jobber credentials stay on the server.
app.route('/', opsAssistantRoutes);

// API routes
app.route('/api/reports', reportRoutes);
app.route('/api/auth', authRoutes);
// Public, so it stays above the '/api' routes: their sign-in check would answer it with 401.
app.route('/api/mailbox', mailboxConnectRoutes);
app.route('/api/media', mediaRoutes);
app.route('/api/posts', postRoutes);
app.route('/api/channels', channelRoutes);
app.route('/api', contentRoutes);
app.route('/api', settingsRoutes);
app.route('/api/activity-log', activityLogRoutes);
app.route('/api/content-ideas', contentIdeasRoutes);
app.route('/api/quotes', quoteRoutes);
app.route('/api/leads', leadRoutes);
app.route('/api/jobber-auth', jobberAuthRoutes);
app.route('/api/systems', systemsRoutes);
app.route('/api', reviewRoutes);
app.route('/api/dashboard', dashboardRoutes);
app.route('/api/invoice-inbox', invoiceInboxRoutes);

// Error handler (must be registered after routes)
app.onError(errorHandler);

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<ImageJobMessage>, env: Bindings): Promise<void> {
    await handleImageQueue(batch, env);
  },
  async scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(sweepExpiredReceipts(env.R2_BUCKET));
    // Invoice inbox (card fae9e3e9): logs vendor invoices as Jobber expenses; dry-run only if INVOICE_INBOX_GO_LIVE is not 'true'.
    if (
      event.cron === INVOICE_INBOX_CRON &&
      env.GMAIL_CLIENT_ID?.trim() &&
      env.GMAIL_CLIENT_SECRET?.trim() &&
      env.GMAIL_REFRESH_TOKEN?.trim()
    ) {
      // One scan per mailbox key: vendor invoices and Home Depot receipts arrive in
      // different mailboxes (card f9e131f8 T10). One after another, so Jobber is never asked twice at once.
      const mailboxes = async () => [env.GMAIL_REFRESH_TOKEN, await officeMailboxKey(env)]
        .filter((token): token is string => Boolean(token?.trim()))
        .map((token) => new EmailContextService(env.GMAIL_CLIENT_ID, env.GMAIL_CLIENT_SECRET, token));
      const dryRun = async () => {
        for (const service of await mailboxes()) await runInvoiceInboxScan(service, env.DB);
      };
      if (env.INVOICE_INBOX_GO_LIVE === 'true') {
        ctx.waitUntil((async () => {
          let live: Parameters<typeof runInvoiceInboxScan>[2];
          try {
            const { openJobberIntegration } = await import('./services/jobber-integration.js');
            const { jobberIntegration } = await openJobberIntegration(env.DB, env);
            live = {
              jobber: jobberIntegration,
              target: {
                bucket: env.R2_BUCKET,
                origin: env.INVOICE_INBOX_ORIGIN || 'https://social-media-cross-poster.chicago-reno.workers.dev',
              },
              userId: 'invoice-inbox',
              // Home Depot logging stays dry-run until HOME_DEPOT_GO_LIVE is 'true' (card f9e131f8 T5).
              homeDepotGoLive: (env as unknown as { HOME_DEPOT_GO_LIVE?: string }).HOME_DEPOT_GO_LIVE === 'true',
            };
          } catch (err) {
            console.error('[invoice-inbox] go-live setup failed, staying dry-run', err);
            await dryRun();
            return;
          }
          for (const service of await mailboxes()) await runInvoiceInboxScan(service, env.DB, live);
        })());
      } else {
        ctx.waitUntil(dryRun());
      }
    }
    if (event.cron === JOBBER_SESSION_KEEPALIVE_CRON) {
      await handleJobberSessionKeepAlive(env);
      return;
    }
    if (event.cron === INVOICE_INBOX_CRON) return; // never the daily corpus sync
    await handleScheduledSync(env, ctx);
  },
};
