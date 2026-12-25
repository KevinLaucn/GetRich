import { Component, type ReactNode } from 'react';
import { CircleAlert } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert';
import { Button } from '@/components/ui/button';

interface Props {
  label: string;
  resetKey: string;
  children: ReactNode;
}
interface State {
  resetKey: string;
  failure: 'chunk' | 'render' | null;
}

/** React.lazy retains a rejected import. Retry rendering only non-chunk errors;
 * an unavailable hashed chunk requires a user-confirmed document reload.
 * No automatic reload: another route may have unsaved work. */
export function workspaceRouteFailure(error: unknown): 'chunk' | 'render' {
  if (error instanceof Error && (
    error.name === 'ChunkLoadError' ||
    /failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module|loading chunk .* failed|unable to preload css/i.test(error.message)
  )) return 'chunk';
  return 'render';
}

export class WorkspaceRouteBoundary extends Component<Props, State> {
  state: State = { resetKey: this.props.resetKey, failure: null };

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { resetKey: props.resetKey, failure: null };
  }

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { failure: workspaceRouteFailure(error) };
  }

  render() {
    const { failure } = this.state;
    if (!failure) return this.props.children;
    return (
      <div className="m-4 min-w-0 max-w-full" data-workspace-route-error={failure}>
        <Alert variant="warning">
          <CircleAlert aria-hidden="true" />
          <AlertTitle>未能加载{this.props.label}</AlertTitle>
          <AlertDescription>
            <p>{failure === 'chunk'
              ? '页面资源暂时不可用，可能是网络中断或应用已更新。请先保存其他页面尚未提交的内容，再刷新页面。'
              : '此页面发生异常。你可以切换至其他页面，或重试当前页面。'}</p>
            <div className="flex flex-wrap gap-2">
              {failure === 'render' && <Button type="button" size="sm" variant="outline" onClick={() => this.setState({ failure: null })}>重试</Button>}
              <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>刷新页面</Button>
            </div>
          </AlertDescription>
        </Alert>
      </div>
    );
  }
}
