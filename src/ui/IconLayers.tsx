import type { CSSProperties, ReactNode } from "react";

/**
 * An icon whose parts move on their own, each part an <svg> of its own over
 * the others (.icon-layers in global.css). WebKit animates a whole <svg> on
 * the GPU, but moving a shape inside one lays out and paints the icon again on
 * every frame, for as long as its tile is on screen.
 */
export function IconLayers({ className, width, height = width, children }: { className?: string; width: number; height?: number; children: ReactNode }) {
  const style: CSSProperties = { width, height };
  return <span className={`icon-layers${className ? ` ${className}` : ""}`} style={style} aria-hidden="true">{children}</span>;
}
