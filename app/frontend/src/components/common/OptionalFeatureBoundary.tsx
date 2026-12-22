import { Component, Suspense, type ReactNode } from 'react';
import { notify } from './notifications';

interface OptionalFeatureBoundaryProps {
  label: string;
  fallback?: ReactNode;
  onFailure?: () => void;
  children: ReactNode;
}

// A failed lazy import (for example, an open tab across image upgrades)
// must not unmount the app or drop an unsaved composer outside this boundary.
export class OptionalFeatureBoundary extends Component<
  OptionalFeatureBoundaryProps,
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    const { label, onFailure } = this.props;
    notify.error({
      title: `未能加载${label}`,
      description: '请先保存正在编辑的内容，再刷新页面或重新打开应用。',
      dedupeKey: `optional-feature:${label}`,
    });
    onFailure?.();
  }

  render() {
    if (this.state.failed) return null;
    return <Suspense fallback={this.props.fallback ?? null}>{this.props.children}</Suspense>;
  }
}
