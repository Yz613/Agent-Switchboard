import type { HTMLAttributes } from 'react';

export type MutedTextSurface = 'default' | 'white';
export type MutedTextElement = 'span' | 'p' | 'div';

export interface MutedTextProps extends HTMLAttributes<HTMLElement> {
  as?: MutedTextElement;
  surface?: MutedTextSurface;
}

export function MutedText({
  as: Component = 'span',
  surface = 'default',
  className = '',
  children,
  ...props
}: MutedTextProps) {
  const colorClass = surface === 'white' ? 'text-fg-subtle' : 'text-fg-muted';

  return (
    <Component className={`${colorClass} ${className}`.trim()} {...props}>
      {children}
    </Component>
  );
}
