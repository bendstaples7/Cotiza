import { describe, it, expect, vi, afterEach } from 'vitest';

const { scan, open, keepAlive, officeKey, KEEPALIVE_CRON } = vi.hoisted(() => ({
  officeKey: vi.fn(async (): Promise<string | null> => null),
  scan: vi.fn(async () => {}),
  open: vi.fn(async () => {
    throw new Error('jobber down');
  }),
  keepAlive: vi.fn(async () => {}),
  KEEPALIVE_CRON: '*/30 * * * *',
}));

vi.mock('../../worker/src/services/invoice-inbox-scan.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../worker/src/services/invoice-inbox-scan.js')>()),
  runInvoiceInboxScan: scan,
}));
vi.mock('../../worker/src/services/jobber-integration.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../worker/src/services/jobber-integration.js')>()),
  openJobberIntegration: open,
}));
vi.mock('../../worker/src/scheduled/jobber-session-keepalive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../worker/src/scheduled/jobber-session-keepalive.js')>()),
  handleJobberSessionKeepAlive: keepAlive,
  JOBBER_SESSION_KEEPALIVE_CRON: KEEPALIVE_CRON,
}));

vi.mock('../../worker/src/routes/mailbox-connect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../worker/src/routes/mailbox-connect.js')>()),
  officeMailboxKey: officeKey,
}));

import worker from '../../worker/src/index.js';
import { INVOICE_INBOX_CRON } from '../../worker/src/services/invoice-inbox-scan.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('invoice inbox scheduled pass', () => {
  it('still runs the dry-run scan when the go-live Jobber setup throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = {};
    const env = {
      DB: db,
      R2_BUCKET: { list: vi.fn(async () => ({ objects: [], truncated: false })) },
      GMAIL_CLIENT_ID: 'id',
      GMAIL_CLIENT_SECRET: 'secret',
      GMAIL_REFRESH_TOKEN: 'refresh',
      INVOICE_INBOX_GO_LIVE: 'true',
    } as never;
    const waitUntil = vi.fn();
    await worker.scheduled({ cron: INVOICE_INBOX_CRON } as never, env, { waitUntil } as never);
    await Promise.all(waitUntil.mock.calls.map((call) => call[0]));
    expect(open).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith(expect.anything(), db);
  });

  it('runs every 4 hours on its own cron, not on the 30-minute keep-alive', async () => {
    const env = {
      DB: {},
      R2_BUCKET: { list: vi.fn(async () => ({ objects: [], truncated: false })) },
      GMAIL_CLIENT_ID: 'id',
      GMAIL_CLIENT_SECRET: 'secret',
      GMAIL_REFRESH_TOKEN: 'refresh',
    } as never;
    const waitUntil = vi.fn();
    await worker.scheduled({ cron: KEEPALIVE_CRON } as never, env, { waitUntil } as never);
    await Promise.all(waitUntil.mock.calls.map((call) => call[0]));
    expect(INVOICE_INBOX_CRON).toBe('0 */4 * * *');
    expect(scan).not.toHaveBeenCalled();
  });

  const run = async (extra: Record<string, string>) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = {
      DB: {},
      R2_BUCKET: { list: vi.fn(async () => ({ objects: [], truncated: false })) },
      GMAIL_CLIENT_ID: 'id',
      GMAIL_CLIENT_SECRET: 'secret',
      GMAIL_REFRESH_TOKEN: 'refresh',
      ...extra,
    } as never;
    const waitUntil = vi.fn();
    await worker.scheduled({ cron: INVOICE_INBOX_CRON } as never, env, { waitUntil } as never);
    await Promise.all(waitUntil.mock.calls.map((call) => call[0]));
  };

  it('scans one mailbox when only the first key is set', async () => {
    await run({});
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('scans the office mailbox too when it is connected, each with its own Gmail service', async () => {
    officeKey.mockResolvedValueOnce('office-refresh');
    await run({});
    expect(scan).toHaveBeenCalledTimes(2);
    const calls = scan.mock.calls as unknown as unknown[][];
    expect(calls[0][0]).not.toBe(calls[1][0]);
  });

  it('falls back to a dry run of every mailbox when the go-live Jobber setup throws', async () => {
    officeKey.mockResolvedValueOnce('office-refresh');
    await run({ INVOICE_INBOX_GO_LIVE: 'true' });
    expect(open).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(2);
    expect((scan.mock.calls as unknown as unknown[][]).every((call) => call.length === 2)).toBe(true);
  });
});
