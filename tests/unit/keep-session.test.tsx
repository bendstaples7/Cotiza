import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AuthProvider, useAuth } from '../../client/src/AuthContext';
import { getToken, setToken } from '../../client/src/api';

const Shown = () => {
  const { loading, user } = useAuth();
  return <p>{loading ? 'Loading' : user ? 'Signed in' : 'Signed out'}</p>;
};

describe('a saved session', () => {
  beforeEach(() => setToken('saved-session'));
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it.each<[string, () => Promise<Response>]>([
    ['the connection drops', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the server has an error', async () => new Response('', { status: 503 })],
  ])('is kept when %s', async (_name, reply) => {
    vi.stubGlobal('fetch', vi.fn(reply));
    render(<AuthProvider><Shown /></AuthProvider>);
    expect(await screen.findByText('Signed out')).toBeInTheDocument();
    expect(getToken()).toBe('saved-session');
  });

  it('is removed when the server says it is no longer valid', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ valid: false }, { status: 401 })));
    render(<AuthProvider><Shown /></AuthProvider>);
    expect(await screen.findByText('Signed out')).toBeInTheDocument();
    expect(getToken()).toBeNull();
  });
});
