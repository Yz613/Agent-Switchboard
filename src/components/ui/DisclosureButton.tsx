import type { ButtonHTMLAttributes } from 'react';

export interface DisclosureButtonProps
  extends Omit<
    ButtonHTMLAttributes<HTMLButtonElement>,
    'type' | 'onClick' | 'aria-expanded' | 'aria-controls'
  > {
  expanded: boolean;
  controlsId: string;
  onToggle: () => void;
}

export function DisclosureButton({
  expanded,
  controlsId,
  onToggle,
  children,
  ...rest
}: DisclosureButtonProps) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={controlsId}
      onClick={onToggle}
      {...rest}
    >
      {children}
    </button>
  );
}
