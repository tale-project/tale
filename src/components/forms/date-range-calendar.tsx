'use client';

import { useT } from '@tale/ui/i18n/client';
import { useDateFnsLocale } from '@tale/ui/use-date-fns-locale';
import { addDays, isAfter } from 'date-fns';

import 'react-datepicker/dist/react-datepicker.css';

import { useState } from 'react';
import ReactDatePicker from 'react-datepicker';

import { DatePickerMonthHeader } from './date-picker-month-header';
import { DatePickerCalendarContainer } from './date-picker-popper';

import styles from './date-range-picker.module.css';

export interface DateRangeCalendarProps {
  /** The range that is set, at local midnight. */
  from: Date;
  to: Date;
  /** Both ends are chosen: the first click takes the first, the second the
   * last. */
  onChange: (range: { from: Date; to: Date }) => void;
  /** The latest day that can be chosen. */
  maxDate?: Date;
  /** The most days a range may hold. */
  maxDays?: number;
}

/**
 * A month to choose a first and a last day in — the calendar of the date range
 * picker without its field, for a panel of its own. Arrow keys move between
 * days and Enter takes one.
 */
export function DateRangeCalendar({
  from,
  to,
  onChange,
  maxDate,
  maxDays,
}: DateRangeCalendarProps) {
  const { t } = useT('common');
  const locale = useDateFnsLocale();
  // The first day once it is chosen, until the last one is.
  const [start, setStart] = useState<Date | null>(null);
  const furthest =
    start === null || maxDays === undefined
      ? undefined
      : addDays(start, maxDays - 1);
  const latest =
    furthest !== undefined &&
    (maxDate === undefined || isAfter(maxDate, furthest))
      ? furthest
      : maxDate;

  return (
    <div className={styles.wrapper}>
      <ReactDatePicker
        inline
        selectsRange
        startDate={start ?? from}
        endDate={start === null ? to : null}
        openToDate={to}
        maxDate={latest}
        onChange={([first, last]) => {
          if (first !== null && last !== null) {
            setStart(null);
            onChange({ from: first, to: last });
          } else {
            setStart(first);
          }
        }}
        locale={locale}
        chooseDayAriaLabelPrefix={t('datePicker.chooseDay')}
        disabledDayAriaLabelPrefix={t('datePicker.unavailableDay')}
        monthAriaLabelPrefix={t('datePicker.month')}
        renderCustomHeader={(header) => (
          <DatePickerMonthHeader
            date={header.date}
            locale={locale}
            decreaseMonth={header.decreaseMonth}
            increaseMonth={header.increaseMonth}
            prevMonthButtonDisabled={header.prevMonthButtonDisabled}
            nextMonthButtonDisabled={header.nextMonthButtonDisabled}
          />
        )}
        calendarClassName="shadow-none! ring-0! p-0!"
        calendarContainer={DatePickerCalendarContainer}
      />
    </div>
  );
}
