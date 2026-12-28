import React from 'react';

interface State {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // Keep the crash local and visible for debugging without any telemetry.
    console.error('[AI Agent Studio] render error', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    const ar = typeof document !== 'undefined' && document.documentElement.lang === 'ar';
    return (
      <div className="crash-screen" role="alert">
        <div className="crash-card">
          <div className="crash-logo">!</div>
          <h1>{ar ? 'حدث خطأ في الواجهة' : 'Something broke in the interface'}</h1>
          <p>{ar ? 'أعد تحميل الصفحة. محادثاتك وإعداداتك محفوظة محلياً بأمان.' : 'Reload the page. Your chats and settings are safely stored locally.'}</p>
          <pre className="crash-detail" dir="ltr">
            {String(this.state.error?.message || this.state.error)}
          </pre>
          <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
            {ar ? 'إعادة التحميل' : 'Reload'}
          </button>
        </div>
      </div>
    );
  }
}
