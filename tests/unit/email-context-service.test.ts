import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EmailContextService } from '../../worker/src/services/email-context-service.js';

function mockFetch(response: unknown, ok = true) {
  return vi.fn().mockResolvedValue({
    ok,
    json: () => Promise.resolve(response),
  });
}

function mockFetchError() {
  return vi.fn().mockRejectedValue(new Error('Network error'));
}

describe('EmailContextService', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const VALID_CREDENTIALS = {
    clientId: 'test-client-id.apps.googleusercontent.com',
    clientSecret: 'test-client-secret',
    refreshToken: 'test-refresh-token',
  };

  describe('isAvailable', () => {
    it('returns true when all credentials are set', () => {
      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      expect(service.isAvailable()).toBe(true);
    });

    it('returns false when client ID is empty', () => {
      const service = new EmailContextService('', VALID_CREDENTIALS.clientSecret, VALID_CREDENTIALS.refreshToken);
      expect(service.isAvailable()).toBe(false);
    });

    it('returns false when client secret is empty', () => {
      const service = new EmailContextService(VALID_CREDENTIALS.clientId, '', VALID_CREDENTIALS.refreshToken);
      expect(service.isAvailable()).toBe(false);
    });

    it('returns false when refresh token is empty', () => {
      const service = new EmailContextService(VALID_CREDENTIALS.clientId, VALID_CREDENTIALS.clientSecret, '');
      expect(service.isAvailable()).toBe(false);
    });

    it('returns false when all credentials are empty', () => {
      const service = new EmailContextService('', '', '');
      expect(service.isAvailable()).toBe(false);
    });
  });

  describe('fetchContext', () => {
    it('returns empty string when credentials are not available', async () => {
      const service = new EmailContextService('', '', '');
      const result = await service.fetchContext('customer@example.com');
      expect(result).toBe('');
    });

    it('returns empty string when customerEmail is empty', async () => {
      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.fetchContext('');
      expect(result).toBe('');
    });

    it('returns empty string when customerEmail is invalid format', async () => {
      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.fetchContext('not-an-email');
      expect(result).toBe('');
    });

    it('returns empty string when OAuth token refresh fails', async () => {
      const fetchMock = mockFetchError();
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.fetchContext('customer@example.com');

      expect(result).toBe('');
    });

    it('returns empty string when no messages found', async () => {
      // Token refresh response
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      // Gmail list response with no messages
      const listResponse = {
        messages: undefined,
        resultSizeEstimate: 0,
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.fetchContext('customer@example.com');

      expect(result).toBe('');
      // Token refresh + messages list query
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('returns formatted context with email messages', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const listResponse = {
        messages: [{ id: 'msg1', threadId: 'thread1' }, { id: 'msg2', threadId: 'thread2' }],
        resultSizeEstimate: 2,
      };
      const msg1Detail = {
        id: 'msg1',
        threadId: 'thread1',
        labelIds: ['INBOX'],
        snippet: 'Hi, I need a quote for kitchen renovation',
        payload: {
          headers: [
            { name: 'From', value: 'customer@example.com' },
            { name: 'To', value: 'business@example.com' },
            { name: 'Subject', value: 'Kitchen Renovation Quote' },
            { name: 'Date', value: 'Mon, 15 Jun 2026 10:30:00 -0500' },
          ],
        },
        internalDate: '1781605800000',
      };
      const msg2Detail = {
        id: 'msg2',
        threadId: 'thread2',
        labelIds: ['SENT'],
        snippet: 'Thanks for reaching out! Could you send some photos?',
        payload: {
          headers: [
            { name: 'From', value: 'business@example.com' },
            { name: 'To', value: 'customer@example.com' },
            { name: 'Subject', value: 'Re: Kitchen Renovation Quote' },
            { name: 'Date', value: 'Mon, 15 Jun 2026 11:00:00 -0500' },
          ],
        },
        internalDate: '1781607600000',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(msg1Detail) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(msg2Detail) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.fetchContext('customer@example.com');

      expect(result).toContain('Email Conversation Context');
      expect(result).toContain('Kitchen Renovation Quote');
      expect(result).toContain('customer@example.com');
      expect(result).toContain('business@example.com');
      expect(result).toContain('kitchen renovation');
      expect(result).toContain('Thanks for reaching out');
      expect(result).toContain('End Email Context');
    });

    it('gracefully handles network failures', async () => {
      vi.stubGlobal('fetch', mockFetchError());

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.fetchContext('customer@example.com');

      expect(result).toBe('');
    });

    it('gracefully handles partial failures (token works but message fetch fails)', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockRejectedValueOnce(new Error('Gmail API timeout'));
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.fetchContext('customer@example.com');

      expect(result).toBe('');
    });

    it('labels customer-sent messages as Incoming', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const listResponse = {
        messages: [{ id: 'msg1', threadId: 'thread1' }],
        resultSizeEstimate: 1,
      };
      const msgDetail = {
        id: 'msg1',
        threadId: 'thread1',
        labelIds: ['INBOX'],
        snippet: 'Need a quote please',
        payload: {
          headers: [
            { name: 'From', value: 'Customer Name <customer@example.com>' },
            { name: 'To', value: 'business@example.com' },
            { name: 'Subject', value: 'Quote request' },
            { name: 'Date', value: 'Mon, 15 Jun 2026 10:30:00 -0500' },
          ],
        },
        internalDate: '1781605800000',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(msgDetail) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.fetchContext('customer@example.com');

      expect(result).toContain('--- Incoming Email ---');
    });

    it('labels business-sent messages as Outgoing', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const listResponse = {
        messages: [{ id: 'msg2', threadId: 'thread2' }],
        resultSizeEstimate: 1,
      };
      const msgDetail = {
        id: 'msg2',
        threadId: 'thread2',
        labelIds: ['SENT'],
        snippet: 'Thanks for reaching out',
        payload: {
          headers: [
            { name: 'From', value: 'business@example.com' },
            { name: 'To', value: 'customer@example.com' },
            { name: 'Subject', value: 'Re: Quote request' },
            { name: 'Date', value: 'Mon, 15 Jun 2026 11:00:00 -0500' },
          ],
        },
        internalDate: '1781607600000',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(msgDetail) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.fetchContext('customer@example.com');

      expect(result).toContain('--- Outgoing Email ---');
    });

    it('caches OAuth token for subsequent calls within expiry', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };

      const listResponse = { messages: undefined, resultSizeEstimate: 0 };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        // Second call should NOT refresh token if cached
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );

      // First call
      await service.fetchContext('customer@example.com');
      // Second call — should reuse cached token
      await service.fetchContext('other@example.com');

      // Token refresh called only once (not per call)
      const oauthCalls = fetchMock.mock.calls.filter(
        (call: any[]) => typeof call[0] === 'string' && (call[0] as string).includes('oauth2'),
      );
      expect(oauthCalls.length).toBe(1);
    });
  });

  describe('fetchInvoiceMessages', () => {
    it('collects nested multipart text and attachment filenames and keeps the full body', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const longText = 'Amount due $216.20 on 2026-10-29\n' + 'x'.repeat(600) + 'END';
      const listResponse = {
        messages: [{ id: 'msg1', threadId: 'thread1' }, { id: 'msg2', threadId: 'thread2' }],
        resultSizeEstimate: 2,
      };
      const nested = {
        id: 'msg1',
        threadId: 'thread1',
        payload: {
          mimeType: 'multipart/mixed',
          headers: [
            { name: 'From', value: '20four7VA <billing@20four7va.com>' },
            { name: 'Subject', value: 'Invoice #5511-R-0024' },
          ],
          parts: [
            {
              mimeType: 'multipart/alternative',
              parts: [
                { mimeType: 'text/plain', body: { data: btoa(longText) } },
                { mimeType: 'text/html', body: { data: btoa('<p>hi</p>') } },
              ],
            },
            { mimeType: 'application/pdf', filename: 'top.pdf', body: { attachmentId: 'a1' } },
            {
              mimeType: 'multipart/mixed',
              parts: [{ mimeType: 'application/pdf', filename: 'nested.pdf', body: { attachmentId: 'a2' } }],
            },
          ],
        },
        internalDate: '1781605800000',
      };
      const flat = {
        id: 'msg2',
        threadId: 'thread2',
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'From', value: '20four7VA <billing@20four7va.com>' },
            { name: 'Subject', value: 'Invoice #5511-R-0025' },
          ],
          body: { data: btoa('Amount due $12.00 on 2026-01-02') },
        },
        internalDate: '1781605800001',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ messages: [], resultSizeEstimate: 0 }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(nested) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(flat) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const messages = await service.fetchInvoiceMessages();

      expect(messages).toHaveLength(2);
      expect(messages[0].bodyText).toContain('END');
      expect(messages[0].bodyText.length).toBeGreaterThan(500);
      expect(messages[0].attachmentNames).toEqual(['top.pdf', 'nested.pdf']);
      expect(messages[1].bodyText).toBe('Amount due $12.00 on 2026-01-02');
    });

    it('matches Square paid-invoice mail in the invoice query and keeps the snippet', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const listResponse = {
        messages: [{ id: 'msg1', threadId: 'thread1' }],
        resultSizeEstimate: 1,
      };
      const square = {
        id: 'msg1',
        threadId: 'thread1',
        snippet: 'Charged to Visa 0391 on file on November 5, 2026',
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'From', value: '20four7VA <messenger@messaging.squareup.com>' },
            { name: 'Subject', value: 'You paid an invoice! (#5511-R-0025)' },
          ],
          body: { data: btoa('You have paid invoice #5511-R-0025 from 20four7VA for $216.20.') },
        },
        internalDate: '1781605800000',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ messages: [], resultSizeEstimate: 0 }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(square) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const messages = await service.fetchInvoiceMessages();
      // Gmail binds OR to the words beside it: without brackets on each side a paid-invoice email needs an attachment too.
      expect(decodeURIComponent(String(fetchMock.mock.calls[1][0]))).toContain('((has:attachment filename:pdf) OR (from:messaging.squareup.com subject:"You paid an invoice"))');

      const listUrl = decodeURIComponent(fetchMock.mock.calls[1][0] as string);
      expect(listUrl).toContain('messaging.squareup.com');
      expect(listUrl).toContain('You paid an invoice');
      expect(messages[0].bodyText).toBe('You have paid invoice #5511-R-0025 from 20four7VA for $216.20.');
      expect(messages[0].snippet).toBe('Charged to Visa 0391 on file on November 5, 2026');
    });

    it('keeps the Square invoice link from the HTML part as receiptUrl', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const listResponse = {
        messages: [{ id: 'msg1', threadId: 'thread1' }],
        resultSizeEstimate: 1,
      };
      const link = 'https://a.squareupmessaging.com/CL0/https%3A%2F%2Fsquareup.com%2Finvoices%2F1/1';
      const square = {
        id: 'msg1',
        threadId: 'thread1',
        payload: {
          mimeType: 'multipart/alternative',
          headers: [
            { name: 'From', value: '20four7VA <messenger@messaging.squareup.com>' },
            { name: 'Subject', value: 'You paid an invoice! (#5511-R-0025)' },
          ],
          parts: [
            { mimeType: 'text/plain', body: { data: btoa('You have paid invoice #5511-R-0025 from 20four7VA for $216.20.') } },
            { mimeType: 'text/html', body: { data: btoa(`<a href="${link}">View invoice</a>`) } },
          ],
        },
        internalDate: '1781605800000',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ messages: [], resultSizeEstimate: 0 }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(square) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const messages = await service.fetchInvoiceMessages();

      expect(messages[0].receiptUrl).toBe('https://squareup.com/invoices/1');
    });

    it('leaves receiptUrl null when the HTML carries two Square invoice links', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const listResponse = {
        messages: [{ id: 'msg1', threadId: 'thread1' }],
        resultSizeEstimate: 1,
      };
      const first = 'https://a.squareupmessaging.com/CL0/https%3A%2F%2Fsquareup.com%2Finvoices%2F1/1';
      const second = 'https://a.squareupmessaging.com/CL0/https%3A%2F%2Fsquareup.com%2Finvoices%2F2/1';
      const square = {
        id: 'msg1',
        threadId: 'thread1',
        payload: {
          mimeType: 'multipart/alternative',
          headers: [
            { name: 'From', value: '20four7VA <messenger@messaging.squareup.com>' },
            { name: 'Subject', value: 'You paid an invoice! (#5511-R-0025)' },
          ],
          parts: [
            { mimeType: 'text/html', body: { data: btoa(`<a href="${first}">One</a><a href="${second}">Two</a>`) } },
          ],
        },
        internalDate: '1781605800000',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ messages: [], resultSizeEstimate: 0 }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(square) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const messages = await service.fetchInvoiceMessages();

      expect(messages[0].receiptUrl).toBeNull();
    });

    it('caps a huge HTML part before pulling the receipt link', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const listResponse = {
        messages: [{ id: 'msg1', threadId: 'thread1' }],
        resultSizeEstimate: 1,
      };
      const link = 'https://a.squareupmessaging.com/CL0/https%3A%2F%2Fsquareup.com%2Finvoices%2F1/1';
      const square = {
        id: 'msg1',
        threadId: 'thread1',
        payload: {
          mimeType: 'multipart/alternative',
          headers: [
            { name: 'From', value: '20four7VA <messenger@messaging.squareup.com>' },
            { name: 'Subject', value: 'You paid an invoice! (#5511-R-0025)' },
          ],
          parts: [
            { mimeType: 'text/html', body: { data: btoa(`<a href="${link}">View invoice</a>` + 'x'.repeat(200_000)) } },
          ],
        },
        internalDate: '1781605800000',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ messages: [], resultSizeEstimate: 0 }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(square) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const messages = await service.fetchInvoiceMessages();

      expect(messages[0].receiptUrl).toBe('https://squareup.com/invoices/1');
    });

    it('ignores a help link beside the Square invoice CTA', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const listResponse = {
        messages: [{ id: 'msg1', threadId: 'thread1' }],
        resultSizeEstimate: 1,
      };
      const link = 'https://squareup.com/invoices/1';
      const square = {
        id: 'msg1',
        threadId: 'thread1',
        payload: {
          mimeType: 'multipart/alternative',
          headers: [
            { name: 'From', value: '20four7VA <messenger@messaging.squareup.com>' },
            { name: 'Subject', value: 'You paid an invoice! (#5511-R-0025)' },
          ],
          parts: [
            { mimeType: 'text/html', body: { data: btoa(`<a href="${link}">View invoice</a><a href="https://squareup.com/help/receipt">Help</a>`) } },
          ],
        },
        internalDate: '1781605800000',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ messages: [], resultSizeEstimate: 0 }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(square) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const messages = await service.fetchInvoiceMessages();

      expect(messages[0].receiptUrl).toBe('https://squareup.com/invoices/1');
    });

    it('caps a very large invoice body so one email cannot exhaust memory', async () => {
      const tokenResponse = {
        access_token: 'test-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };
      const hugeText = 'Total: $1,234.56\n' + 'x'.repeat(200_000);
      const listResponse = {
        messages: [{ id: 'msg1', threadId: 'thread1' }],
        resultSizeEstimate: 1,
      };
      const huge = {
        id: 'msg1',
        threadId: 'thread1',
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'From', value: 'billing@20four7va.com' },
            { name: 'Subject', value: 'Invoice #5511-R-0026' },
          ],
          body: { data: btoa(hugeText) },
        },
        internalDate: '1781605800002',
      };

      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(listResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ messages: [], resultSizeEstimate: 0 }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(huge) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const messages = await service.fetchInvoiceMessages();

      expect(messages).toHaveLength(1);
      expect(messages[0].bodyText.length).toBe(50000);
      expect(messages[0].bodyText).toContain('Total: $1,234.56');
    });
  });

  describe('fetchInvoiceMessages with a Home Depot receipt', () => {
    /** A one-page PDF with one line of text per entry. */
    const pdfWith = (lines: string[]) => {
      const content = `BT /F1 12 Tf 14 TL 50 700 Td ${lines.map((line) => `(${line}) Tj T*`).join(' ')} ET`;
      const objects = [
        '<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
        '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
        `<</Length ${content.length}>>stream\n${content}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
      ];
      let pdf = '%PDF-1.4\n';
      const offsets = objects.map((object, i) => { const at = pdf.length; pdf += `${i + 1} 0 obj${object}endobj\n`; return at; });
      const xref = pdf.length;
      pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
      return pdf;
    };
    const urlSafe = (text: string) => btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const mail = (from: string) => ({
      threadId: 't', payload: {
        mimeType: 'multipart/mixed', headers: [{ name: 'From', value: from }, { name: 'Subject', value: 'Your receipt' }],
        parts: [{ mimeType: 'text/plain', body: { data: btoa('Find attached your receipt.') } }, { mimeType: 'application/pdf', filename: 'Receipt.pdf', body: { attachmentId: 'att' } }],
      },
    });
    const HOME_DEPOT = 'The Home Depot <HomeDepot@order.homedepot.com>';
    const fetchWith = async (mails: Record<string, string>, attachment: (id: string) => string | null) => {
      const fetchMock = vi.fn(async (input: string) => {
        const url = String(input);
        const ok = (value: unknown) => ({ ok: true, json: async () => value });
        if (url.includes('/attachments/')) {
          const data = attachment(url.split('/messages/')[1].split('/')[0]);
          return data === null ? { ok: false, status: 500 } : ok({ data });
        }
        if (url.includes('/messages?')) return ok({ messages: url.includes('homedepot') ? Object.keys(mails).map((id) => ({ id, threadId: 't' })) : [] });
        if (url.includes('/messages/')) return ok(mail(mails[url.split('/messages/')[1].split('?')[0]]));
        return ok({ access_token: 'test-access-token', expires_in: 3600, token_type: 'Bearer' });
      });
      vi.stubGlobal('fetch', fetchMock);
      const service = new EmailContextService(VALID_CREDENTIALS.clientId, VALID_CREDENTIALS.clientSecret, VALID_CREDENTIALS.refreshToken);
      return { messages: await service.fetchInvoiceMessages(), fetchMock };
    };

    it('brings the attached PDF and its text, line by line', async () => {
      const pdf = pdfWith(['12 N Example StPO / Job Name', 'Order Total $65.00']);
      const { messages } = await fetchWith({ m1: HOME_DEPOT }, () => urlSafe(pdf));
      expect(messages[0].pdfText).toMatch(/^12 N Example StPO \/ Job Name\s*\nOrder Total \$65\.00/);
      expect(new TextDecoder().decode(messages[0].pdf!)).toBe(pdf);
    });

    it('leaves out only the email whose attachment could not be read, so the next run reads it again', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { messages } = await fetchWith({ m1: HOME_DEPOT, m2: HOME_DEPOT }, (id) => (id === 'm1' ? null : urlSafe(pdfWith(['x']))));
      expect(messages.map((message) => message.id)).toEqual(['m2']);
    });

    it('keeps an email whose PDF has no readable text', async () => {
      const { messages } = await fetchWith({ m1: HOME_DEPOT }, () => urlSafe('%PDF-1.4 broken'));
      expect([messages.length, messages[0].pdfText]).toEqual([1, '']);
    });

    it('does not open attachments of other senders', async () => {
      const { messages, fetchMock } = await fetchWith({ m1: 'Someone <homedepot.com@example.com>' }, () => urlSafe('%PDF-'));
      expect(messages[0].pdf).toBeNull();
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/attachments/'))).toBe(false);
    });
  });

  describe('addLabel', () => {
    it('reports Gmail 500 when the label create fails', async () => {
      const tokenResponse = { access_token: 'test-access-token', expires_in: 3600, token_type: 'Bearer' };
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ labels: [] }) })
        .mockResolvedValueOnce({ ok: false, status: 500, json: () => Promise.resolve({}) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.addLabel('m1', 'Cotiza/Logged');

      expect(result).toEqual({ ok: false, reason: 'Gmail 500' });
    });

    it('adds the label and marks the message read in one change', async () => {
      const tokenResponse = { access_token: 'test-access-token', expires_in: 3600, token_type: 'Bearer' };
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ labels: [{ id: 'L1', name: 'Cotiza/Logged' }] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({}) });
      vi.stubGlobal('fetch', fetchMock);

      const service = new EmailContextService(
        VALID_CREDENTIALS.clientId,
        VALID_CREDENTIALS.clientSecret,
        VALID_CREDENTIALS.refreshToken,
      );
      const result = await service.addLabel('m1', 'Cotiza/Logged');

      expect(result).toEqual({ ok: true });
      expect(String(fetchMock.mock.calls[2][0])).toContain('/messages/m1/modify');
      expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ addLabelIds: ['L1'], removeLabelIds: ['UNREAD'] });
    });
  });
});