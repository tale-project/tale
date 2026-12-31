'use client';

import { cn } from '@tale/ui/cn';
import { SegmentedControl } from '@tale/ui/segmented-control';
import { Select } from '@tale/ui/select';

interface MetricsSwitchProps<Value extends string> {
  /** What is switched, for assistive technology: "Shown in the chart". */
  label: string;
  value: Value;
  options: readonly { value: Value; label: string }[];
  onValueChange: (value: Value) => void;
  className?: string;
}

/**
 * Chooses what a chart shows: every choice in view where its card has the room,
 * a select where it has not. The nearest size container decides, not the
 * window, since a card can be half a page wide.
 */
export function MetricsSwitch<Value extends string>({
  label,
  value,
  options,
  onValueChange,
  className,
}: MetricsSwitchProps<Value>) {
  const change = (next: string) => {
    const option = options.find((entry) => entry.value === next);
    if (option !== undefined) onValueChange(option.value);
  };
  return (
    <>
      <div className={cn('hidden @xl:block', className)}>
        <SegmentedControl
          aria-label={label}
          value={value}
          options={[...options]}
          onValueChange={change}
          className="[&>button]:whitespace-nowrap"
        />
      </div>
      <div className="w-full min-w-0 @xl:hidden">
        <Select
          aria-label={label}
          value={value}
          options={[...options]}
          onValueChange={change}
        />
      </div>
    </>
  );
}
