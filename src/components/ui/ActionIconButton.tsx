import React from 'react';

export interface ActionIconButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** Required programmatic accessible name mapped to aria-label (WCAG 4.1.2 / ARIA14). */
  accessibleLabel: string;
}

export function ActionIconButton({
  accessibleLabel,
  type = 'button',
  children,
  ...rest
}: ActionIconButtonProps) {
  return (
    <button type={type} aria-label={accessibleLabel} {...rest}>
      {children}
    </button>
  );
}
