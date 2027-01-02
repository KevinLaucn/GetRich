import { useMemo, useState } from 'react';
import {
  Background,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type XYPosition,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { CircleCheck, LayoutGrid, Maximize, Minus, Plus, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type {
  RoutineDefinition,
  RoutineNode,
  RoutinePreview,
  RoutineTrigger,
} from '@/generated/api/types.gen';
import { actions, caption, triggers } from './catalog';
import { arrange, entry, limit, positions, reparent, type Outlet } from './graph';

type FlowNode = Node<
  {
    trigger: RoutineTrigger;
    step?: RoutineNode;
    visited: boolean;
    isFull: boolean;
    add: (outlet: Outlet) => void;
    configure: (step?: RoutineNode) => void;
  },
  'routine'
>;

const branches = ['next', 'otherwise'] as const;
const normal = ['next'] as const;

function Block({ id, data }: NodeProps<FlowNode>) {
  const { step, trigger, visited, add, configure } = data;
  const { icon: Icon, title, tone } = step ? actions[step.kind] : triggers[trigger.kind];
  const summary = caption(trigger, step);
  const condition = step?.kind === 'condition';
  return (
    <div className="relative">
      {step ? (
        <Handle type="target" position={Position.Left} />
      ) : (
        <Zap
          className="absolute top-1/2 right-full mr-2 size-4 -translate-y-1/2 text-warning"
          aria-hidden
        />
      )}
      <Button
        variant="outline"
        className="size-20 cursor-grab active:cursor-grabbing"
        aria-label={'设置' + title}
        title={summary}
        onClick={(event) => {
          if (event.detail === 0) configure(step);
        }}
      >
        <Icon aria-hidden className={'size-8 ' + tone} />
      </Button>
      {visited && (
        <CircleCheck
          aria-label="试运行已通过"
          className="absolute -top-2 -right-2 size-5 rounded-full bg-background text-success"
        />
      )}
      <div className="absolute top-full left-1/2 mt-2 grid w-44 -translate-x-1/2 gap-1 text-center">
        <span className="text-sm font-medium">{title}</span>
        <span className="truncate text-xs text-muted-foreground" title={summary}>
          {summary}
        </span>
      </div>
      {(condition ? branches : normal).map((port) => {
        const top = condition ? (port === 'next' ? '25%' : '75%') : '50%';
        const branch = condition ? (port === 'next' ? '是' : '否') : '';
        return (
          <div key={port}>
            <Handle
              type="source"
              position={Position.Right}
              id={port}
              style={{ top }}
              isConnectableStart={Boolean(step && !step[port])}
            />
            <div className="absolute left-full ml-3 -translate-y-1/2" style={{ top }}>
              <Button
                size={condition ? 'xs' : 'icon-xs'}
                variant="outline"
                className="nodrag"
                disabled={data.isFull}
                aria-label={title + ' · ' + branch + '添加下一步'}
                title={(step ? step[port] : true) ? '在连线中插入步骤' : '添加下一步'}
                onClick={(event) => {
                  event.stopPropagation();
                  add({ id, port });
                }}
              >
                {branch}
                <Plus />
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

const nodeTypes = { routine: Block };
const fitOptions = { maxZoom: 1, padding: 0.38 };

interface CanvasProps {
  definition: RoutineDefinition;
  preview?: RoutinePreview;
  change: (next: RoutineDefinition) => void;
  add: (outlet: Outlet) => void;
  configure: (step?: RoutineNode) => void;
}

function Diagram({ definition, preview, change, add, configure }: CanvasProps) {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const [drag, setDrag] = useState<{ id: string; position: XYPosition } | null>(null);
  const layout = useMemo(() => positions(definition), [definition]);
  const visited = new Set(preview?.steps.map((step) => step.nodeId));
  const nodes: FlowNode[] = [undefined, ...definition.nodes].map((step) => {
    const id = step?.id ?? entry.id;
    return {
      id,
      type: 'routine',
      draggable: !!step,
      focusable: false,
      position: drag?.id === id ? drag.position : (layout.get(id) ?? { x: 0, y: 0 }),
      data: {
        trigger: definition.trigger,
        step,
        visited: step ? visited.has(id) : !!preview,
        isFull: definition.nodes.length >= limit,
        add,
        configure,
      },
    };
  });
  const edges: Edge[] = nodes.flatMap(({ id, data }) => {
    const step = data.step;
    return (step?.kind === 'condition' ? branches : normal).flatMap((port) => {
      const target = step ? step[port] : definition.first;
      if (!target) return [];
      const color = visited.has(target) ? 'var(--success)' : 'var(--primary)';
      return [
        {
          id: id + port,
          source: id,
          sourceHandle: port,
          target,
          style: { stroke: color },
          markerEnd: { type: MarkerType.ArrowClosed, color },
        },
      ];
    });
  });

  return (
    <ReactFlow<FlowNode>
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      fitView
      fitViewOptions={fitOptions}
      minZoom={0.2}
      maxZoom={2}
      deleteKeyCode={null}
      nodesFocusable={false}
      edgesFocusable={false}
      elementsSelectable={false}
      zoomOnDoubleClick={false}
      className="bg-muted/30"
      onNodeClick={(_, node) => configure(node.data.step)}
      onNodesChange={(changes) => {
        for (const item of changes) {
          if (item.type === 'position' && item.dragging && item.position)
            setDrag({ id: item.id, position: item.position });
        }
      }}
      onNodeDragStop={(_, node) => {
        setDrag(null);
        change({
          ...definition,
          nodes: definition.nodes.map((n) =>
            n.id === node.id
              ? { ...n, x: Math.round(node.position.x), y: Math.round(node.position.y) }
              : n,
          ),
        });
      }}
      isValidConnection={({ source, sourceHandle, target }) =>
        !!source &&
        !!target &&
        (sourceHandle === 'next' || sourceHandle === 'otherwise') &&
        reparent(definition, { id: source, port: sourceHandle }, target) !== definition
      }
      onConnect={({ source, sourceHandle, target }) => {
        if (sourceHandle === 'next' || sourceHandle === 'otherwise') {
          change(reparent(definition, { id: source, port: sourceHandle }, target));
        }
      }}
    >
      <Background color="var(--border)" />
      <Panel position="top-left">
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            change(arrange(definition));
            requestAnimationFrame(() => void fitView(fitOptions));
          }}
        >
          <LayoutGrid />
          自动排列
        </Button>
      </Panel>
      <Panel position="bottom-left" className="flex gap-1">
        <Button variant="outline" size="icon-sm" aria-label="放大" onClick={() => void zoomIn()}>
          <Plus />
        </Button>
        <Button variant="outline" size="icon-sm" aria-label="缩小" onClick={() => void zoomOut()}>
          <Minus />
        </Button>
        <Button
          variant="outline"
          size="icon-sm"
          aria-label="适应画布"
          onClick={() => void fitView(fitOptions)}
        >
          <Maximize />
        </Button>
      </Panel>
    </ReactFlow>
  );
}

export function RoutineCanvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <Diagram {...props} />
    </ReactFlowProvider>
  );
}
