import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { GOOGLE_SIGN_IN_CLIENT_ID } from 'shared';
import LoginPage from '../../client/src/pages/LoginPage';

const login = vi.fn().mockResolvedValue(undefined);
vi.mock('../../client/src/AuthContext', () => ({ useAuth: () => ({ login, error: null, clearError: () => undefined }) }));

const open = () => render(
  <MemoryRouter initialEntries={['/login']}>
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/dashboard" element={<p>Dashboard</p>} />
    </Routes>
  </MemoryRouter>,
);
const googleScript = () => document.head.querySelector('script[src="https://accounts.google.com/gsi/client"]')!;

describe('LoginPage', () => {
  it('signs in with the account picked at Google and opens the dashboard', async () => {
    const initialize = vi.fn();
    const renderButton = vi.fn();
    window.google = { accounts: { id: { initialize, renderButton } } };
    open();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.load(googleScript());
    expect(renderButton).toHaveBeenCalledWith(expect.any(HTMLElement), expect.anything());
    const config = initialize.mock.calls[0][0];
    expect(config).toMatchObject({ client_id: GOOGLE_SIGN_IN_CLIENT_ID, hd: 'chicago-reno.com' });
    config.callback({ credential: 'token-from-google' });
    await waitFor(() => expect(screen.getByText('Dashboard')).toBeInTheDocument());
    expect(login).toHaveBeenCalledWith('token-from-google');
    expect(document.head.querySelector('script[src*="gsi"]')).toBeNull();
  });

  it('says so when Google sign-in does not load', () => {
    open();
    fireEvent.error(googleScript());
    expect(screen.getByRole('alert')).toHaveTextContent('Google sign-in did not load.');
  });
});
