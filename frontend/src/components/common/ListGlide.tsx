export interface GlideHoverState {
  id?: string;
  y: number;
  height: number;
  x?: number;
  width?: number;
  visible: boolean;
  gliding?: boolean;
}

export interface ListGlideProps {
  hover?: GlideHoverState | null;
  className?: string;
}

export function ListGlide({ hover, className = '' }: ListGlideProps) {
  return (
    <span
      className={className ? 'list-glide ' + className : 'list-glide'}
      aria-hidden="true"
      data-visible={!!hover?.visible}
      data-gliding={!!hover?.gliding && !!hover?.visible}
      style={
        hover
          ? {
              height: hover.height,
              ...(hover.x == null
                ? { transform: `translateY(${hover.y}px)` }
                : {
                    left: 0,
                    right: 'auto',
                    width: hover.width,
                    transform: `translate(${hover.x}px, ${hover.y}px)`,
                  }),
            }
          : undefined
      }
    />
  );
}
