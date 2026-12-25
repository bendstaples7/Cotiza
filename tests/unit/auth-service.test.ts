// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { createMockD1, configurePrepareResults } from './helpers/mock-d1.js';
import type { MockD1Database } from './helpers/mock-d1.js';
import { AuthService } from '../../worker/src/services/auth-service.js';
import { PlatformError } from '../../worker/src/errors/platform-error.js';
import { Hono } from 'hono';
import authRoutes from '../../worker/src/routes/auth.js';
import { errorHandler } from '../../worker/src/middleware/error-handler.js';
import { googleTokens } from './helpers/google-token.js';

let googleToken: Awaited<ReturnType<typeof googleTokens>>;
beforeAll(async () => { googleToken = await googleTokens(); });
afterAll(() => { vi.unstubAllGlobals(); });
const userRow = { id: 'user-1', email: 'bob@chicago-reno.com', name: 'bob', created_at: '2024-01-01T00:00:00Z', last_active_at: '2024-01-01T00:00:00Z' };

describe('AuthService', () => {
  let db: MockD1Database;
  let service: AuthService;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMockD1();
    service = new AuthService(db as unknown as D1Database);
  });

  describe('initiateAuth()', () => {
    it('refuses a Google account outside the company, and touches nothing', async () => {
      const outside = await googleToken({ email: 'person@gmail.com', hd: undefined });
      await expect(service.initiateAuth(outside)).rejects.toThrow('Sign in with your chicago-reno.com Google account.');
      await expect(service.initiateAuth('')).rejects.toThrow(PlatformError);
      expect(db.prepare).not.toHaveBeenCalled();
    });

    it('POST /login answers 401 without a company Google account and signs in with one', async () => {
      const app = new Hono().route('/api/auth', authRoutes as never);
      app.onError(errorHandler as never);
      const login = (body: object) => app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, { DB: db } as never);
      expect((await login({ email: 'bob@chicago-reno.com' })).status).toBe(401);
      db = createMockD1();
      configurePrepareResults(db, [{ run: {} }, { first: userRow }, { run: {} }, { run: {} }, { run: {} }]);
      const ok = await login({ credential: await googleToken({ email: 'bob@chicago-reno.com' }) });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ user: { email: 'bob@chicago-reno.com' }, token: expect.any(String) });
    });

    it('creates user_settings row on first login', async () => {
      configurePrepareResults(db, [
        { run: { success: true } },
        {
          first: {
            id: 'user-1', email: 'bob@chicago-reno.com', name: 'bob',
            created_at: '2024-01-01T00:00:00Z', last_active_at: '2024-01-01T00:00:00Z',
          },
        },
        { run: { success: true } },
        { run: { success: true } },
      ]);

      await service.initiateAuth(await googleToken({ email: 'bob@chicago-reno.com' }));

      // Third prepare call should be the user_settings INSERT
      expect(db.prepare).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO user_settings'),
      );
    });
  });

  describe('verifySession()', () => {
    it('returns null for empty token', async () => {
      const result = await service.verifySession('');
      expect(result).toBeNull();
    });

    it('returns null for non-existent token', async () => {
      configurePrepareResults(db, [{ first: null }]);
      const result = await service.verifySession('bad-token');
      expect(result).toBeNull();
    });

    it('returns null and deletes expired session', async () => {
      const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
      configurePrepareResults(db, [
        {
          first: {
            session_id: 'sess-1', last_active_at: expired,
            id: 'user-1', email: 'a@chicago-reno.com', name: 'a',
            created_at: '2024-01-01T00:00:00Z', user_last_active: expired,
          },
        },
        { run: { success: true } },
      ]);

      const result = await service.verifySession('some-token');
      expect(result).toBeNull();
      expect(db.prepare).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM sessions'),
      );
    });

    it('returns user and touches session for valid token', async () => {
      const recent = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      configurePrepareResults(db, [
        {
          first: {
            session_id: 'sess-2', last_active_at: recent,
            id: 'user-2', email: 'b@chicago-reno.com', name: 'b',
            created_at: '2024-01-01T00:00:00Z', user_last_active: recent,
          },
        },
        { run: { success: true } },
      ]);

      const result = await service.verifySession('valid-token');
      expect(result).not.toBeNull();
      expect(result!.email).toBe('b@chicago-reno.com');
      expect(db.prepare).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE sessions SET last_active_at'),
      );
    });
  });

  describe('logout()', () => {
    it('deletes the session by token', async () => {
      configurePrepareResults(db, [{ run: { success: true } }]);
      await service.logout('my-token');
      expect(db.prepare).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM sessions WHERE token'),
      );
    });
  });
});
