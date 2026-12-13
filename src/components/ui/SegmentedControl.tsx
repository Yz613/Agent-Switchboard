export interface SegmentedControlOption<T extends string> {
  id: T;
  label: string;
  count?: number;
}

export type SegmentedControlVariant = 'surface' | 'muted' | 'pills' | 'compact';

export interface SegmentedControlProps<T extends string> {
  ariaLabel: string;
  options: readonly SegmentedControlOption<T>[];
  value: T;
  onChange: (value: T) => void;
  variant?: SegmentedControlVariant;
  className?: string;
}

const VARIANT_STYLES: Record<
  SegmentedControlVariant,
  {
    container: string;
    button: string;
    active: string;
    inactive: string;
    badgeActive: string;
    badgeInactive: string;
  }
> = {
  surface: {
    container: 'flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start',
    button: 'px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap',
    active: 'bg-white text-slate-950 shadow-xs',
    inactive: 'text-slate-600 hover:text-slate-900',
    badgeActive: 'font-mono tabular-nums text-slate-400 ml-1',
    badgeInactive: 'font-mono tabular-nums text-slate-400 ml-1',
  },
  muted: {
    container: 'flex items-center gap-1 p-1 bg-slate-200/60 rounded-lg self-start overflow-x-auto max-w-full',
    button:
      'px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer',
    active: 'bg-white text-slate-950 shadow-2xs',
    inactive: 'text-slate-600 hover:text-slate-900',
    badgeActive: 'font-mono tabular-nums text-slate-400 ml-1',
    badgeInactive: 'font-mono tabular-nums text-slate-400 ml-1',
  },
  pills: {
    container: 'flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-3',
    button:
      'px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer inline-flex items-center gap-1.5',
    active: 'bg-slate-900 text-white',
    inactive: 'text-slate-600 hover:text-slate-950 hover:bg-slate-100',
    badgeActive: 'px-1.5 py-0.5 rounded-md text-[11px] font-mono tabular-nums bg-white/20 text-white',
    badgeInactive: 'px-1.5 py-0.5 rounded-md text-[11px] font-mono tabular-nums bg-slate-200/70 text-slate-700',
  },
  compact: {
    container: 'flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-md',
    button: 'px-2 py-1 text-xs font-medium rounded cursor-pointer',
    active: 'bg-white text-slate-950 shadow-2xs',
    inactive: 'text-slate-600',
    badgeActive: 'font-mono tabular-nums text-slate-400 ml-1',
    badgeInactive: 'font-mono tabular-nums text-slate-400 ml-1',
  },
};

export function SegmentedControl<T extends string>({
  ariaLabel,
  options,
  value,
  onChange,
  variant = 'surface',
  className,
}: SegmentedControlProps<T>) {
  const styles = VARIANT_STYLES[variant];
  const containerClassName = className ? `${styles.container} ${className}` : styles.container;

  return (
    <div role="group" aria-label={ariaLabel} className={containerClassName}>
      {options.map((option) => {
        const selected = value === option.id;
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(option.id)}
            className={`${styles.button} ${selected ? styles.active : styles.inactive}`}
          >
            <span>{option.label}</span>
            {option.count !== undefined && (
              <span className={selected ? styles.badgeActive : styles.badgeInactive}>
                {option.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
