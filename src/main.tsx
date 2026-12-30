import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

/**
 * If anything in the studio ever throws (a browser quirk, a dead worker), show
 * a way back instead of a blank page.
 */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[stretchstudio]', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: '#08080a',
          color: '#f6f6f2',
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
          textAlign: 'center',
        }}
      >
        <div style={{ maxWidth: 460 }}>
          <h1 style={{ fontSize: 26, marginBottom: 12 }}>That tab ran out of room</h1>
          <p style={{ color: '#9a9aa6', lineHeight: 1.65, fontSize: 14, marginBottom: 22 }}>
            The stretch engine stopped unexpectedly. Nothing was uploaded anywhere — just reload and try the clip
            again, ideally at 720×1280 if it is long or heavy.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              padding: '13px 22px',
              borderRadius: 12,
              border: 0,
              background: '#d4ff3f',
              color: '#0a0a0c',
              fontWeight: 700,
              fontSize: 14,
              cursor: 'pointer',
            }}
          >
            Reload StretchStudio
          </button>
        </div>
      </div>
    );
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
