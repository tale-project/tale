'use client';

import { Button } from '@tale/ui/button';
import { Description } from '@tale/ui/description';
import { EmptyState } from '@tale/ui/empty-state';
import { FormSection } from '@tale/ui/form-section';
import { HStack, Row, Stack } from '@tale/ui/layout';
import { RadioGroup, RadioGroupItem } from '@tale/ui/radio-group';
import { SectionHeader } from '@tale/ui/section-header';
import { Select } from '@tale/ui/select';
import { SelectableRow } from '@tale/ui/selectable-row';
import { Separator } from '@tale/ui/separator';
import { Spinner } from '@tale/ui/spinner';
import type { TFunction } from 'i18next';
import { Database, Loader2, Users } from 'lucide-react';

import { narrowStringUnion } from '@/lib/utils/type-utils';

import type { ImportType } from './types';

// Radix <Select.Item> rejects an empty-string value, so the "org-wide" choice
// uses a sentinel that maps back to `undefined` (no team) on selection.
const ORG_WIDE_TEAM = '__org_wide__';

/** The ten sentences of the settings stage, already in the person's words. */
export interface SettingsStageCopy {
  importSettings: string;
  settingsDescription: string;
  oneTimeImport: string;
  oneTimeDescription: string;
  syncImport: string;
  syncDescription: string;
  importing: string;
  syncing: string;
  importItems: string;
  syncItems: string;
}

interface OneDriveSettingsStageProps {
  selectedItemCount: number;
  importType: ImportType;
  isImporting: boolean;
  supportsSync?: boolean;
  teams: Array<{ id: string; name: string }> | undefined;
  isLoadingTeams: boolean;
  selectedTeamId?: string;
  /** `documents`-namespace translator, owned by the dialog. This stage is a
   *  plain function (not a component), so it must not call hooks itself —
   *  the picker↔settings switch would change the parent's hook count. */
  t: TFunction;
  /** `common`-namespace translator, owned by the dialog. */
  tCommon: TFunction;
  /**
   * Message-key prefix under the documents catalog (`onedrive` or
   * `googledrive`). Both providers share the same settings shape.
   */
  messagePrefix?: 'onedrive' | 'googledrive';
  /**
   * A source that words the stage itself hands over its sentences, so each is
   * a plain key its own dialog reads — no prefix to build keys from. Takes
   * the place of `messagePrefix`.
   */
  copy?: SettingsStageCopy;
  onImportTypeChange: (type: ImportType) => void;
  onSelectTeam: (teamId: string | undefined) => void;
  onBack: () => void;
  onImport: () => void;
}

export function OneDriveSettingsStage({
  selectedItemCount,
  importType,
  isImporting,
  teams,
  isLoadingTeams,
  selectedTeamId,
  t,
  tCommon,
  messagePrefix = 'onedrive',
  copy,
  supportsSync = true,
  onImportTypeChange,
  onSelectTeam,
  onBack,
  onImport,
}: OneDriveSettingsStageProps) {
  const words: SettingsStageCopy = copy ?? {
    importSettings: t(`${messagePrefix}.importSettings`),
    settingsDescription: t(`${messagePrefix}.settingsDescription`, {
      count: selectedItemCount,
    }),
    oneTimeImport: t(`${messagePrefix}.oneTimeImport`),
    oneTimeDescription: t(`${messagePrefix}.oneTimeDescription`),
    syncImport: t(`${messagePrefix}.syncImport`),
    syncDescription: t(`${messagePrefix}.syncDescription`),
    importing: t(`${messagePrefix}.importing`),
    syncing: t(`${messagePrefix}.syncing`),
    importItems: t(`${messagePrefix}.importItems`, {
      count: selectedItemCount,
    }),
    syncItems: t(`${messagePrefix}.syncItems`, { count: selectedItemCount }),
  };
  const footer = (
    <HStack gap={4} className="w-full justify-stretch">
      <Button
        variant="secondary"
        onClick={onBack}
        className="flex-1"
        disabled={isImporting}
      >
        {tCommon('actions.back')}
      </Button>
      <Button onClick={onImport} className="flex-1" disabled={isImporting}>
        {isImporting ? (
          <>
            <Loader2 className="mr-2 size-4 animate-spin" />
            {importType === 'one-time' ? words.importing : words.syncing}
          </>
        ) : (
          <>
            <Database className="mr-2 size-4" />
            {importType === 'one-time' ? words.importItems : words.syncItems}
          </>
        )}
      </Button>
    </HStack>
  );

  return {
    title: words.importSettings,
    description: words.settingsDescription,
    footer,
    footerClassName: 'border-t border-border p-4',
    customHeader: (
      <Row
        gap={0}
        align="start"
        justify="between"
        className="border-border border-b px-6 py-5"
      >
        <SectionHeader
          title={words.importSettings}
          description={words.settingsDescription}
        />
      </Row>
    ),
    content: (
      <Stack gap={4} className="px-6 py-2">
        <RadioGroup
          value={importType}
          onValueChange={(value: string) => {
            const narrowed = narrowStringUnion<ImportType>(value, [
              'one-time',
              'sync',
            ] as const);
            if (narrowed) {
              onImportTypeChange(narrowed);
            }
          }}
          className="space-y-2"
        >
          <SelectableRow
            selected={importType === 'one-time'}
            onClick={() => onImportTypeChange('one-time')}
          >
            <RadioGroupItem value="one-time" id="one-time" />
            <div className="flex-1">
              <label
                htmlFor="one-time"
                className="cursor-pointer text-base font-medium"
              >
                {words.oneTimeImport}
              </label>
              <Description>{words.oneTimeDescription}</Description>
            </div>
          </SelectableRow>

          {supportsSync && (
            <SelectableRow
              selected={importType === 'sync'}
              onClick={() => onImportTypeChange('sync')}
            >
              <RadioGroupItem value="sync" id="sync" />
              <div className="flex-1">
                <label
                  htmlFor="sync"
                  className="cursor-pointer text-base font-medium"
                >
                  {words.syncImport}
                </label>
                <Description>{words.syncDescription}</Description>
              </div>
            </SelectableRow>
          )}
        </RadioGroup>

        <Separator />

        <FormSection
          label={t('upload.selectTeams')}
          description={t('upload.selectTeamsDescription')}
        >
          {isLoadingTeams ? (
            <Row gap={0} justify="center" className="py-4">
              <Spinner size="sm" label={tCommon('actions.loading')} />
            </Row>
          ) : !teams || teams.length === 0 ? (
            <EmptyState
              icon={Users}
              title={t('upload.noTeamsAvailable')}
              className="rounded-lg border border-dashed py-8"
            />
          ) : (
            <Select
              value={selectedTeamId ?? ORG_WIDE_TEAM}
              onValueChange={(value) =>
                onSelectTeam(value === ORG_WIDE_TEAM ? undefined : value)
              }
              disabled={isImporting}
              options={[
                {
                  value: ORG_WIDE_TEAM,
                  label: t('teamTags.orgWide'),
                },
                ...teams.map((team) => ({
                  value: team.id,
                  label: team.name,
                })),
              ]}
            />
          )}

          <Description>{t('upload.allMembersHint')}</Description>
        </FormSection>
      </Stack>
    ),
  };
}
