import type { ButtonHTMLAttributes } from 'react';

export type IconButtonIntent = 'neutral' | 'success' | 'danger';

export interface IconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  'aria-label': string;
  intent?: IconButtonIntent;
}

const INTENT_CLASSES: Record<IconButtonIntent, string> = {
  neutral: 'hover:text-slate-900',
  success: 'hover:text-emerald-700 hover:bg-emerald-50',
  danger: 'hover:text-red-700 hover:bg-red-50',
};

export function IconButton({
  intent = 'neutral',
  type = 'button',
  className = '',
  children,
  ...props
}: IconButtonProps) {
  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center text-icon-muted transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${INTENT_CLASSES[intent]} ${className}`.trim()}
      {...props}
    >
      {children}
    </button>
  );
}
