export interface CapacityBarProps {
  label: string;
  running: number;
  max: number;
  size?: 'sm' | 'md';
  tone?: 'blue' | 'slate';
  className?: string;
}

export function CapacityBar({
  label,
  running,
  max,
  size = 'sm',
  tone = 'blue',
  className,
}: CapacityBarProps) {
  const safeMax = Math.max(1, max);
  const safeRunning = Math.max(0, running);
  const utilization = Math.min(100, Math.round((safeRunning / safeMax) * 100));
  const valueText = `${utilization}% (${safeRunning} of ${safeMax} tasks running)`;

  const trackHeight = size === 'md' ? 'h-1.5' : 'h-1';
  const trackClassName = [
    trackHeight,
    'w-full bg-slate-100 rounded-full overflow-hidden',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const fillColor =
    utilization >= 100
      ? 'bg-red-600'
      : utilization >= 75
        ? 'bg-amber-500'
        : tone === 'slate'
          ? 'bg-slate-900'
          : safeRunning > 0
            ? 'bg-blue-600'
            : 'bg-slate-200';

  const fillWidth =
    tone === 'blue' ? Math.max(safeRunning > 0 ? 12 : 0, utilization) : utilization;

  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={utilization}
      aria-valuetext={valueText}
      className={trackClassName}
    >
      <div
        aria-hidden="true"
        className={`h-full rounded-full ${fillColor}`}
        style={{ width: `${fillWidth}%` }}
      />
    </div>
  );
}
