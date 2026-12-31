'use client';

import { DataTableSortHeader } from '@tale/ui/data-table/data-table-sort-header';
import { Text } from '@tale/ui/text';

import { createTableConfigHook } from '@/app/hooks/use-table-config-factory';
import type { ContactDoc } from '@/app/lib/backend/contract/docs';

import { ContactRowActions } from '../components/contact-row-actions';
import { getContactSourceLabel } from '../lib/contact-data';

export const useContactsTableConfig = createTableConfigHook<ContactDoc>(
  {
    entityNamespace: 'contacts',
    defaultSort: '_creationTime',
  },
  ({ tTables, tEntity, builders }) => {
    return [
      builders.createSelectColumn(),
      {
        accessorKey: 'name',
        header: ({ column }) => (
          <DataTableSortHeader
            column={column}
            label={tTables('headers.name')}
          />
        ),
        size: 200,
        // Name soaks leftover width so icon/date columns stay at their
        // declared px — otherwise they grow with the table and an empty
        // dash floats away from its header.
        meta: { flex: true },
        // `block truncate`: a long value (contacts frequently carry an email as
        // their name) is an unbreakable token that, as a bare inline span in a
        // `table-fixed` cell, overflows the column and bleeds over the next one.
        // `truncate` only clips once the span is block-level with the cell's
        // width — matches every sibling entity table. Full value is on the row's
        // detail dialog.
        cell: ({ row }) => (
          <Text as="span" variant="label" truncate className="block">
            {row.original.name || ''}
          </Text>
        ),
      },
      {
        accessorKey: 'email',
        header: ({ column }) => (
          <DataTableSortHeader
            column={column}
            label={tTables('headers.email')}
          />
        ),
        size: 240,
        cell: ({ row }) => (
          <Text as="span" variant="body" truncate className="block">
            {row.original.email || tTables('cells.noEmail')}
          </Text>
        ),
      },
      {
        // `tables` has no phone header; the contacts namespace owns the label.
        accessorKey: 'phone',
        header: tEntity('phone'),
        size: 160,
        enableSorting: false,
        cell: ({ row }) => (
          <Text as="span" variant="body" truncate className="block">
            {row.original.phone || ''}
          </Text>
        ),
      },
      {
        ...builders.createSourceColumn(tTables, {
          formatSource: (source) =>
            getContactSourceLabel(source, tEntity, tTables('cells.unknown')),
        }),
        enableSorting: false,
      },
      { ...builders.createLocaleColumn(), enableSorting: false },
      builders.createCreationTimeColumn(tTables, {
        header: ({ column }) => (
          <DataTableSortHeader
            column={column}
            label={tTables('headers.created')}
            // The cells are dates on the right edge.
            align="end"
          />
        ),
      }),
      builders.createActionsColumn(ContactRowActions, 'contact', {
        size: 56,
        headerLabel: tTables('headers.actions'),
      }),
    ];
  },
);
