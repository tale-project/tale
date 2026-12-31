import type { ReactNode } from 'react';

import { SettingsPage } from '@/app/features/settings/components/settings-page';

/**
 * Where a metrics page stands in the settings: across the full pane, since
 * cards, a chart and tables need more than the measure the forms share — and
 * without the forms' rows, so a control in a chart's head is as wide as what it
 * says, not as wide as a field.
 */
export function MetricsPane({ children }: { children: ReactNode }) {
  return (
    <SettingsPage fullWidth data-field-layout="stacked">
      {children}
    </SettingsPage>
  );
}
