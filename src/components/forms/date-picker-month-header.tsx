'use client';

import { Button } from '@tale/ui/button';
import { useT } from '@tale/ui/i18n/client';
import { Text } from '@tale/ui/text';
import { format, type Locale } from 'date-fns';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { memo } from 'react';

/** The month above a calendar's days, with a step either way. */
interface DatePickerMonthHeaderProps {
  date: Date;
  locale: Locale;
  decreaseMonth: () => void;
  increaseMonth: () => void;
  prevMonthButtonDisabled: boolean;
  nextMonthButtonDisabled: boolean;
}

export const DatePickerMonthHeader = memo(function DatePickerMonthHeader({
  date,
  locale,
  decreaseMonth,
  increaseMonth,
  prevMonthButtonDisabled,
  nextMonthButtonDisabled,
}: DatePickerMonthHeaderProps) {
  const { t } = useT('common');
  return (
    <div className="mb-2 flex items-center justify-between px-1">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={prevMonthButtonDisabled}
        aria-label={t('datePicker.previousMonth')}
        onClick={decreaseMonth}
        className="hover:bg-accent size-6 p-0"
      >
        <ChevronLeft className="text-foreground size-3.5" aria-hidden="true" />
      </Button>
      <Text>{format(date, 'LLLL yyyy', { locale })}</Text>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={nextMonthButtonDisabled}
        aria-label={t('datePicker.nextMonth')}
        onClick={increaseMonth}
        className="hover:bg-accent size-6 p-0"
      >
        <ChevronRight className="text-foreground size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
});
