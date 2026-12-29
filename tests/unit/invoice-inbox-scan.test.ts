import { describe, it, expect, vi } from 'vitest';
import {
  classifyInvoiceMessage,
  draftFromMessage,
  invoiceDedupeKey,
  scanInvoiceInbox,
  runInvoiceInboxScan,
  matchHomeDepotJobs,
  type GmailInvoiceMessage,
} from '../../worker/src/services/invoice-inbox-scan.js';
import { EmailContextService, squareInvoiceLink } from '../../worker/src/services/email-context-service.js';
import { EXPENSE_CREATE_QUERIES, logExpense } from '../../worker/src/services/jobber-expense-create.js';

function msg(over: Partial<GmailInvoiceMessage> = {}): GmailInvoiceMessage {
  return {
    id: 'm1',
    threadId: 't1',
    from: '20four7VA <billing@20four7va.com>',
    subject: 'Invoice #5511-R-0024',
    bodyText: 'Amount due $216.20 on 2026-10-29',
    attachmentNames: ['5511-R-0024.pdf'],
    ...over,
  };
}

interface DbRow {
  message_id: string;
  dedupe_key: string;
  vendor?: string | null;
  invoice_number?: string | null;
  amount?: number | null;
  expense_date?: string | null;
  job_name?: string | null;
  status?: string;
  reason?: string | null;
  jobber_expense_id?: string | null;
  jobber_job_id?: string | null;
}

/** In-memory stand-in for the invoice_inbox_items table. */
function db() {
  const rows: DbRow[] = [];
  return {
    rows,
    prepare: (sql: string) => ({
      bind: (...args: Array<string | number | null>) => ({
        first: async () => {
          if (sql.includes('SELECT 1')) {
            return rows.some((row) => row.dedupe_key === args[0] && row.message_id !== args[1]) ? { 1: 1 } : null;
          }
          if (sql.includes('WHERE message_id')) {
            return rows.find((row) => row.message_id === args[0]) ?? null;
          }
          return null;
        },
        run: async () => {
          if (sql.includes('UPDATE')) {
            const row = rows.find((item) => item.message_id === args[3]);
            if (row) {
              row.status = String(args[0]);
              row.reason = args[1] as string | null;
              if (sql.includes('jobber_job_id')) row.jobber_job_id = args[2] as string | null;
              else row.jobber_expense_id = args[2] as string | null;
            }
            return { success: true };
          }
          const messageId = String(args[0]);
          if (!rows.some((row) => row.message_id === messageId)) {
            rows.push({
              message_id: messageId,
              dedupe_key: String(args[7]),
              vendor: args[2] as string | null,
              invoice_number: args[3] as string | null,
              amount: args[4] as number | null,
              expense_date: args[5] as string | null,
              job_name: args[10] as string | null,
              status: String(args[8]),
              reason: args[9] as string | null,
              jobber_expense_id: null,
            });
          }
          return { success: true };
        },
      }),
    }),
  };
}

const SQUARE_LINK = 'https://a.squareupmessaging.com/CL0/https%3A%2F%2Fsquareup.com%2Finvoices%2F1/1/0101';

function jobber(
  pages: Array<Array<Record<string, unknown>>> = [],
  jobs: Array<Record<string, unknown>> = [],
  jobPages?: Array<Array<Record<string, unknown>>>,
) {
  let call = 0;
  let jobCall = 0;
  return {
    graphqlRequest: vi.fn(async (query: string) => {
      if (query.includes('jobs(')) {
        if (!jobPages) return { jobs: { edges: jobs.map((node) => ({ node })), pageInfo: { hasNextPage: false, endCursor: null } } };
        const edges = (jobPages[jobCall] ?? []).map((node) => ({ node }));
        const hasNextPage = jobCall < jobPages.length;
        const pageInfo = { hasNextPage, endCursor: hasNextPage ? `jcursor-${jobCall}` : null };
        jobCall++;
        return { jobs: { edges, pageInfo } };
      }
      const edges = (pages[call] ?? []).map((node) => ({ node }));
      const hasNextPage = call < pages.length;
      const pageInfo = { hasNextPage, endCursor: hasNextPage ? `cursor-${call}` : null };
      call++;
      return { expenses: { edges, pageInfo } };
    }),
  };
}

function liveDeps(over: { log?: unknown; jobber?: ReturnType<typeof jobber>; homeDepotGoLive?: boolean } = {}) {
  return {
    jobber: (over.jobber ?? jobber()) as never,
    target: { bucket: {} as never, origin: 'https://cotiza.test' },
    userId: 'invoice-inbox',
    log: (over.log ?? vi.fn()) as never,
    ...(over.homeDepotGoLive === undefined ? {} : { homeDepotGoLive: over.homeDepotGoLive }),
  };
}

describe('invoice inbox scan', () => {
  it('treats a 20four7VA message with a PDF and #5511-R-0024 as an invoice', () => {
    expect(classifyInvoiceMessage(msg())).toBe(true);
    expect(
      classifyInvoiceMessage(
        msg({ from: 'Bob <bob@example.com>', subject: 'Lunch next week', bodyText: 'noon?', attachmentNames: [] }),
      ),
    ).toBe(false);
    expect(classifyInvoiceMessage(msg({ attachmentNames: ['5511-R-0024.png'] }))).toBe(false);
  });

  it('treats a Square "You paid an invoice" email with no attachment as would_log', () => {
    const square = msg({
      from: '20four7VA <messenger@messaging.squareup.com>',
      subject: 'You paid an invoice! (#5511-R-0025)',
      bodyText: 'You have paid invoice #5511-R-0025 from 20four7VA for $216.20.',
      snippet: 'Charged to Visa 0391 on file on November 5, 2026',
      attachmentNames: [],
    });
    expect(classifyInvoiceMessage(square)).toBe(true);
    const draft = draftFromMessage(square);
    expect([
      draft.vendor,
      draft.invoiceNumber,
      draft.amount,
      draft.expenseDate,
      draft.attachmentName,
      draft.status,
    ]).toEqual(['20four7VA', '5511-R-0025', 216.2, '2026-11-05', null, 'would_log']);
  });

  it('does not classify a lookalike sender whose display name contains the Square domain', () => {
    expect(
      classifyInvoiceMessage(
        msg({
          from: '"messaging.squareup.com" <x@evil.test>',
          subject: 'You paid an invoice! (#5511-R-0027)',
          bodyText: 'You have paid invoice #5511-R-0027 for $10.00.',
          attachmentNames: [],
        }),
      ),
    ).toBe(false);
  });

  it('classifies a Home Depot e-receipt with no PDF', () => {
    expect(
      classifyInvoiceMessage(
        msg({
          from: 'Home Depot <HomeDepot@email.homedepot.com>',
          subject: 'Your Home Depot receipt for order #W12345678',
          bodyText: 'Order Total $143.27',
          attachmentNames: [],
        }),
      ),
    ).toBe(true);
    expect(
      classifyInvoiceMessage(
        msg({ from: 'Home Depot <HomeDepot@email.homedepot.com>', subject: 'Save big this week', bodyText: 'Deals inside', attachmentNames: [] }),
      ),
    ).toBe(false);
    expect(
      classifyInvoiceMessage(
        msg({ from: 'Home Depot <HomeDepot@email.homedepot.com>', subject: 'Black Friday deals', bodyText: 'Order now and save', attachmentNames: [] }),
      ),
    ).toBe(false);
  });

  it('does not classify Square mail without a paid statement in the body or snippet', () => {
    expect(
      classifyInvoiceMessage(
        msg({
          from: '20four7VA <messenger@messaging.squareup.com>',
          subject: 'You paid an invoice! (#5511-R-0028)',
          bodyText: 'Your invoice #5511-R-0028 is overdue. Amount due $10.00.',
          snippet: 'This invoice is now past due',
          attachmentNames: [],
        }),
      ),
    ).toBe(false);
  });

  it('leaves the expense date uncertain when the named date is impossible', () => {
    const draft = draftFromMessage(msg({ bodyText: 'Amount due $216.20 on February 30, 2026' }));
    expect(draft.expenseDate).toBeNull();
  });
  it('leaves the expense date uncertain when the ISO date is impossible', () => {
    const draft = draftFromMessage(msg({ bodyText: 'Amount due $216.20 on 2026-02-30' }));
    expect(draft.expenseDate).toBeNull();
  });

  it('classifies Square receipt wording (Invoice Paid / Total Paid) as paid', () => {
    expect(
      classifyInvoiceMessage(
        msg({
          from: '20four7VA <messenger@messaging.squareup.com>',
          subject: 'You paid an invoice! (#5511-R-0026)',
          bodyText: 'Invoice Paid $216.20 Total Paid $216.20 Paid with Visa 0391',
          attachmentNames: [],
        }),
      ),
    ).toBe(true);
  });

  it('drafts would_log fields and falls back to vendor|amount|date for the dedupe key', () => {
    const draft = draftFromMessage(msg());
    expect([draft.status, draft.invoiceNumber, draft.amount, draft.expenseDate]).toEqual([
      'would_log',
      '5511-R-0024',
      216.2,
      '2026-10-29',
    ]);
    expect(draftFromMessage(msg({ bodyText: 'Due on 2026-10-29' })).status).toBe('uncertain');
    expect(invoiceDedupeKey('ACME', null, 216.2, '2026-10-29')).toBe('acme|21620|2026-10-29');
    expect(invoiceDedupeKey(null, '5511-R-0024', 216.2, '2026-10-29')).toBeNull();
  });

  it('prefers a labelled total and reports uncertainty when no unambiguous total exists', () => {
    const subtotalAndTotal = draftFromMessage(
      msg({ bodyText: 'Subtotal: $200.00\nTotal: $216.20 due on 2026-10-29' }),
    );
    expect([subtotalAndTotal.status, subtotalAndTotal.amount]).toEqual(['would_log', 216.2]);
    const conflicting = draftFromMessage(
      msg({ bodyText: 'Total: $100.00\nAmount Due: $120.00 on 2026-10-29' }),
    );
    expect([conflicting.status, conflicting.amount, conflicting.reason]).toEqual([
      'uncertain',
      null,
      'no unambiguous total',
    ]);
    const unlabelled = draftFromMessage(msg({ bodyText: 'Please pay $99.00 on 2026-10-29' }));
    expect([unlabelled.status, unlabelled.amount, unlabelled.reason]).toEqual([
      'uncertain',
      null,
      'no unambiguous total',
    ]);
  });

  it('records one row per invoice and marks a repeat dedupe key skipped', async () => {
    const store = db();
    const result = await scanInvoiceInbox({
      messages: [
        msg(),
        msg({
          id: 'm2',
          from: 'Other <other@example.com>',
          subject: 'Team offsite',
          bodyText: 'See you there',
          attachmentNames: [],
        }),
        msg({ id: 'm3' }),
      ],
      db: store as unknown as D1Database,
    });
    expect(result).toEqual({ scanned: 3, wouldLog: 1, uncertain: 0, skipped: 1 });
    expect(store.rows.map((row) => row.message_id)).toEqual(['m1', 'm3']);
  });

  it('re-running over the same messages adds no duplicate rows', async () => {
    const store = db();
    const messages = [
      msg(),
      msg({
        id: 'm2',
        from: 'Other <other@example.com>',
        subject: 'Team offsite',
        bodyText: 'See you there',
        attachmentNames: [],
      }),
    ];
    const first = await scanInvoiceInbox({ messages, db: store as unknown as D1Database });
    const second = await scanInvoiceInbox({ messages, db: store as unknown as D1Database });
    expect(first).toEqual({ scanned: 2, wouldLog: 1, uncertain: 0, skipped: 0 });
    expect(second).toEqual(first);
    expect(store.rows.map((row) => row.message_id)).toEqual(['m1']);
  });

  it('logs scan failed and records nothing when the Gmail read fails', async () => {
    const errors: unknown[][] = [];
    const logs: unknown[][] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ access_token: 'tok', expires_in: 3600, token_type: 'Bearer' }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ emailAddress: 'ben@gmail.com' }) })
        .mockResolvedValueOnce({ ok: false, json: () => Promise.resolve({}) }),
    );
    const store = db();
    await runInvoiceInboxScan(new EmailContextService('id', 'secret', 'refresh'), store as unknown as D1Database);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    expect(store.rows).toEqual([]);
    expect(logs).toEqual([]);
    expect(errors).toEqual([['[invoice-inbox] scan failed', expect.any(Error)]]);
  });

  it('swallows a mailbox that throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      runInvoiceInboxScan(
        {
          fetchInvoiceMessages: () => Promise.reject(new Error('Gmail down')),
          fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
        },
        db() as unknown as D1Database,
      ),
    ).resolves.toBeUndefined();
    vi.restoreAllMocks();
  });

  it('logs the mailbox the scan reads, after the profile call', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.join(' '));
    });
    const order: string[] = [];
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => {
          order.push('profile');
          return Promise.resolve('ben@gmail.com');
        },
        fetchInvoiceMessages: () => {
          order.push('messages');
          return Promise.resolve([msg()]);
        },
      },
      db() as unknown as D1Database,
    );
    vi.restoreAllMocks();
    expect(order).toEqual(['profile', 'messages']);
    expect(lines).toEqual([
      '[invoice-inbox] dry-run scanned=1 would_log=1 uncertain=0 skipped=0 mailbox=ben@gmail.com',
    ]);
  });

  it('go-live off leaves the would_log row alone and never calls Jobber', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const j = jobber();
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
        fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]),
      },
      store as unknown as D1Database,
      liveDeps({ jobber: j, log: vi.fn() }),
      false,
    );
    vi.restoreAllMocks();
    expect(j.graphqlRequest).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'would_log', jobber_expense_id: null });
  });

  it('finds a hand-entered expense on a later expenses page', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const j = jobber([
      [{ id: 'exp-other', title: 'Unrelated', total: 10, date: '2026-10-29T12:00:00Z' }],
      [{ id: 'exp-late', title: 'Garlien Weekly 20Four7 VA', total: 216.2, date: '2026-10-29T12:00:00Z' }],
    ]);
    const log = vi.fn();
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
        fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]),
      },
      store as unknown as D1Database,
      liveDeps({ log, jobber: j }),
    );
    expect(j.graphqlRequest).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'skipped', jobber_expense_id: 'exp-late' });
    vi.restoreAllMocks();
  });

  it('marks the row uncertain when the expenses pages are unfinished', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const j = jobber(Array.from({ length: 10 }, () => []));
    const log = vi.fn();
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
        fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]),
      },
      store as unknown as D1Database,
      liveDeps({ log, jobber: j }),
    );
    expect(j.graphqlRequest).toHaveBeenCalledTimes(10);
    expect(log).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'existing-expense check incomplete' });
    vi.restoreAllMocks();
  });

  it('matches a prior-day expense by calendar day', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const j = jobber([[{ id: 'exp-prior', title: 'Garlien Weekly 20Four7 VA', total: 216.2, date: '2026-10-28T00:00:00Z' }]]);
    const log = vi.fn();
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
        fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]),
      },
      store as unknown as D1Database,
      liveDeps({ log, jobber: j }),
    );
    vi.restoreAllMocks();
    expect(log).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'skipped', jobber_expense_id: 'exp-prior' });
  });

  it('marks the row uncertain when log throws and continues', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn()
      .mockRejectedValueOnce(new Error('jobber exploded'))
      .mockResolvedValueOnce({ outcome: 'created' as const, expenseId: 'exp-2', verified: true });
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
        fetchInvoiceMessages: () => Promise.resolve([
          msg({ id: 'm1', receiptUrl: SQUARE_LINK }),
          msg({ id: 'm2', subject: 'Invoice #5511-R-0025', receiptUrl: SQUARE_LINK }),
        ]),
      },
      store as unknown as D1Database,
      liveDeps({ log }),
    );
    vi.restoreAllMocks();
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'jobber exploded' });
    expect(store.rows[1]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-2' });
  });

  it('marks a hand-entered Jobber expense skipped instead of creating a duplicate', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const j = jobber([[{ id: 'exp-old', title: 'Garlien Weekly 20Four7 VA', total: 216.2, date: '2026-10-30T12:00:00Z' }]]);
    const log = vi.fn();
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
        fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]),
      },
      store as unknown as D1Database,
      liveDeps({ log, jobber: j }),
    );
    vi.restoreAllMocks();
    expect(log).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'skipped', jobber_expense_id: 'exp-old' });
  });

  it('logs a new invoice with one logExpense call and records the expense id', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn(async (..._args: unknown[]) => ({ outcome: 'created' as const, expenseId: 'exp-new', verified: true }));
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
        fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]),
      },
      store as unknown as D1Database,
      liveDeps({ log }),
    );
    expect(log).toHaveBeenCalledTimes(1);
    const args = log.mock.calls[0][4] as { sourceKey: string; description: string; total: number };
    expect(args.sourceKey).toBe('20four7va|5511-r-0024');
    expect(args.description).toContain('5511-R-0024');
    expect(args.total).toBe(216.2);
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-new' });
    vi.restoreAllMocks();
  });

  it('marks the row uncertain on an unknown Jobber reply and never retries', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn(async () => ({ outcome: 'unknown' as const, message: 'Jobber did not confirm the expense' }));
    const deps = liveDeps({ log });
    const service = {
      fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
      fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]),
    };
    await runInvoiceInboxScan(service, store as unknown as D1Database, deps);
    await runInvoiceInboxScan(service, store as unknown as D1Database, deps);
    expect(log).toHaveBeenCalledTimes(1);
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'Jobber did not confirm the expense' });
    vi.restoreAllMocks();
  });

  it('marks the row uncertain and does not log when the vendor needle is empty', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn();
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
        fetchInvoiceMessages: () => Promise.resolve([msg({ from: '& <billing@20four7va.com>', receiptUrl: SQUARE_LINK })]),
      },
      store as unknown as D1Database,
      liveDeps({ log }),
    );
    vi.restoreAllMocks();
    expect(log).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'existing-expense check incomplete' });
  });

  it("maps 'receipt is not a PDF' from failure.detail, not the message", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn(async () => ({ outcome: 'failed' as const, failure: { code: 'receipt_unavailable', message: 'the receipt could not be read', detail: 'not_a_pdf' } }));
    await runInvoiceInboxScan({ fetchMailboxAddress: () => Promise.resolve('b@x.com'), fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]) }, store as unknown as D1Database, liveDeps({ log }));
    vi.restoreAllMocks();
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'receipt is not a PDF' });
  });
  it('adds the Cotiza/Logged label after a live log', async () => {
    const store = db();
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-new', verified: true }));
    const addLabel = vi.fn(async () => ({ ok: true } as const));
    await runInvoiceInboxScan({ fetchMailboxAddress: () => Promise.resolve('b@x.com'), fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]), addLabel }, store as unknown as D1Database, liveDeps({ log }));
    expect(addLabel).toHaveBeenCalledWith('m1', 'Cotiza/Logged');
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-new', reason: null });
  });
  it('keeps the row logged with a note when the label scope is missing', async () => {
    const store = db();
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-new', verified: true }));
    const addLabel = vi.fn(async () => ({ ok: false, reason: 'needs gmail.modify' } as const));
    await runInvoiceInboxScan({ fetchMailboxAddress: () => Promise.resolve('b@x.com'), fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]), addLabel }, store as unknown as D1Database, liveDeps({ log }));
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-new', reason: 'label skipped: needs gmail.modify' });
  });
  it('labels the logged message through a this-using addLabel without throwing', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-new', verified: true }));
    const seen: string[][] = [];
    class LabelingService {
      tag = 'Cotiza/Logged';
      async fetchMailboxAddress() {
        return 'b@x.com';
      }
      async fetchInvoiceMessages() {
        return [msg({ receiptUrl: SQUARE_LINK })];
      }
      async addLabel(id: string, name: string) {
        seen.push([id, name, this.tag]);
        return { ok: true } as const;
      }
    }
    await runInvoiceInboxScan(new LabelingService(), store as unknown as D1Database, liveDeps({ log }));
    expect(errors).not.toHaveBeenCalled();
    expect(seen).toEqual([['m1', 'Cotiza/Logged', 'Cotiza/Logged']]);
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-new' });
    vi.restoreAllMocks();
  });
  it('keeps a caller-supplied live.label instead of the service addLabel', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-new', verified: true }));
    const callerLabel = vi.fn(async () => ({ ok: true } as const));
    const addLabel = vi.fn(async () => ({ ok: true } as const));
    await runInvoiceInboxScan(
      { fetchMailboxAddress: () => Promise.resolve('b@x.com'), fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]), addLabel },
      store as unknown as D1Database,
      { ...liveDeps({ log }), label: callerLabel },
    );
    expect(callerLabel).toHaveBeenCalledWith('m1');
    expect(addLabel).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-new', reason: null });
    vi.restoreAllMocks();
  });
});

describe('Square receipt link (card fae9e3e9 T9)', () => {
  // The links of the Square "You paid an invoice!" email, with the token and ids replaced. Every link is wrapped in Square's click tracker.
  const wrap = (target: string) => `https://a.squareupmessaging.com/CL0/${target}/1/010101a2a85c15f6-000000/abc=452`;
  const PDF = 'https://squareup.com/invoices/attachments/download/pdf/invoice?token=aaa.bbb-ccc_ddd&inline=true';
  const wrappedPdf = wrap('https:%2F%2Fsquareup.com%2Finvoices%2Fattachments%2Fdownload%2Fpdf%2Finvoice%3Ftoken=aaa.bbb-ccc_ddd%26inline=true');
  const html = [
    `<a href="${wrap('https:%2F%2Fapp.squareup.com%2Fpay-invoice%2Fseries%2Finvstmp:17a1%2Fupdate-payment')}" id="p-2">Update payment method</a>`,
    `<a href="${wrappedPdf}" id="p-6">Download Invoice PDF</a>`,
    `<a href="${wrap('https:%2F%2Fsquareup.com%2Ft%2Ff_referrals%2Fd_confirmation%2Fp_invoices%3Froute=signup')}">Get Started</a>`,
    `<a href='${wrap('https:%2F%2Faccount.squareup.com%2Fmanage-cards-on-file%2F745e')}'>your card dashboard</a>`,
    '<img alt="" src="http://a.squareupmessaging.com/CI0/010101a2a85c15f6-000000/fk6=452">',
  ].join('\r\n');

  it('picks the invoice PDF out of the four tracked links of a real Square paid-invoice email', () => {
    expect(squareInvoiceLink(html)).toBe(PDF);
  });

  it('returns null when an email carries two different invoice links', () => {
    const second = wrap('https:%2F%2Fsquareup.com%2Finvoices%2Fattachments%2Fdownload%2Fpdf%2Finvoice%3Ftoken=other');
    expect(squareInvoiceLink(`${html}<a href="${second}">x</a>`)).toBeNull();
  });

  it('reads a direct Square invoice link', () => {
    expect(squareInvoiceLink('<a href="https://squareup.com/invoices/1">View</a>')).toBe('https://squareup.com/invoices/1');
  });

  it('logs a real-shaped Square email once, with its amount, date and PDF link', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn(async (..._args: unknown[]) => ({ outcome: 'created' as const, expenseId: 'exp-0099', verified: true }));
    const service = {
      fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
      fetchInvoiceMessages: () => Promise.resolve([msg({
        id: 'm-square',
        from: '20four7VA <messenger@messaging.squareup.com>',
        subject: 'You paid an invoice! (#5511-R-0099)',
        bodyText: 'Hello Pat Example,\r\n\r\nYou have paid invoice #5511-R-0099 from 20four7VA for $216.20.',
        snippet: 'Pat Example paid invoice #5511-R-0099 Weekly Billing from 20four7VA. 20four7VA Invoice Paid $216.20 Charged to Visa 4242 on file on December 24, 2026 at 9:02 AM This invoice is part of a recurring',
        attachmentNames: [],
        receiptUrl: squareInvoiceLink(html),
      })]),
    };
    const deps = liveDeps({ log });
    await runInvoiceInboxScan(service, store as unknown as D1Database, deps);
    await runInvoiceInboxScan(service, store as unknown as D1Database, deps);
    quiet.mockRestore();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][4]).toMatchObject({ sourceKey: '20four7va|5511-r-0099', date: '2026-12-24', total: 216.2, receiptUrl: PDF });
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-0099' });
  });
});

describe('one expense per invoice (card fae9e3e9 T10)', () => {
  const service = (over: Partial<GmailInvoiceMessage> = {}) => ({
    fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
    fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK, ...over })]),
  });
  const page = (nodes: Array<Record<string, unknown>>) => ({ expenses: { edges: nodes.map((node) => ({ node })), pageInfo: { hasNextPage: false, endCursor: null } } });
  /** Jobber stand-in: nothing in the date window, `byNumber` for the invoice-number search. */
  const numberSearch = (byNumber: Array<Record<string, unknown>>) => ({
    graphqlRequest: vi.fn(async (_query: string, vars: { searchTerm?: string | null }) => page(vars.searchTerm ? byNumber : [])),
  });

  it('asks Jobber only for the days around the invoice', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const j = jobber();
    await runInvoiceInboxScan(service(), db() as unknown as D1Database, liveDeps({ jobber: j, log: vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'e', verified: true })) }));
    quiet.mockRestore();
    const calls = j.graphqlRequest.mock.calls as unknown as Array<[string, unknown]>;
    expect(calls[0][1]).toMatchObject({ searchTerm: null, filter: { date: { after: '2026-10-28T00:00:00.000Z', before: '2026-10-31T00:00:00.000Z' } } });
    expect(calls[1][1]).toMatchObject({ searchTerm: '5511-R-0024', filter: null });
  });

  it('does not log an invoice whose number a hand entry of another day already names', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn();
    const j = numberSearch([{ id: 'exp-hand', title: 'Weekly 20Four7 VA', description: 'Paid October 20, 2026. 20four7VA invoice #5511-R-0024', total: 216.2, date: '2026-10-20T12:00:00Z' }]);
    await runInvoiceInboxScan(service(), store as unknown as D1Database, liveDeps({ jobber: j as never, log }));
    quiet.mockRestore();
    expect(log).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'skipped', reason: 'already in Jobber', jobber_expense_id: 'exp-hand' });
  });

  it('still logs when the search only returns a longer number or another vendor', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-new', verified: true }));
    const j = numberSearch([
      { id: 'exp-longer', title: '20four7VA invoice #5511-R-00245', total: 216.2, date: '2026-09-01T12:00:00Z' },
      { id: 'exp-other', title: 'Acme invoice #5511-R-0024', total: 99, date: '2026-09-01T12:00:00Z' },
    ]);
    await runInvoiceInboxScan(service(), store as unknown as D1Database, liveDeps({ jobber: j as never, log }));
    quiet.mockRestore();
    expect(log).toHaveBeenCalledTimes(1);
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-new' });
  });
});

describe('a failed try is tried again (card fae9e3e9 T11)', () => {
  const service = (over: Partial<GmailInvoiceMessage> = {}) => ({
    fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'),
    fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK, ...over })]),
  });

  it('tries again on the next run when Jobber could not be checked, and logs once', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn()
      .mockResolvedValueOnce({ outcome: 'failed' as const, sourceKey: 'k', failure: { code: 'duplicate_check_failed', message: 'Could not check Jobber', detail: undefined } })
      .mockResolvedValue({ outcome: 'created' as const, expenseId: 'exp-new', verified: true });
    const deps = liveDeps({ log });
    await runInvoiceInboxScan(service(), store as unknown as D1Database, deps);
    expect(store.rows[0]).toMatchObject({ status: 'would_log', reason: 'retry: Could not check Jobber' });
    await runInvoiceInboxScan(service(), store as unknown as D1Database, deps);
    await runInvoiceInboxScan(service(), store as unknown as D1Database, deps);
    quiet.mockRestore();
    expect(log).toHaveBeenCalledTimes(2);
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-new' });
  });

  it('tries again when the expenses read throws', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn();
    const j = { graphqlRequest: vi.fn(async () => { throw new Error('jobber down'); }) };
    await runInvoiceInboxScan(service(), store as unknown as D1Database, liveDeps({ jobber: j as never, log }));
    quiet.mockRestore();
    expect(log).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'would_log', reason: 'retry: existing-expense check failed' });
  });

  it('picks up a row that was parked for a missing receipt link once the link is there', async () => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-new', verified: true }));
    const deps = liveDeps({ log });
    await runInvoiceInboxScan(service({ receiptUrl: null }), store as unknown as D1Database, deps);
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'no receipt link in the email' });
    await runInvoiceInboxScan(service(), store as unknown as D1Database, deps);
    quiet.mockRestore();
    expect(log).toHaveBeenCalledTimes(1);
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-new' });
  });
});

describe('known vendors only (card fae9e3e9 T12)', () => {
  const run = async (message: GmailInvoiceMessage, log: ReturnType<typeof vi.fn>, over: Record<string, unknown> = {}) => {
    const quiet = vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    await runInvoiceInboxScan(
      { fetchMailboxAddress: () => Promise.resolve('ben@gmail.com'), fetchInvoiceMessages: () => Promise.resolve([message]) },
      store as unknown as D1Database,
      liveDeps({ log, ...over }),
    );
    quiet.mockRestore();
    return store;
  };

  it('sends a paid invoice from a vendor that is not on the list to the review list and logs nothing', async () => {
    const log = vi.fn();
    const store = await run(msg({
      from: 'Acme Cabinets Inc <messenger@messaging.squareup.com>',
      subject: 'You paid an invoice! (#A1001)',
      bodyText: 'Hello Pat Example,\r\n\r\nYou have paid invoice #A1001 from Acme Cabinets Inc for $1234.56.',
      snippet: 'Pat Example paid invoice #A1001 Cabinets - Invoice A1001 from Acme Cabinets Inc. Acme Cabinets Inc Invoice Paid $1234.56 Paid with Visa 4242 on December 18, 2026 at 3:00 PM',
      attachmentNames: [],
      receiptUrl: SQUARE_LINK,
    }), log);
    expect(log).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'vendor not on the auto-log list', amount: 1234.56, jobber_expense_id: null });
  });

  it('logs a 20four7VA invoice under the name of its latest earlier entry', async () => {
    const entries = [
      { id: 'e1', title: 'Old 20Four7 VA', total: 1, date: '2026-09-01T12:00:00Z' },
      { id: 'e2', title: 'Weekly 20Four7 VA', total: 1, date: '2026-10-01T12:00:00Z' },
    ];
    const jobber = {
      graphqlRequest: async (_query: string, vars: { searchTerm?: string | null }) => ({
        expenses: { edges: (vars.searchTerm === '20four7VA' ? entries : []).map((node) => ({ node })), pageInfo: { hasNextPage: false, endCursor: null } },
      }),
    };
    const log = vi.fn(async (..._args: unknown[]) => ({ outcome: 'created' as const, expenseId: 'exp-new', verified: true }));
    const store = await run(msg({ receiptUrl: SQUARE_LINK }), log, { jobber });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][4]).toMatchObject({ title: 'Weekly 20Four7 VA', sourceKey: '20four7va|5511-r-0024', total: 216.2 });
    expect((log.mock.calls[0][4] as { description: string }).description).toContain('5511-R-0024');
    expect(store.rows[0]).toMatchObject({ status: 'logged' });
  });
});

describe('both Home Depot email layouts (card f9e131f8 T11)', () => {
  // Same layout as the two emails Home Depot sends; every value is made up.
  const TILL_BODY = [
    'Please keep this mail for your records. Thank you for shopping with The Home Depot',
    'Thank you for your recent transaction at The Home Depot. We have provided a digital copy of your receipt below for your convenience.',
    '1 EXAMPLE RD.', 'SPRINGFIELD IL. 62701 (555)555-0100', '1234 00002 56789 12/22/26 07:15 AM', 'SALE CASHIER PAT',
    '012181818404 MASTERFLASH <A> 40.00', '0.25-5.75" ADJ PIPE FLASH MILL', '039923220363 FITTING <A> 5.00', '754826202604 DWV PIPE <A> 15.00',
    'SUBTOTAL 60.00', 'SALES TAX 6.00', 'TOTAL $66.00', 'XXXXXXXXXXXX4242 VISA', 'USD$ 66.00', 'AUTH CODE 00000A/0000000 TA',
    'PRO XTRA MEMBER STATEMENT', 'THIS RECEIPT PO/JOB NAME: 12 example st', '2026 PRO XTRA SPEND 12/21: $1,000.00',
    '1234 12/22/26 07:15 AM', '1234 02 56789 12/22/2026 0000', 'RETURN POLICY DEFINITIONS', 'POLICY ID DAYS POLICY EXPIRES ON', 'A 1 90 03/22/2027',
  ].join(' \n\n ');
  const till = (over: Partial<GmailInvoiceMessage> = {}) => msg({
    id: 'hd-till',
    from: 'The Home Depot <HomeDepot@order.homedepot.com>',
    subject: 'Your Electronic Receipt',
    bodyText: `96 \r\n\n ${TILL_BODY}\n\n ${TILL_BODY}`,
    snippet: 'Please keep this mail for your records. Thank you for shopping with The Home Depot The Home Depot Pro Logo',
    attachmentNames: ['eReceipt.pdf'],
    ...over,
  });
  const order = () => msg({
    id: 'hd-order',
    from: 'The Home Depot <HomeDepot@order.homedepot.com>',
    subject: 'Hi Pat, your Home Depot receipt for # H1111-222222 is here',
    bodyText: 'Hi Pat, \r\n\n Thank you for your recent transaction at The Home Depot. Please find attached your Home Depot receipt for order # H1111-222222.\r\n\n We look forward to seeing you again soon.\n\n For any questions, please contact the store at\r\n\n 555-555-0101 during regular business hours.\r\n\n &copy; 2026 Home Depot Product Authority, LLC.',
    snippet: 'The Home Depot Download our app Hi Pat, Thank you for your recent transaction at The Home Depot. Please find attached your Home Depot receipt for order # H1111-222222.',
    attachmentNames: ['H1111-222222 Receipt.pdf'],
  });

  it('both layouts are recognised as receipts', () => {
    expect(classifyInvoiceMessage(till())).toBe(true);
    expect(classifyInvoiceMessage(order())).toBe(true);
  });

  it('reads the till e-receipt: number from the till line, day, total and job name', () => {
    const draft = draftFromMessage(till());
    expect([draft.vendor, draft.invoiceNumber, draft.amount, draft.expenseDate, draft.jobName]).toEqual([
      'Home Depot', '1234 00002 56789', 66.00, '2026-12-22', '12 example st',
    ]);
    expect(invoiceDedupeKey(draft.vendor, draft.invoiceNumber, draft.amount, draft.expenseDate)).toBe('home depot|1234 00002 56789');
  });

  it('does not take the subtotal, the card line or the yearly spend as the total', () => {
    expect(draftFromMessage(till()).amount).toBe(66.00);
  });

  it('leaves the day empty when the till line carries an impossible day', () => {
    const draft = draftFromMessage(till({ bodyText: TILL_BODY.replace('56789 12/22/26', '56789 13/45/26') }));
    expect(draft.expenseDate).toBeNull();
  });

  it('an order receipt whose PDF could not be read keeps its number and says so', () => {
    const draft = draftFromMessage(order());
    expect([draft.invoiceNumber, draft.amount, draft.expenseDate, draft.jobName, draft.status]).toEqual(['H1111-222222', null, null, null, 'uncertain']);
    expect(draft.reason).toBe('home depot receipt: the PDF gave no total');
  });

  // The text the PDF reader gives for an order receipt; the job name stands before its label.
  const ORDER_PDF = [
    'Customer Receipt', '12/22/2026, 8:07 AM CST', 'Sales Person AAA111 Store Phone # (555) 555-0101', '| We reserve the right to limit the quantities of merchandise sold to customers.Page 1 of 1',
    'Order # H1111-222222', 'Receipt # TBD after payment is processed', '12 N Example StPO / Job Name', 'Carryout', '# Item Description Model # SKU # Unit Price Qty Subtotal',
    '01 Example Stud 2 in. x 4 in. N/A 111111 $3.00 / each 20 $60.00', 'DISCOUNT $1.00 OFF EACH', 'Subtotal $60.00', 'Discounts -$1.00', 'Sales Tax $6.00', 'Order Total $65.00', 'Balance Due $0.00',
    'Payment Method', '12/22/2026', '9:07 AM EST Visa 4242 Charged $65.00',
  ].join('\n');

  it('reads the total, day and job name of an order receipt from its PDF', () => {
    const draft = draftFromMessage({ ...order(), pdfText: ORDER_PDF });
    expect([draft.invoiceNumber, draft.amount, draft.expenseDate, draft.jobName]).toEqual(['H1111-222222', 65.00, '2026-12-22', '12 N Example St']);
  });

  it('leaves the job name empty when the order receipt carries none', () => {
    expect(draftFromMessage({ ...order(), pdfText: ORDER_PDF.replace('12 N Example St', '') }).jobName).toBeNull();
  });

  it('does not read a refund as an expense', () => {
    expect(draftFromMessage({ ...order(), pdfText: ORDER_PDF.replace('Order Total $65.00', 'Order Total -$65.00') }).amount).toBeNull();
    expect(draftFromMessage(till({ bodyText: TILL_BODY.replace('TOTAL $66.00', 'TOTAL -$66.00') })).amount).toBeNull();
  });

  it('the same till receipt seen twice makes one row to log and one skipped', async () => {
    const store = db();
    await scanInvoiceInbox({ messages: [till(), till({ id: 'hd-till-again' })], db: store as unknown as D1Database });
    expect(store.rows.map((row) => row.status)).toEqual(['uncertain', 'skipped']);
  });
});

describe('Home Depot receipts (card f9e131f8 T3)', () => {
  const receipt = (over: Partial<GmailInvoiceMessage> = {}) =>
    msg({
      from: 'Home Depot <HomeDepot@email.homedepot.com>',
      subject: 'Your Home Depot receipt for order #W12345678',
      bodyText: 'Order Total $143.27\nPlaced on November 20, 2026\nJob Name: 4123 N Kedzie',
      attachmentNames: [],
      ...over,
    });

  it('drafts the vendor, order number, total, date and job name', () => {
    const draft = draftFromMessage(receipt());
    expect([draft.vendor, draft.invoiceNumber, draft.amount, draft.expenseDate, draft.jobName, draft.status]).toEqual([
      'Home Depot',
      'W12345678',
      143.27,
      '2026-11-20',
      '4123 N Kedzie',
      'uncertain',
    ]);
    expect(draft.reason).toBe('home depot receipt: job match pending');
  });

  it('does not read a perk line as a PO/job name', () => {
    const draft = draftFromMessage(receipt({ bodyText: 'Earn Pro Xtra points on power tools\nOrder Total $10.00' }));
    expect(draft.jobName).toBeNull();
  });

  it('reads a dotted PO label as the job name', () => {
    const draft = draftFromMessage(receipt({ bodyText: 'P.O.: 4123 N Kedzie\nOrder Total $143.27' }));
    expect(draft.jobName).toBe('4123 N Kedzie');
  });

  it('does not treat a spoofed Home Depot display name as the sender', () => {
    const spoof = msg({
      from: 'HomeDepot@email.homedepot.com <attacker@evil.test>',
      subject: 'Your Home Depot receipt for order #W12345678',
      bodyText: 'Order Total $143.27',
      attachmentNames: [],
    });
    expect(classifyInvoiceMessage(spoof)).toBe(false);
    expect(draftFromMessage(spoof).vendor).not.toBe('Home Depot');
  });

  it('reads an HTML-only Home Depot receipt through the Gmail HTML fallback', async () => {
    const html = '<table><tr><td>Order #W123456</td></tr><tr><td>Order Total</td><td>&#36;143.27</td></tr><tr><td>Job Name: 4123 N Kedzie</td></tr></table>';
    const gmailMessage = {
      id: 'hd1',
      threadId: 't1',
      snippet: '',
      payload: {
        mimeType: 'text/html',
        headers: [
          { name: 'From', value: 'Home Depot <HomeDepot@email.homedepot.com>' },
          { name: 'Subject', value: 'Your Home Depot receipt for order #W123456' },
        ],
        body: { data: btoa(html) },
      },
      internalDate: '1781605800000',
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ access_token: 'tok', expires_in: 3600, token_type: 'Bearer' }) })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ messages: [], resultSizeEstimate: 0 }) })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ messages: [{ id: 'hd1', threadId: 't1' }], resultSizeEstimate: 1 }) })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(gmailMessage) });
    vi.stubGlobal('fetch', fetchMock);
    const service = new EmailContextService('cid', 'secret', 'refresh');
    const [message] = await service.fetchInvoiceMessages();
    vi.unstubAllGlobals();
    const draft = draftFromMessage(message);
    expect([draft.invoiceNumber, draft.amount, draft.jobName]).toEqual(['W123456', 143.27, '4123 N Kedzie']);
  });

  it('queues a Home Depot receipt on the review list and never logs it yet', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const j = jobber();
    const log = vi.fn();
    await runInvoiceInboxScan(
      { fetchMailboxAddress: () => Promise.resolve('b@x.com'), fetchInvoiceMessages: () => Promise.resolve([receipt()]) },
      store as unknown as D1Database,
      liveDeps({ jobber: j, log }),
    );
    expect(j.graphqlRequest).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    expect(store.rows[0]).toMatchObject({ vendor: 'Home Depot', job_name: '4123 N Kedzie', status: 'uncertain' });
    vi.restoreAllMocks();
  });

  it('marks a repeat Home Depot receipt skipped', async () => {
    const store = db();
    const first = await scanInvoiceInbox({ messages: [receipt()], db: store as unknown as D1Database });
    const second = await scanInvoiceInbox({ messages: [receipt({ id: 'm2' })], db: store as unknown as D1Database });
    expect(first.uncertain).toBe(1);
    expect(second.skipped).toBe(1);
  });
});

describe('Home Depot job matching (card f9e131f8 T4)', () => {
  const receipt = (over: Partial<GmailInvoiceMessage> = {}) =>
    msg({
      from: 'Home Depot <HomeDepot@email.homedepot.com>',
      subject: 'Your Home Depot receipt for order #W12345678',
      bodyText: 'Order Total $143.27\nJob Name: 4123 N Kedzie',
      attachmentNames: [],
      ...over,
    });

  const seed = (store: ReturnType<typeof db>, over: Partial<DbRow> = {}) => {
    store.rows.push({
      message_id: 'm1',
      dedupe_key: 'home depot|w12345678',
      amount: 143.27,
      expense_date: '2026-11-20',
      vendor: 'Home Depot',
      job_name: '4123 N Kedzie',
      status: 'uncertain',
      reason: 'home depot receipt: job match pending',
      ...over,
    });
  };

  it('a Home Depot row matching one active job becomes would_log with the job id', async () => {
    const store = db();
    seed(store);
    const j = jobber([], [{ id: 'job-1', title: '4123 N Kedzie', jobStatus: 'active' }]);
    const out = await matchHomeDepotJobs([receipt()], store as unknown as D1Database, j as never);
    expect(out).toEqual({ matched: 1, unmatched: 0, ambiguous: 0 });
    expect(store.rows[0]).toMatchObject({ status: 'would_log', jobber_job_id: 'job-1', reason: null });
  });

  it('a Home Depot row matching no job stays uncertain', async () => {
    const store = db();
    seed(store);
    const j = jobber([], [{ id: 'job-1', title: 'Some Other Job', jobStatus: 'active' }]);
    const out = await matchHomeDepotJobs([receipt()], store as unknown as D1Database, j as never);
    expect(out).toEqual({ matched: 0, unmatched: 1, ambiguous: 0 });
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'home depot receipt: no matching job' });
  });

  it('leaves a Home Depot row uncertain when the job list is incomplete', async () => {
    const store = db();
    seed(store);
    const j = jobber([], [], Array.from({ length: 11 }, (_, i) => [{ id: `job-${i}`, title: `Job ${i}`, jobStatus: 'active' }]));
    const out = await matchHomeDepotJobs([receipt()], store as unknown as D1Database, j as never);
    expect(out).toEqual({ matched: 0, unmatched: 0, ambiguous: 1 });
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'home depot receipt: job list incomplete' });
  });

  it('a Home Depot row matching several jobs stays uncertain', async () => {
    const store = db();
    seed(store);
    const j = jobber([], [
      { id: 'job-1', title: '4123 N Kedzie', jobStatus: 'active' },
      { id: 'job-2', title: '4123 N Kedzie', jobStatus: 'active' },
    ]);
    const out = await matchHomeDepotJobs([receipt()], store as unknown as D1Database, j as never);
    expect(out).toEqual({ matched: 0, unmatched: 0, ambiguous: 1 });
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'home depot receipt: several matching jobs' });
  });

  it('an archived job is not a match', async () => {
    const store = db();
    seed(store);
    const j = jobber([], [{ id: 'job-1', title: '4123 N Kedzie', jobStatus: 'archived' }]);
    const out = await matchHomeDepotJobs([receipt()], store as unknown as D1Database, j as never);
    expect(out).toEqual({ matched: 0, unmatched: 1, ambiguous: 0 });
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'home depot receipt: no matching job' });
  });

  const atStreet = (id: string, street1: string, title = 'Example Renovation') => ({ id, title, jobStatus: 'late', property: { address: { street1, city: 'Springfield', province: 'IL', postalCode: '62701' } } });
  const matchTyped = async (typed: string, jobs: Array<Record<string, unknown>>) => {
    const store = db();
    seed(store, { job_name: typed });
    await matchHomeDepotJobs([receipt()], store as unknown as D1Database, jobber([], jobs) as never);
    return store.rows[0].jobber_job_id ?? store.rows[0].reason;
  };

  it.each(['4123 n kedzie', '4123 N. Kedzie Ave', '4123 North Kedzie', '4123nkedzie'])('finds the job by its street line when "%s" is typed', async (typed) => {
    expect(await matchTyped(typed, [atStreet('job-1', '4123 North Kedzie Ave'), atStreet('job-2', '900 W Example St')])).toBe('job-1');
  });

  it.each(['4123 n kedz', '4123 n kedzei', '4123', '4123 n', '123 n kedzie', 'home'])('leaves "%s" for review', async (typed) => {
    expect(await matchTyped(typed, [atStreet('job-1', '4123 North Kedzie Ave')])).toBe('home depot receipt: no matching job');
  });

  it.each([['4123 n Elm St', '4123 North Elm Street'], ['4123 N Elm Street', '4123 N Elm St.'], ['77 W Oak Avenue', '77 West Oak Ave']])('"%s" typed at the till finds the job at "%s"', async (typed, street) => {
    expect(await matchTyped(typed, [atStreet('job-1', street), atStreet('job-2', '900 W Example St')])).toBe('job-1');
  });

  it('two jobs at one address go to review, a change order does not count as a second job', async () => {
    const job = atStreet('job-1', '4123 N Kedzie Ave');
    expect(await matchTyped('4123 n kedzie', [job, atStreet('job-2', '4123 N Kedzie Ave')])).toBe('home depot receipt: several matching jobs');
    expect(await matchTyped('4123 n kedzie', [atStreet('job-2', '4123 N Kedzie Ave', 'CO: Extra Work'), job])).toBe('job-1');
  });

  it('keeps a matched Home Depot row uncertain when amount, date or dedupe key is missing', async () => {
    const store = db();
    seed(store, { amount: null });
    const j = jobber([], [{ id: 'job-1', title: '4123 N Kedzie', jobStatus: 'active' }]);
    const out = await matchHomeDepotJobs([receipt()], store as unknown as D1Database, j as never);
    expect(out).toEqual({ matched: 0, unmatched: 0, ambiguous: 1 });
    expect(store.rows[0]).toMatchObject({ status: 'uncertain', reason: 'home depot receipt: missing amount, date or dedupe key' });
  });
});

describe('Home Depot receipt logging (card f9e131f8 T13)', () => {
  const PDF = new TextEncoder().encode('%PDF-1.4 receipt');
  const receipt = (over: Partial<GmailInvoiceMessage> = {}) =>
    msg({
      from: 'Home Depot <HomeDepot@email.homedepot.com>',
      subject: 'Your Home Depot receipt for order #W12345678',
      bodyText: 'Order Total $143.27\nPlaced on November 20, 2026\nJob Name: 4123 N Kedzie',
      attachmentNames: ['receipt.pdf'],
      pdf: PDF,
      ...over,
    });
  const run = async (message: GmailInvoiceMessage, byNumber: Array<Record<string, unknown>> = []) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const none = jobber([], [{ id: 'job-1', title: '4123 N Kedzie', jobStatus: 'active' }]);
    const j = { graphqlRequest: vi.fn(async (query: string, vars?: { searchTerm?: string | null }) => (vars?.searchTerm ? { expenses: { edges: byNumber.map((node) => ({ node })) } } : none.graphqlRequest(query))) };
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-hd', verified: true }));
    await runInvoiceInboxScan(
      { fetchMailboxAddress: () => Promise.resolve('b@x.com'), fetchInvoiceMessages: () => Promise.resolve([message]) },
      store as unknown as D1Database,
      liveDeps({ jobber: j as never, log, homeDepotGoLive: true }),
    );
    vi.restoreAllMocks();
    return { log, row: store.rows[0] };
  };

  it('logs a matched receipt once with the PDF of the email and the title the team uses', async () => {
    const { log, row } = await run(receipt());
    expect(log).toHaveBeenCalledTimes(1);
    const call = log.mock.calls[0] as unknown[];
    expect(call[4]).toMatchObject({ title: '4123 N Kedzie - Home Depot - W12345678', total: 143.27, date: '2026-11-20', jobId: 'job-1' });
    expect(call[5]).toBe(PDF);
    expect(row).toMatchObject({ status: 'logged', reason: null, jobber_expense_id: 'exp-hd' });
  });

  it('skips a receipt the team already entered under its number on another day', async () => {
    const { log, row } = await run(receipt(), [{ id: 'hand-1', title: 'Kedzie - Home Depot - W12345678', total: 143.27, date: '2026-11-27T12:00:00Z' }]);
    expect(log).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: 'skipped', reason: 'already in Jobber', jobber_expense_id: 'hand-1' });
  });

  it('a Home Depot receipt with no PDF stays uncertain', async () => {
    const { log, row } = await run(receipt({ pdf: null }));
    expect(log).not.toHaveBeenCalled();
    expect(row).toMatchObject({ status: 'uncertain' });
  });
});

describe('Home Depot job linking and dry run (card f9e131f8 T4)', () => {
  const PDF = new TextEncoder().encode('%PDF-1.4 receipt');
  const TARGET = { bucket: { put: vi.fn(async () => ({})) } as never, origin: 'https://cotiza.test' };
  const hdReceipt = (over: Partial<GmailInvoiceMessage> = {}) =>
    msg({
      from: 'Home Depot <HomeDepot@email.homedepot.com>',
      subject: 'Your Home Depot receipt for order #W12345678',
      bodyText: 'Order Total $143.27\nPlaced on November 20, 2026\nJob Name: 4123 N Kedzie',
      attachmentNames: [],
      pdf: PDF,
      ...over,
    });

  it('passes the matched job id to log as jobId for a Home Depot row', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const j = jobber([], [{ id: 'job-1', title: '4123 N Kedzie', jobStatus: 'active' }]);
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-hd', verified: true }));
    await runInvoiceInboxScan(
      { fetchMailboxAddress: () => Promise.resolve('b@x.com'), fetchInvoiceMessages: () => Promise.resolve([hdReceipt()]) },
      store as unknown as D1Database,
      liveDeps({ jobber: j, log, homeDepotGoLive: true }),
    );
    expect(log).toHaveBeenCalledTimes(1);
    expect((log.mock.calls[0][4] as { jobId?: string }).jobId).toBe('job-1');
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-hd' });
    vi.restoreAllMocks();
  });

  it('sends no jobId for a row with no matched job', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-sq', verified: true }));
    await runInvoiceInboxScan(
      { fetchMailboxAddress: () => Promise.resolve('b@x.com'), fetchInvoiceMessages: () => Promise.resolve([msg({ receiptUrl: SQUARE_LINK })]) },
      store as unknown as D1Database,
      liveDeps({ jobber: jobber(), log }),
    );
    expect(log).toHaveBeenCalledTimes(1);
    expect((log.mock.calls[0][4] as { jobId?: string }).jobId).toBeUndefined();
    expect(store.rows[0]).toMatchObject({ status: 'logged' });
    vi.restoreAllMocks();
  });

  it('logExpense links the expense to jobId and omits linkedJobId without it', async () => {
    const rows = new Map<string, { status: string; jobber_expense_id: string | null }>();
    const store = {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              async run() {
                const key = (sql.includes('UPDATE') ? args[2] : args[0]) as string;
                if (sql.includes('INSERT')) {
                  if (rows.has(key)) return { meta: { changes: 0 } };
                  rows.set(key, { status: 'pending', jobber_expense_id: null });
                  return { meta: { changes: 1 } };
                }
                if (sql.includes('DELETE')) { rows.delete(key); return { meta: { changes: 1 } }; }
                if (sql.includes('UPDATE')) { const r = rows.get(key); if (r) Object.assign(r, { status: args[0], jobber_expense_id: args[1] }); return { meta: { changes: 1 } }; }
                throw new Error(sql);
              },
              async first() { return rows.get(args[0] as string) ?? null; },
            };
          },
        };
      },
    };
    const title = 'Home Depot W12345678';
    const j = {
      graphqlRequest: vi.fn(async (query: string, vars?: Record<string, unknown>) => {
        if (query === EXPENSE_CREATE_QUERIES.EXPENSES_QUERY) return { expenses: { edges: [] } };
        if (query === EXPENSE_CREATE_QUERIES.EXPENSE_CREATE) return { expenseCreate: { expense: { id: 'exp-hd', title, total: 143.27, date: '2026-11-20T12:00:00Z' }, userErrors: [] } };
        if (query === EXPENSE_CREATE_QUERIES.EXPENSE_QUERY) return { expense: { id: vars?.id, title, total: 143.27, date: '2026-11-20T12:00:00Z' } };
        throw new Error('unexpected query');
      }),
    };
    const base = { title, date: '2026-11-20', total: 143.27 };
    await logExpense(j as never, store as never, TARGET, 'u', { ...base, sourceKey: 'hd-w1', description: 'Home Depot order #W1 (hd-w1)', jobId: 'job-1' }, PDF);
    await logExpense(j as never, store as never, TARGET, 'u', { ...base, sourceKey: 'hd-w2', description: 'Home Depot order #W2 (hd-w2)' }, PDF);
    const creates = j.graphqlRequest.mock.calls.filter(([q]) => q === EXPENSE_CREATE_QUERIES.EXPENSE_CREATE);
    expect(creates).toHaveLength(2);
    expect((creates[0][1] as { input: Record<string, unknown> }).input.linkedJobId).toBe('job-1');
    expect('linkedJobId' in (creates[1][1] as { input: Record<string, unknown> }).input).toBe(false);
  });

  it('rejects a jobId that is not a Jobber encoded id', async () => {
    const j = { graphqlRequest: vi.fn() };
    await expect(logExpense(
      j as never,
      { prepare: () => ({ bind: () => ({ run: async () => ({ meta: { changes: 1 } }), first: async () => null }) }) } as never,
      TARGET,
      'u',
      { sourceKey: 'hd-w3', title: 'Home Depot W3', description: 'Home Depot order #W3 (hd-w3)', date: '2026-11-20', total: 143.27, jobId: 'not a real id!' },
      PDF,
    )).rejects.toThrow(/jobId/);
    expect(j.graphqlRequest).not.toHaveBeenCalled();
  });

  it('keeps a matched Home Depot row would_log on dry run while still logging a Square row', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const j = jobber([], [{ id: 'job-1', title: '4123 N Kedzie', jobStatus: 'active' }]);
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-sq', verified: true }));
    await runInvoiceInboxScan(
      {
        fetchMailboxAddress: () => Promise.resolve('b@x.com'),
        fetchInvoiceMessages: () => Promise.resolve([
          hdReceipt(),
          msg({ id: 'm2', subject: 'Invoice #5511-R-0025', receiptUrl: SQUARE_LINK }),
        ]),
      },
      store as unknown as D1Database,
      liveDeps({ jobber: j, log, homeDepotGoLive: false }),
    );
    expect(log).toHaveBeenCalledTimes(1);
    expect((log.mock.calls[0][4] as { sourceKey: string }).sourceKey).toBe('20four7va|5511-r-0025');
    expect(store.rows.find((row) => row.message_id === 'm1')).toMatchObject({ status: 'would_log', reason: 'home depot dry run' });
    expect(store.rows.find((row) => row.message_id === 'm2')).toMatchObject({ status: 'logged' });
    vi.restoreAllMocks();
  });

  it('logs a matched Home Depot row once when HOME_DEPOT_GO_LIVE is true', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const store = db();
    const j = jobber([], [{ id: 'job-1', title: '4123 N Kedzie', jobStatus: 'active' }]);
    const log = vi.fn(async () => ({ outcome: 'created' as const, expenseId: 'exp-hd', verified: true }));
    await runInvoiceInboxScan(
      { fetchMailboxAddress: () => Promise.resolve('b@x.com'), fetchInvoiceMessages: () => Promise.resolve([hdReceipt()]) },
      store as unknown as D1Database,
      liveDeps({ jobber: j, log, homeDepotGoLive: true }),
    );
    expect(log).toHaveBeenCalledTimes(1);
    expect(store.rows[0]).toMatchObject({ status: 'logged', jobber_expense_id: 'exp-hd' });
    vi.restoreAllMocks();
  });
});
