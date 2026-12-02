import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from './ui';

interface ErrorBoundaryState {
  hasError: boolean;
  message?: string;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('HarnessBridge renderer error', error, info);
  }

  private reload = () => {
    this.setState({ hasError: false, message: undefined });
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <section className="page error-boundary" role="alert">
        <span className="page-kicker">页面暂时出现问题</span>
        <h1>这一步没有正常显示</h1>
        <p>你的会话和设置仍然保留在电脑上。可以重新加载页面继续。</p>
        {this.state.message && <pre>{this.state.message}</pre>}
        <Button variant="primary" onClick={this.reload}>重新加载页面</Button>
      </section>
    );
  }
}
