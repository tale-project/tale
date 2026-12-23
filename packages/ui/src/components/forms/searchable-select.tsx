'use client';

import * as PopoverPrimitive from '@radix-ui/react-popover';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { cn } from '@tale/ui/cn';
import { Description } from '@tale/ui/description';
import { useT } from '@tale/ui/i18n/client';
import { SkeletonBox } from '@tale/ui/skeleton';
import { Text } from '@tale/ui/text';
import { TooltipContent } from '@tale/ui/tooltip';
import { useVirtualList } from '@tale/ui/use-virtual-list';
import { Check, ChevronDown, Circle, Search, XCircle } from 'lucide-react';
import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  type RefCallback,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';

import { useTriggerTooltipGuard } from '../../hooks/use-trigger-tooltip-guard';
import { FieldShell } from './field-shell';
import { Label } from './label';
import { OPTION_ROW_CLASSES, OPTION_ROW_INSET } from './option-row';
import { selectTriggerClasses } from './select';

export interface SearchableSelectOption {
  value: string;
  label: string;
  /**
   * Optional inline badge rendered right after the label (e.g. a provider
   * tag on a model row). Wraps onto a second line when the label is long.
   */
  labelBadge?: ReactNode;
  description?: string;
  disabled?: boolean;
  /** Opaque visual group key; differing adjacent groups get a divider. */
  group?: string;
  /** Non-selectable section header row (skipped by keyboard navigation). */
  isSectionHeader?: boolean;
  /**
   * Overrides the `value`-derived selected state, for a picker that carries
   * more than one selection dimension and so has no single controlled
   * `value` — each row says for itself whether it is the current pick.
   */
  selected?: boolean;
  /**
   * Survives the search filter, so the row stays on screen whatever the
   * query — for an action pinned under the results ("Add <query> as a
   * contact") or for the selected row when the list is a server-side search
   * that no longer contains it. Pinned rows do not count towards the empty
   * state, so `emptyText` still reports that nothing matched.
   */
  alwaysVisible?: boolean;
}

export interface SearchableSelectProps {
  /** The currently selected value */
  value: string | null;
  /** Called when the user selects an option */
  onValueChange: (value: string) => void;
  /** Array of options to display */
  options: ReadonlyArray<SearchableSelectOption>;
  /**
   * Custom trigger element. If omitted, a default trigger visually identical
   * to `Select` is rendered using `label`, `placeholder`, `size`, etc.
   */
  trigger?: ReactNode;
  /** Field label; also names the open picker when no explicit accessible name is supplied. */
  label?: ReactNode;
  /** Placeholder shown on the default trigger when no value is selected. */
  placeholder?: ReactNode;
  /** Marks the default trigger as invalid (adds error ring + aria-invalid). */
  error?: boolean;
  /**
   * The error text, rendered under the control as an alert and named in the
   * trigger's `aria-describedby`; implies `error`. Never route an error
   * through `description`: it stays the help under the label, and the error
   * is told beside it, as `Select` does.
   */
  errorMessage?: string;
  /** Description text rendered below the default trigger. */
  description?: ReactNode;
  /** Adds a required asterisk next to the default trigger's label. */
  required?: boolean;
  /** Disables the default trigger. Ignored when `trigger` is provided. */
  disabled?: boolean;
  /** Id for the default trigger (used for label association). */
  id?: string;
  /** Additional className merged onto the default trigger. */
  triggerClassName?: string;
  /** Additional className for the outer label+trigger+description frame. */
  wrapperClassName?: string;
  /** Placeholder text for the search input */
  searchPlaceholder?: string;
  /** Text to display when no options match the search */
  emptyText?: string;
  /** Optional footer content (e.g., action button) */
  footer?: ReactNode;
  /** Controlled open state */
  open?: boolean;
  /** Called when open state changes */
  onOpenChange?: (open: boolean) => void;
  /** Popover alignment relative to trigger */
  align?: 'start' | 'center' | 'end';
  /** Popover side */
  side?: 'top' | 'right' | 'bottom' | 'left';
  /** Popover side offset in pixels */
  sideOffset?: number;
  /** Additional className for the popover content */
  contentClassName?: string;
  /** Accessible name for the listbox/popover and fallback name for the search input. */
  'aria-label'?: string;
  /** Custom filter function; defaults to case-insensitive match on label + description */
  filterFn?: (option: SearchableSelectOption, query: string) => boolean;
  /**
   * Notified whenever the search text changes, including the reset to `''`
   * once the closed popover has left the page, or as it reopens before then.
   * The component keeps OWNING the value; this is a read-only mirror for
   * consumers that must react to what was typed — a server-side search, or an
   * action row appended to `options`.
   */
  onSearchChange?: (query: string) => void;
  /** Show a radio indicator instead of a check icon for the selected state */
  showRadio?: boolean;
  /** Optional action element rendered on the right side of each option */
  optionAction?: (option: SearchableSelectOption) => ReactNode;
  /**
   * How an option's `description` is presented.
   *   - `'inline'` (default): rendered as a caption row below the label —
   *     preferred for catalog pickers (agents, models, project lists) where
   *     the description helps users choose without an extra hover step.
   *   - `'tooltip'`: hidden in the row, surfaced in a Radix tooltip when the
   *     row is hovered or keyboard-highlighted — reserve for dense toolbars
   *     where inline prose would blow the list out vertically.
   *
   * @default 'inline'
   */
  descriptionMode?: 'inline' | 'tooltip';
  /**
   * Optional hover/focus tooltip for the trigger. When set, the trigger is
   * composed with a Radix tooltip (both triggers collapse onto the same DOM
   * node via `asChild`), so the popover still opens on click while the tooltip
   * explains the control on hover. Useful for compact toolbar triggers.
   */
  tooltip?: ReactNode;
  /** Side the tooltip opens on. @default 'top' */
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left';
  /**
   * Render the popover as a Radix modal layer. Required when the select sits
   * inside a modal Dialog: the dialog's scroll lock swallows wheel events over
   * the (portaled) popover, so a long option list won't wheel-scroll. A modal
   * popover registers its own scroll-lock shard, restoring scrolling.
   * @default false
   */
  modal?: boolean;
  /**
   * Optional heading above the search field (e.g. "Switch agent"). Used by
   * breadcrumb entity switchers; ignored when empty.
   */
  title?: ReactNode;
  /**
   * Visual packing for the popover.
   *   - `'default'`: catalog picker (agents, models) — search strip, trailing
   *     check, rounded option rows.
   *   - `'switcher'`: breadcrumb entity switcher — titled panel, bordered
   *     search, limited list height, selected row with leading check + left
   *     accent bar.
   *
   * @default 'default'
   */
  variant?: 'default' | 'switcher';
}

// Radix Popover — unlike Radix Select — does NOT auto-size its content to the
// trigger. Bind the min-width to `--radix-popover-trigger-width` so a full-width
// field trigger (e.g. the install wizard's project picker) gets a full-width
// dropdown instead of a 14.5rem one centered under it. `max()` keeps the 14.5rem
// floor so compact toolbar triggers (agent/model pickers) still open a usable
// width. Cap both bounds to the available viewport width: a long footer or an
// oversized trigger must not push the search and options off a phone's edge.
// Match Popover's available-height scroll so a wrapped footer stays reachable.
const CONTENT_CLASSES =
  'z-50 min-w-[min(max(14.5rem,var(--radix-popover-trigger-width)),var(--radix-popover-content-available-width))] max-w-(--radix-popover-content-available-width) max-h-(--radix-popover-content-available-height) overflow-y-auto rounded-lg ring-1 ring-border bg-popover text-popover-foreground dark:bg-muted shadow-md outline-none p-0 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 origin-[var(--radix-popover-content-transform-origin)] duration-[var(--duration-short)] motion-reduce:animate-none';

const EMPTY_OPTIONS: readonly SearchableSelectOption[] = [];

function defaultFilterFn(option: SearchableSelectOption, query: string) {
  const lower = query.toLowerCase();
  return (
    option.label.toLowerCase().includes(lower) ||
    (option.description?.toLowerCase().includes(lower) ?? false)
  );
}

/**
 * Filter a flat option list while preserving section structure: never match
 * headers against the query; keep a header only when its section has ≥1
 * matching item. Leading unsectioned items filter normally.
 */
/** Whether a row survives the query — a pinned row always does. */
function keeps(
  option: SearchableSelectOption,
  query: string,
  filter: (option: SearchableSelectOption, query: string) => boolean,
): boolean {
  return option.alwaysVisible === true || filter(option, query);
}

function filterOptionsWithSections(
  options: ReadonlyArray<SearchableSelectOption>,
  query: string,
  filter: (option: SearchableSelectOption, query: string) => boolean,
): SearchableSelectOption[] {
  const result: SearchableSelectOption[] = [];
  let i = 0;
  while (i < options.length) {
    const current = options[i];
    if (!current) {
      i++;
      continue;
    }
    if (current.isSectionHeader) {
      const header = current;
      i++;
      const matched: SearchableSelectOption[] = [];
      while (i < options.length && !options[i]?.isSectionHeader) {
        const item = options[i];
        if (item && keeps(item, query, filter)) matched.push(item);
        i++;
      }
      if (matched.length > 0) {
        result.push(header, ...matched);
      }
      continue;
    }
    // Unsectioned leading (or mid-list) item — filter on its own.
    if (keeps(current, query, filter)) result.push(current);
    i++;
  }
  return result;
}

function findNextEnabledIndex(
  options: ReadonlyArray<SearchableSelectOption>,
  current: number,
  direction: 1 | -1,
) {
  const len = options.length;
  if (len === 0) return -1;
  let index = (current + direction + len) % len;
  let iterations = 0;
  while (
    (options[index]?.disabled || options[index]?.isSectionHeader) &&
    iterations < len
  ) {
    index = (index + direction + len) % len;
    iterations++;
  }
  return options[index]?.disabled || options[index]?.isSectionHeader
    ? -1
    : index;
}

// Mask the default trigger in place; custom triggers own their loading surface.
function SearchableSelectBase({
  value,
  onValueChange,
  options,
  trigger,
  label,
  placeholder,
  error,
  errorMessage,
  description,
  required,
  disabled,
  id: providedId,
  triggerClassName,
  wrapperClassName,
  searchPlaceholder,
  emptyText,
  footer,
  open: controlledOpen,
  onOpenChange,
  align = 'center',
  side,
  sideOffset = 4,
  contentClassName,
  'aria-label': ariaLabel,
  filterFn,
  onSearchChange,
  showRadio,
  optionAction,
  descriptionMode = 'inline',
  tooltip,
  tooltipSide = 'top',
  modal = false,
  title,
  variant = 'default',
}: SearchableSelectProps) {
  const { t } = useT('common');
  const isSwitcher = variant === 'switcher';
  const instanceId = useId();
  const listboxId = `${instanceId}-listbox`;
  const optionId = (index: number) => `${instanceId}-option-${index}`;
  const triggerId = providedId ?? `${instanceId}-trigger`;
  const descriptionId = `${instanceId}-description`;
  const errorId = `${instanceId}-error`;
  const labelId = `${instanceId}-label`;
  const hasMessage = errorMessage !== undefined;
  const hasError = error === true || hasMessage;
  const searchLabel = searchPlaceholder?.trim();
  const fieldLabel =
    ariaLabel?.trim() || (typeof label === 'string' ? label.trim() : undefined);
  const labelReference =
    !fieldLabel && label && typeof label !== 'string' ? labelId : undefined;
  const pickerLabel = fieldLabel || searchLabel || t('search.placeholder');
  // A few async pickers briefly render before their options request resolves.
  // Keep that transient state a valid empty list even when an untyped caller
  // passes null instead of the declared array.
  const optionList = options ?? EMPTY_OPTIONS;

  const selectedOption = useMemo(
    () => (value ? optionList.find((o) => o.value === value) : undefined),
    [value, optionList],
  );

  const defaultTrigger = trigger ?? (
    <SkeletonBox asChild>
      <button
        type="button"
        id={triggerId}
        disabled={disabled}
        // oxlint-disable-next-line jsx-a11y/role-supports-aria-props -- WAI-ARIA 1.2 lists aria-invalid for a combobox and not for a button, which this trigger is, but browsers expose it on any element and screen readers announce the entry as invalid, as the prop has always promised
        aria-invalid={hasError ? true : undefined}
        aria-describedby={
          [description && descriptionId, hasMessage && errorId]
            .filter(Boolean)
            .join(' ') || undefined
        }
        className={cn(
          selectTriggerClasses({ error: hasError }),
          triggerClassName,
        )}
      >
        <span className={cn(!selectedOption && 'text-muted-foreground')}>
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <ChevronDown className="size-4 opacity-50" aria-hidden="true" />
      </button>
    </SkeletonBox>
  );

  const isControlled = controlledOpen !== undefined;
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = isControlled ? controlledOpen : internalOpen;

  const [search, setSearch] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The popover stays on the page through its exit animation after `isOpen`
  // turns false. Its rows and query stay with it, so the closing panel
  // neither collapses nor shows the unfiltered list.
  const [contentMounted, setContentMounted] = useState(false);
  const trackContent = useCallback((node: HTMLDivElement | null) => {
    setContentMounted(node !== null);
  }, []);
  const listMounted = isOpen || contentMounted;

  // The single write path for the query, so `onSearchChange` can't miss one —
  // the close reset below is a change like any other, and a consumer deriving
  // a server search from it would otherwise keep searching for a term the
  // (now empty) search box no longer shows.
  const updateSearch = useCallback(
    (next: string) => {
      setSearch(next);
      onSearchChange?.(next);
    },
    [onSearchChange],
  );

  // Controlled state for the optional trigger tooltip: held shut while the
  // popover is open, and armed on close to swallow the focus-restore open
  // that would otherwise flash the tip over the value just picked.
  const tooltipGuard = useTriggerTooltipGuard(isOpen);
  const suppressTooltipOpen = tooltipGuard.suppressNextOpen;

  const setIsOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  const filter = filterFn ?? defaultFilterFn;

  const filteredOptions = useMemo(() => {
    if (!search) return optionList;
    return filterOptionsWithSections(optionList, search, filter);
  }, [optionList, search, filter]);

  // A pinned row is on screen whatever the query, so it is not evidence that
  // the query matched anything — a list showing only "Add <query> as a
  // contact" must still say that no contact matched.
  const hasMatches = useMemo(
    () => filteredOptions.some((option) => option.alwaysVisible !== true),
    [filteredOptions],
  );
  const getScrollElement = useCallback(() => listRef.current, []);
  const getItemKey = useCallback(
    (index: number) => filteredOptions[index].value,
    [filteredOptions],
  );
  const estimateSize = useCallback(
    (index: number) => {
      const option = filteredOptions[index];
      return option.isSectionHeader
        ? 28
        : descriptionMode === 'inline' && option.description
          ? 60
          : 36;
    },
    [filteredOptions, descriptionMode],
  );
  const virtual = useVirtualList({
    // Closed triggers share their options as data, without constructing a
    // virtual row model or mounting any option controls.
    count: listMounted ? filteredOptions.length : 0,
    getScrollElement,
    getItemKey,
    estimateSize,
    pinnedIndices: [highlightedIndex],
  });
  const optionPositions = useMemo(() => {
    let count = 0;
    const positions = filteredOptions.map((option) =>
      option.isSectionHeader ? undefined : ++count,
    );
    return { positions, count };
  }, [filteredOptions]);

  const initializeHighlight = useCallback(() => {
    if (filteredOptions.length === 0) return;
    // Land on the first *selectable* row — never a section header (index 0 is a
    // header in sectioned pickers, which breaks aria-activedescendant + Enter).
    const firstEnabled = findNextEnabledIndex(filteredOptions, -1, 1);
    if (value) {
      const idx = filteredOptions.findIndex((o) => o.value === value);
      setHighlightedIndex(idx >= 0 ? idx : firstEnabled);
    } else {
      setHighlightedIndex(firstEnabled);
    }
  }, [value, filteredOptions]);

  useEffect(() => {
    setHighlightedIndex(findNextEnabledIndex(filteredOptions, -1, 1));
  }, [filteredOptions]);

  const { scrollToIndex } = virtual;
  useEffect(() => {
    if (!isOpen || highlightedIndex < 0 || listRef.current === null) return;
    scrollToIndex(highlightedIndex, { align: 'auto' });
  }, [highlightedIndex, isOpen, scrollToIndex, virtual.scrollElement]);

  // The close reset: it waits until the popover has left the page, so the
  // panel keeps its query while it fades out.
  const listWasMounted = useRef(false);
  useEffect(() => {
    if (listMounted) {
      listWasMounted.current = true;
    } else if (listWasMounted.current) {
      listWasMounted.current = false;
      updateSearch('');
    }
  }, [listMounted, updateSearch]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setIsOpen(nextOpen);
      if (!nextOpen) suppressTooltipOpen();
      // Reopened before the closed popover left the page, so the close reset
      // has not run: the reopened panel starts from an empty query too.
      else if (search !== '') updateSearch('');
    },
    [setIsOpen, suppressTooltipOpen, search, updateSearch],
  );

  const handleSelect = useCallback(
    (optionValue: string) => {
      onValueChange(optionValue);
      handleOpenChange(false);
    },
    [onValueChange, handleOpenChange],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      const len = filteredOptions.length;
      if (len === 0) return;

      switch (e.key) {
        case 'ArrowDown': {
          e.preventDefault();
          const next = findNextEnabledIndex(
            filteredOptions,
            highlightedIndex,
            1,
          );
          if (next >= 0) setHighlightedIndex(next);
          break;
        }
        case 'ArrowUp': {
          e.preventDefault();
          const prev = findNextEnabledIndex(
            filteredOptions,
            highlightedIndex,
            -1,
          );
          if (prev >= 0) setHighlightedIndex(prev);
          break;
        }
        case 'Enter': {
          e.preventDefault();
          const option = filteredOptions[highlightedIndex];
          if (option && !option.disabled && !option.isSectionHeader) {
            handleSelect(option.value);
          }
          break;
        }
        case 'Home': {
          e.preventDefault();
          const first = findNextEnabledIndex(filteredOptions, -1, 1);
          if (first >= 0) setHighlightedIndex(first);
          break;
        }
        case 'End': {
          e.preventDefault();
          const last = findNextEnabledIndex(filteredOptions, len, -1);
          if (last >= 0) setHighlightedIndex(last);
          break;
        }
      }
    },
    [filteredOptions, highlightedIndex, handleSelect],
  );

  const popoverTrigger = (
    <PopoverPrimitive.Trigger asChild>
      {defaultTrigger}
    </PopoverPrimitive.Trigger>
  );

  const popover = (
    <PopoverPrimitive.Root
      open={isOpen}
      onOpenChange={handleOpenChange}
      modal={modal}
    >
      {tooltip ? (
        // Radix's documented "tooltip on a popover trigger" composition: both
        // `asChild` triggers collapse onto the same node, so the popover opens
        // on click while the tooltip shows on hover/focus.
        <TooltipPrimitive.Root
          // Controlled so the tooltip is forced shut while the popover is
          // open and during the focus-restore that follows its close.
          open={tooltipGuard.open}
          onOpenChange={tooltipGuard.onOpenChange}
        >
          <TooltipPrimitive.Trigger asChild>
            {popoverTrigger}
          </TooltipPrimitive.Trigger>
          <TooltipPrimitive.Portal>
            {/* collisionPadding keeps the tooltip off the viewport edge so it
                can't visually overlap adjacent controls in dense toolbars. */}
            <TooltipContent side={tooltipSide} collisionPadding={8}>
              {tooltip}
            </TooltipContent>
          </TooltipPrimitive.Portal>
        </TooltipPrimitive.Root>
      ) : (
        popoverTrigger
      )}
      <PopoverPrimitive.Portal>
        <SkeletonBox asChild>
          <PopoverPrimitive.Content
            ref={trackContent}
            aria-label={pickerLabel}
            aria-labelledby={labelReference}
            align={align}
            side={side}
            sideOffset={sideOffset}
            collisionPadding={8}
            className={cn(
              CONTENT_CLASSES,
              isSwitcher && 'overflow-x-hidden',
              contentClassName,
            )}
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              searchRef.current?.focus();
              initializeHighlight();
            }}
          >
            <div
              className={cn(
                isSwitcher
                  ? 'border-border flex flex-col border-b'
                  : 'border-border flex items-center gap-2 border-b p-3',
              )}
            >
              {title != null && title !== '' && (
                <div
                  className={cn(
                    'text-foreground text-sm font-semibold',
                    // More inset from the panel edge than the search row below.
                    isSwitcher && 'px-4 pt-3 pb-2',
                  )}
                >
                  {title}
                </div>
              )}
              <div
                className={cn(
                  // Tighter inset from the panel edge than the title above.
                  isSwitcher && 'px-2 pb-2',
                  isSwitcher && (title == null || title === '') && 'pt-2',
                )}
              >
                <div
                  className={cn(
                    'flex items-center gap-2',
                    isSwitcher
                      ? 'border-border rounded-md border bg-[color:var(--color-bg-base)] px-2.5 py-1.5 focus-within:border-[color:var(--color-accent-base)] focus-within:ring-2 focus-within:ring-[color:var(--color-accent-base)]/30'
                      : undefined,
                  )}
                >
                  <Search
                    className="text-muted-foreground size-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <input
                    ref={searchRef}
                    type="text"
                    role="combobox"
                    value={search}
                    onChange={(e) => updateSearch(e.target.value)}
                    onKeyDown={handleKeyDown}
                    placeholder={searchPlaceholder}
                    // text-base (≥16px) prevents iOS focus-zoom; md:text-sm keeps
                    // the compact desktop density.
                    className="placeholder:text-muted-foreground flex-1 bg-transparent text-base outline-none md:text-sm"
                    aria-expanded={isOpen}
                    aria-controls={listboxId}
                    aria-activedescendant={
                      filteredOptions[highlightedIndex] &&
                      !filteredOptions[highlightedIndex].isSectionHeader
                        ? optionId(highlightedIndex)
                        : undefined
                    }
                    aria-autocomplete="list"
                    aria-label={searchLabel || pickerLabel}
                    aria-labelledby={searchLabel ? undefined : labelReference}
                  />
                </div>
              </div>
            </div>

            <div
              ref={listRef}
              id={listboxId}
              role="listbox"
              aria-label={pickerLabel}
              aria-labelledby={labelReference}
              className={cn(
                'overflow-y-auto',
                // Switcher stays compact so a long sibling list doesn't fill the
                // viewport; catalog pickers keep the taller default.
                isSwitcher ? 'max-h-60' : 'max-h-[20rem] p-1',
              )}
            >
              {virtual.items.map((row) => {
                const index = row.index;
                const option = filteredOptions[index];
                const divider =
                  index > 0 &&
                  !option.isSectionHeader &&
                  !filteredOptions[index - 1]?.isSectionHeader &&
                  option.group !== filteredOptions[index - 1]?.group ? (
                    <div
                      role="separator"
                      aria-hidden="true"
                      className="border-border my-1 border-t"
                    />
                  ) : null;
                const optionRow = (
                  <SearchableSelectOptionItem
                    option={option}
                    index={index}
                    id={optionId(index)}
                    isSelected={option.selected ?? value === option.value}
                    isHighlighted={highlightedIndex === index}
                    onSelect={handleSelect}
                    onHighlight={setHighlightedIndex}
                    showRadio={showRadio}
                    descriptionMode={descriptionMode}
                    action={optionAction?.(option)}
                    variant={variant}
                    position={optionPositions.positions[index]}
                    setSize={optionPositions.count}
                    isLast={index === filteredOptions.length - 1}
                    measure={
                      virtual.virtualized ? undefined : virtual.measureElement
                    }
                  />
                );
                return (
                  <Fragment key={option.value}>
                    {row.paddingBefore > 0 && (
                      <div aria-hidden style={{ height: row.paddingBefore }} />
                    )}
                    {virtual.virtualized ? (
                      <div
                        role="presentation"
                        ref={virtual.measureElement}
                        onFocusCapture={virtual.onFocusCapture}
                        onBlurCapture={virtual.onBlurCapture}
                        data-index={index}
                      >
                        {divider}
                        {optionRow}
                      </div>
                    ) : (
                      <>
                        {divider}
                        {optionRow}
                      </>
                    )}
                  </Fragment>
                );
              })}
              {virtual.paddingAfter > 0 && (
                <div aria-hidden style={{ height: virtual.paddingAfter }} />
              )}

              {!hasMatches && emptyText && (
                <Text
                  as="div"
                  variant="muted"
                  align="center"
                  className="px-3 py-4"
                >
                  {emptyText}
                </Text>
              )}
            </div>

            {footer && (
              <div className="border-border border-t p-1">{footer}</div>
            )}
          </PopoverPrimitive.Content>
        </SkeletonBox>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );

  if (!label && !description && !hasMessage) {
    return popover;
  }

  return (
    <FieldShell
      {...(label
        ? {
            label: (
              <Label
                id={labelId}
                htmlFor={triggerId}
                required={required}
                error={hasError}
              >
                {label}
              </Label>
            ),
          }
        : {})}
      {...(description
        ? {
            description: (
              <Description id={descriptionId}>{description}</Description>
            ),
          }
        : {})}
      {...(hasMessage
        ? {
            error: (
              <p
                id={errorId}
                role="alert"
                aria-live="polite"
                className="text-destructive flex items-center gap-1.5 text-sm"
              >
                <XCircle className="size-4" aria-hidden="true" />
                {errorMessage}
              </p>
            ),
          }
        : {})}
      {...(wrapperClassName !== undefined
        ? { className: wrapperClassName }
        : {})}
    >
      {popover}
    </FieldShell>
  );
}

// Custom triggers own their masks; the default trigger masks its own surface.
export const SearchableSelect = SearchableSelectBase;

function SearchableSelectOptionItem({
  option,
  index,
  id,
  isSelected,
  isHighlighted,
  onSelect,
  onHighlight,
  showRadio,
  descriptionMode = 'inline',
  action,
  variant = 'default',
  position,
  setSize,
  isLast,
  measure,
}: {
  option: SearchableSelectOption;
  index: number;
  id: string;
  isSelected: boolean;
  isHighlighted: boolean;
  onSelect: (value: string) => void;
  onHighlight: (index: number) => void;
  showRadio?: boolean;
  descriptionMode?: 'inline' | 'tooltip';
  action?: ReactNode;
  variant?: 'default' | 'switcher';
  position?: number;
  setSize: number;
  isLast: boolean;
  measure?: RefCallback<HTMLDivElement>;
}) {
  const isSwitcher = variant === 'switcher';

  if (option.isSectionHeader) {
    return (
      <div
        ref={measure}
        data-index={measure ? index : undefined}
        id={id}
        role="presentation"
        className="text-muted-foreground flex items-center gap-1 px-2 pt-2 pb-1 text-xs font-medium tracking-wide uppercase"
      >
        {option.label}
        {option.labelBadge}
      </div>
    );
  }

  // Inline mode renders the description directly under the label; tooltip
  // mode hides it from the row and surfaces it on hover/keyboard-highlight.
  // The `items-start` vs `items-center` swap is only relevant for inline —
  // tooltip mode keeps a single-line row regardless of whether a description
  // exists.
  const showInlineDescription =
    descriptionMode === 'inline' && Boolean(option.description);
  const tooltipContent =
    descriptionMode === 'tooltip' && option.description
      ? option.description
      : null;

  const leadingCheck = isSwitcher && !showRadio;
  const trailingCheck = !isSwitcher && !showRadio && isSelected;

  const row = (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- keyboard handled via aria-activedescendant
    <div
      ref={measure}
      data-index={measure ? index : undefined}
      role="option"
      id={id}
      aria-selected={isSelected}
      aria-posinset={position}
      aria-setsize={setSize}
      aria-disabled={option.disabled || undefined}
      data-highlighted={isHighlighted || undefined}
      onClick={() => !option.disabled && onSelect(option.value)}
      // Scrolling can move a row under a stationary mouse and fire enter.
      // Only pointer movement should replace the keyboard's highlight.
      onPointerMove={(event) => {
        if (event.pointerType === 'mouse' && !option.disabled) {
          onHighlight(index);
        }
      }}
      className={cn(
        OPTION_ROW_CLASSES,
        isSwitcher ? 'rounded-none px-3 py-2' : OPTION_ROW_INSET,
        isSwitcher &&
          option.group === undefined &&
          !isLast &&
          'border-border border-b',
        showInlineDescription ? 'items-start' : 'items-center',
        isSwitcher && isSelected && 'bg-muted/60',
        isHighlighted && !(isSwitcher && isSelected) && 'bg-accent',
        option.disabled && 'pointer-events-none opacity-50',
      )}
    >
      {isSwitcher && isSelected && (
        <span
          aria-hidden="true"
          className="bg-primary absolute inset-y-0 left-0 w-0.5"
        />
      )}
      {showRadio && (
        // Outer wrapper matches the first label-row height (~24px, driven by
        // the optional badge's line-height + py) and centers the 16px radio
        // within it. Without this, `items-start` on the parent would top-align
        // the smaller radio against a taller label+badge row, leaving the
        // circle visibly above the badge's vertical center.
        <span
          aria-hidden="true"
          className="pointer-events-none flex h-6 shrink-0 items-center"
        >
          <span
            className={cn(
              'border-border bg-background flex size-4 items-center justify-center rounded-full border',
              isSelected && 'border-primary',
            )}
          >
            {isSelected && (
              <Circle
                className="fill-primary text-primary size-2.5"
                aria-hidden="true"
              />
            )}
          </span>
        </span>
      )}
      {leadingCheck && (
        <span
          aria-hidden="true"
          className="flex size-4 shrink-0 items-center justify-center"
        >
          {isSelected ? (
            <Check className="text-primary size-4" />
          ) : (
            <span className="size-4" />
          )}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Text as="span" variant="label">
            {option.label}
          </Text>
          {option.labelBadge}
        </div>
        {showInlineDescription && (
          <Text
            as="div"
            variant="caption"
            className="line-clamp-2"
            title={option.description}
          >
            {option.description}
          </Text>
        )}
      </div>
      {trailingCheck && (
        <Check className="text-primary size-4 shrink-0" aria-hidden="true" />
      )}
      {action}
    </div>
  );

  if (!tooltipContent) return row;

  // In tooltip mode the description is hidden from the row and surfaced on
  // hover.
  // `side="right"` keeps the popover from overlapping the next row's label;
  // `align="start"` anchors it to the row top so long descriptions don't
  // float into the row above.
  return (
    <TooltipPrimitive.Root delayDuration={250}>
      <TooltipPrimitive.Trigger asChild>{row}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipContent
          side="right"
          align="start"
          collisionPadding={8}
          className="max-w-xs text-xs leading-relaxed"
        >
          {tooltipContent}
        </TooltipContent>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
