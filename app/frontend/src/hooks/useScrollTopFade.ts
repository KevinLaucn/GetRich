import { useEffect, type RefObject } from 'react';
import './scroll-top-fade.css';

/** Let scrolling content dissolve into the surface instead of painting a shadow over it. */
export function useScrollTopFade(scrollRef: RefObject<HTMLElement | null>, viewKey: unknown) {
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const update = () => {
      const distance = Math.max(0, element.scrollTop);
      element.toggleAttribute('data-scroll-top-fade', distance > 0);
      if (distance > 0) {
        element.style.setProperty('--scroll-top-distance', `${distance}px`);
      } else {
        element.style.removeProperty('--scroll-top-distance');
      }
    };
    update();
    element.addEventListener('scroll', update, { passive: true });
    return () => {
      element.removeEventListener('scroll', update);
      element.removeAttribute('data-scroll-top-fade');
      element.style.removeProperty('--scroll-top-distance');
    };
  }, [scrollRef, viewKey]);
}
