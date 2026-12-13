import type { ReactNode } from 'react';

export interface InlineFeedbackProps {
  variant: 'error' | 'status';
  layout?: 'banner' | 'text';
  message: ReactNode | null | undefined;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function InlineFeedback({
  variant,
  layout = 'banner',
  message,
  icon,
  action,
  className = '',
}: InlineFeedbackProps) {
  const hasMessage = message !== null && message !== undefined && message !== '';
  const textSizeClass = /\btext-(xs|sm|base|lg)\b/.test(className) ? '' : 'text-xs';
  const paddingClass = /\bp-\S+/.test(className) ? '' : 'p-3';
  const radiusClass = /\brounded(-\S+)?\b/.test(className) ? '' : 'rounded-lg';

  if (variant === 'error') {
    if (!hasMessage) return null;

    if (layout === 'text') {
      return (
        <p role="alert" className={`${textSizeClass} text-red-700 ${className}`.trim()}>
          {message}
        </p>
      );
    }

    return (
      <div
        role="alert"
        className={`${paddingClass} ${radiusClass} border border-red-200 bg-red-50 ${textSizeClass} text-red-800 ${
          action ? 'flex items-center justify-between gap-4' : icon ? 'flex items-center gap-2' : ''
        } ${className}`.trim()}
      >
        {icon || action ? (
          <>
            <div className={icon ? 'flex items-center gap-2 min-w-0' : 'min-w-0'}>
              {icon}
              <span className="break-words">{message}</span>
            </div>
            {action}
          </>
        ) : (
          message
        )}
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={hasMessage ? undefined : 'sr-only'}
    >
      {hasMessage &&
        (layout === 'text' ? (
          <p className={`${textSizeClass} text-emerald-800 ${className}`.trim()}>{message}</p>
        ) : (
          <div
            className={`${paddingClass} ${radiusClass} border border-emerald-200 bg-emerald-50 ${textSizeClass} text-emerald-800 flex items-center gap-2 ${className}`.trim()}
          >
            {icon}
            <span className="break-words">{message}</span>
            {action}
          </div>
        ))}
    </div>
  );
}
