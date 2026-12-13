import React from 'react';

export type ActionControlTone = 'primary' | 'neutral' | 'danger';

const TONE_CLASSES: Record<ActionControlTone, string> = {
  primary: 'text-blue-700 hover:text-blue-800',
  neutral: 'text-slate-900 hover:text-blue-700',
  danger: 'text-red-700 hover:text-red-800',
};

function getActionControlClasses({
  tone = 'primary',
  compact = false,
  className,
}: {
  tone?: ActionControlTone;
  compact?: boolean;
  className?: string;
}): string {
  return [
    'min-h-6 min-w-6 inline-flex items-center py-1 text-xs transition-colors whitespace-nowrap rounded-md',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600',
    TONE_CLASSES[tone],
    compact ? '-my-1' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');
}

export interface ActionButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  tone?: ActionControlTone;
  compact?: boolean;
}

export const ActionButton = React.forwardRef<HTMLButtonElement, ActionButtonProps>(
  function ActionButton(
    { type = 'button', tone = 'primary', compact = false, className, ...props },
    ref,
  ) {
    const classes = getActionControlClasses({
      tone,
      compact,
      className: ['cursor-pointer', className].filter(Boolean).join(' '),
    });

    return <button ref={ref} type={type} className={classes} {...props} />;
  },
);

export interface ActionLinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
  tone?: ActionControlTone;
  compact?: boolean;
}

export const ActionLink = React.forwardRef<HTMLAnchorElement, ActionLinkProps>(
  function ActionLink({ tone = 'primary', compact = false, className, ...props }, ref) {
    const classes = getActionControlClasses({ tone, compact, className });

    return <a ref={ref} className={classes} {...props} />;
  },
);
