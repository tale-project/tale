import type { ReactNode, RefObject } from 'react';

import type { ResultGroup } from './group-by';
import {
  type BreadcrumbResolver,
  type ResultIconResolver,
  SearchResultRow,
} from './search-result-row';
import type { SearchResult } from './types';

export interface RenderResultArgs {
  result: SearchResult;
  isActive: boolean;
  fallbackTerms: readonly string[];
  onHover: () => void;
  onSelect: () => void;
  optionId: string;
  refCallback: (node: HTMLButtonElement | null) => void;
}

interface SearchResultListProps {
  groups: ResultGroup[];
  /** Fallback highlight terms when a result lacks per-result matched terms. */
  terms: readonly string[];
  activeIndex: number;
  setActiveIndex: (index: number) => void;
  onSelect: (result: SearchResult) => void;
  optionIdPrefix: string;
  optionRefs: RefObject<Array<HTMLButtonElement | null>>;
  resultIcon?: ResultIconResolver;
  getBreadcrumb?: BreadcrumbResolver;
  /** Full row-render override — lets a surface own a row's markup while still
   *  getting grouping, keyboard nav, a11y wiring and the dialog chrome. The
   *  row is an `option` with `optionId` and `tabIndex={-1}`. */
  renderResult?: (args: RenderResultArgs) => ReactNode;
}

/** Renders the grouped result list. Groups (and the `visualIndex` on each
 *  item) are computed upstream by the controller so this stays a pure render. */
export function SearchResultList({
  groups,
  terms,
  activeIndex,
  setActiveIndex,
  onSelect,
  optionIdPrefix,
  optionRefs,
  resultIcon,
  getBreadcrumb,
  renderResult,
}: SearchResultListProps) {
  return (
    // A listbox owns its options directly or through a group, so the list
    // markup is presentational and each labelled cluster is a group.
    <ol role="presentation" className="flex flex-col gap-4 px-2 py-3">
      {groups.map((group, groupIndex) => {
        // By position: a group key is caller data and may hold spaces, which
        // `aria-labelledby` would read as several ids.
        const headingId = group.label
          ? `${optionIdPrefix}-group-${groupIndex}`
          : undefined;
        return (
          <li key={group.key} role="presentation">
            {headingId ? (
              <div
                id={headingId}
                className="text-fg-subtle mb-1 px-3 text-[11px] font-semibold tracking-wider uppercase"
              >
                {group.label}
              </div>
            ) : null}
            <ul
              role={headingId ? 'group' : 'presentation'}
              aria-labelledby={headingId}
              className="flex flex-col gap-0.5"
            >
              {group.items.map(({ result, visualIndex }) => {
                const isActive = visualIndex === activeIndex;
                const optionId = `${optionIdPrefix}-${visualIndex}`;
                const onHover = () => setActiveIndex(visualIndex);
                const handleSelect = () => onSelect(result);
                const refCallback = (node: HTMLButtonElement | null) => {
                  optionRefs.current[visualIndex] = node;
                };
                if (renderResult) {
                  return (
                    <li key={result.id} role="presentation">
                      {renderResult({
                        result,
                        isActive,
                        fallbackTerms: terms,
                        onHover,
                        onSelect: handleSelect,
                        optionId,
                        refCallback,
                      })}
                    </li>
                  );
                }
                return (
                  <SearchResultRow
                    key={result.id}
                    result={result}
                    fallbackTerms={terms}
                    isActive={isActive}
                    onHover={onHover}
                    onSelect={handleSelect}
                    optionId={optionId}
                    refCallback={refCallback}
                    resultIcon={resultIcon}
                    getBreadcrumb={getBreadcrumb}
                  />
                );
              })}
            </ul>
          </li>
        );
      })}
    </ol>
  );
}
