import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { GOOGLE_SIGN_IN_CLIENT_ID } from 'shared';
import { useAuth } from '../AuthContext';

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (config: { client_id: string; hd: string; callback: (answer: { credential: string }) => void }) => void;
          renderButton: (parent: HTMLElement, options: { theme: string; size: string; width: number }) => void;
        };
      };
    };
  }
}

export default function LoginPage() {
  const { login, error, clearError } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const expired = searchParams.get('expired') === '1';

  const [loadError, setLoadError] = useState<string | null>(null);
  const buttonRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onerror = () => setLoadError('Google sign-in did not load. Reload the page to try again.');
    script.onload = () => {
      window.google!.accounts.id.initialize({
        client_id: GOOGLE_SIGN_IN_CLIENT_ID,
        hd: 'chicago-reno.com',
        callback: async ({ credential }) => {
          clearError();
          try {
            await login(credential);
            navigate('/dashboard', { replace: true });
          } catch {
            // error is set in AuthContext
          }
        },
      });
      window.google!.accounts.id.renderButton(buttonRef.current!, { theme: 'outline', size: 'large', width: 280 });
    };
    document.head.appendChild(script);
    return () => {
      script.onload = null;
      script.remove();
    };
    // Google's button is set up once, when the page opens.
  }, []);

  const displayError = loadError ?? (error ? error.message : null);


  return (
    <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh', background: '#0a1e24' }}>
      <main style={{ background: '#fff', padding: '2rem', borderRadius: 8, width: 380, maxWidth: '100%', boxSizing: 'border-box' }}>
        <h1 style={{ margin: '0 0 0.25rem', fontSize: '1.4rem' }}>Cotiza</h1>
        <p style={{ margin: '0 0 1.5rem', color: '#666', fontSize: '0.9rem' }}>Sign in to Cotiza</p>

        {expired && !displayError && (
          <div role="alert" style={{ background: '#fff3e0', color: '#e65100', padding: '0.6rem 0.75rem', borderRadius: 4, marginBottom: '1rem', fontSize: '0.85rem' }}>
            Your session has expired. Please log in again.
          </div>
        )}

        {displayError && (
          <div role="alert" style={{ background: '#fdecea', color: '#c62828', padding: '0.6rem 0.75rem', borderRadius: 4, marginBottom: '1rem', fontSize: '0.85rem' }}>
            {displayError}
            {error?.actions && error.actions.length > 0 && (
              <ul style={{ margin: '0.4rem 0 0', paddingLeft: '1.2rem' }}>
                {error.actions.map((a, i) => <li key={i}>{a}</li>)}
              </ul>
            )}
          </div>
        )}

        <div ref={buttonRef} style={{ minHeight: 44 }} />
      </main>
    </div>
  );
}
