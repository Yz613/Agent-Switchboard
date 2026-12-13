import React from 'react';
import { ExternalLink } from 'lucide-react';

export interface ExternalAgentLinkProps
  extends Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'target' | 'rel' | 'children'> {
  href: string;
  /** Required target agent name exposed to assistive technology alongside new-tab context. */
  agentName: string;
  /** Optional class override for the decorative external-link icon. */
  iconClassName?: string;
}

export function ExternalAgentLink({
  href,
  agentName,
  className = 'inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap',
  iconClassName = 'w-3 h-3',
  ...rest
}: ExternalAgentLinkProps) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      {...rest}
    >
      <span>Open</span>
      <span className="sr-only">{` ${agentName} (opens in new tab)`}</span>
      <ExternalLink className={iconClassName} aria-hidden="true" />
    </a>
  );
}
