'use client';

import { Badge } from '@tale/ui/badge';
import { Button } from '@tale/ui/button';
import { CatalogLoadError } from '@tale/ui/catalog/catalog-view';
import { ConfirmDialog } from '@tale/ui/dialog/confirm-dialog';
import { ViewDialog } from '@tale/ui/dialog/view-dialog';
import { SkeletonBox } from '@tale/ui/skeleton';
import { Skeletonize } from '@tale/ui/skeleton-context';
import { Text } from '@tale/ui/text';
import { useFormatDate } from '@tale/ui/use-format-date';
import { useToast } from '@tale/ui/use-toast';
import { type Ref, useId, useRef, useState } from 'react';

import { useRoleLabel } from '@/app/features/settings/organization/components/role-badge';
import { failureDetail } from '@/app/lib/backend/adapters';
import { readStateOf } from '@/app/lib/backend/read-state';
import { useT } from '@/lib/i18n/client';

import {
  useMemberPersonalApiKeys,
  useSetMemberApiKeyBlock,
} from '../hooks/use-api-keys';
import { maskedKey } from '../masked-key';
import type { MemberPersonalApiKey, MemberPersonalApiKeys } from '../types';

interface MemberApiKeysDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string;
  member: {
    userId: string;
    displayName?: string;
    email?: string;
  };
}

const LOADING_KEYS: readonly MemberPersonalApiKey[] = [0, 1].map((index) => ({
  id: `loading-${index}`,
  name: 'Loading key',
  start: 'tale_xxxx',
  prefix: null,
  suffix: null,
  enabled: true,
  expiresAt: null,
  createdAt: 0,
}));

/** What a key's badge says of it here. The block is the holder's, so every
 *  key of one member carries the same mark. */
const STATE = {
  blocked: { variant: 'destructive', label: 'apiKeys.memberKeys.blocked' },
  works: { variant: 'green', label: 'apiKeys.memberKeys.works' },
} as const;

function KeyRow({
  apiKey,
  blocked,
}: {
  apiKey: MemberPersonalApiKey;
  blocked: boolean;
}) {
  const { t } = useT('settings');
  const { formatDate } = useFormatDate();
  const state = blocked ? STATE.blocked : STATE.works;

  return (
    <li className="flex min-w-0 flex-col gap-1 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-foreground text-sm font-medium">
          {apiKey.name || maskedKey(apiKey)}
        </span>
        <Badge variant={state.variant} dot>
          {t(state.label)}
        </Badge>
      </div>
      <Text as="span" variant="muted" className="font-mono text-xs">
        {maskedKey(apiKey)}
      </Text>
      <Text as="span" variant="muted" className="text-xs">
        {t('apiKeys.memberKeys.created', {
          date: formatDate(new Date(apiKey.createdAt), 'short'),
        })}
      </Text>
    </li>
  );
}

interface HolderBlockProps {
  /** Undefined until the keys are read. */
  data: MemberPersonalApiKeys | undefined;
  memberName: string;
  disabled: boolean;
  onBlock: () => void;
  onLift: () => void;
  ref: Ref<HTMLDivElement>;
}

/**
 * Whether the member is blocked here, by whom, and the one control that
 * changes it. A viewer who may not change it reads why instead.
 */
function HolderBlock({
  data,
  memberName,
  disabled,
  onBlock,
  onLift,
  ref,
}: HolderBlockProps) {
  const { t } = useT('settings');
  const { t: tCommon } = useT('common');
  const { formatDate } = useFormatDate();
  const roleLabel = useRoleLabel();
  const id = useId();
  const block = data?.blocked ?? null;
  const mayChange =
    data !== undefined && (block !== null ? data.canLift : data.canBlock);

  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="group"
      aria-labelledby={`${id}-state`}
      aria-describedby={`${id}-details`}
      className="border-border mb-4 flex items-start justify-between gap-4 rounded-lg border px-4 py-3"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <Text as="h3" variant="label" id={`${id}-state`}>
          <SkeletonBox>
            {t(
              block !== null
                ? 'apiKeys.memberKeys.holderBlocked'
                : 'apiKeys.memberKeys.holderNotBlocked',
            )}
          </SkeletonBox>
        </Text>
        <div id={`${id}-details`} className="flex flex-col gap-1">
          {block !== null && (
            <Text className="text-sm">
              {t('apiKeys.memberKeys.blockedBy', {
                name: block.by.name ?? tCommon('formerMember'),
                role: roleLabel(block.by.role),
                date: formatDate(new Date(block.at), 'short'),
              })}
            </Text>
          )}
          <Text variant="caption">
            {t('apiKeys.memberKeys.covers', { name: memberName })}
          </Text>
          {data !== undefined && !mayChange && (
            <Text variant="caption">
              {t(
                block !== null
                  ? 'apiKeys.memberKeys.cannotLift'
                  : 'apiKeys.memberKeys.cannotBlock',
              )}
            </Text>
          )}
        </div>
      </div>
      {mayChange && (
        // One button for both, so that it keeps the focus the confirmation
        // hands back once the block is placed or lifted.
        <Button
          variant={block !== null ? 'secondary' : 'destructive'}
          size="sm"
          className="shrink-0"
          disabled={disabled}
          aria-describedby={`${id}-details`}
          onClick={block !== null ? onLift : onBlock}
        >
          {t(
            block !== null
              ? 'apiKeys.memberKeys.unblock'
              : 'apiKeys.memberKeys.block',
          )}
        </Button>
      )}
    </div>
  );
}

/**
 * A member's own API keys, for an Owner or Admin: the member can be blocked
 * here, and here only, which stops every key they make for themselves, later
 * ones too, or freed again (APIKEY-R11). An Admin sees an Owner's keys but
 * cannot block them, nor lift a block an Owner placed.
 */
export function MemberApiKeysDialog({
  open,
  onOpenChange,
  organizationId,
  member,
}: MemberApiKeysDialogProps) {
  const { t } = useT('settings');
  const { t: tCommon } = useT('common');
  const { toast } = useToast();
  const keys = useMemberPersonalApiKeys(organizationId, member.userId, {
    enabled: open,
  });
  const read = readStateOf(keys);
  const setBlock = useSetMemberApiKeyBlock(organizationId, member.userId);
  // What the open confirmation asks. It outlives the closing, so the text
  // does not change while the dialog fades.
  const [blocking, setBlocking] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const holderRef = useRef<HTMLDivElement>(null);

  const memberName = member.displayName || member.email || member.userId;
  const title = t('apiKeys.memberKeys.title', { name: memberName });

  const ask = (block: boolean) => {
    setBlocking(block);
    setConfirming(true);
  };

  const handleConfirm = async () => {
    try {
      await setBlock.mutateAsync({ blocked: blocking });
      toast({
        title: t(
          blocking
            ? 'apiKeys.memberKeys.toasts.blocked'
            : 'apiKeys.memberKeys.toasts.unblocked',
        ),
        variant: 'success',
      });
      setConfirming(false);
    } catch (error) {
      toast({
        title: t(
          blocking
            ? 'apiKeys.memberKeys.toasts.blockFailed'
            : 'apiKeys.memberKeys.toasts.unblockFailed',
        ),
        description: failureDetail(error),
        variant: 'destructive',
      });
    }
  };

  const list = keys.data?.keys ?? LOADING_KEYS;
  const blocked = (keys.data?.blocked ?? null) !== null;

  return (
    <>
      <ViewDialog
        open={open}
        onOpenChange={onOpenChange}
        title={title}
        description={t('apiKeys.memberKeys.description', { name: memberName })}
        size="lg"
      >
        {(read.unavailable || read.stale) && (
          <CatalogLoadError
            failureKey={read.failureCount}
            isRetrying={read.retrying}
            onRetry={() => void keys.refetch()}
            // A retry that reads the keys takes the notice, and the focus on
            // its button, away: hand the focus to what it read.
            onFocusLost={() => holderRef.current?.focus()}
            message={t(
              read.unavailable
                ? 'apiKeys.memberKeys.loadFailed'
                : 'apiKeys.memberKeys.refreshFailed',
            )}
          />
        )}
        {!read.unavailable && (
          <Skeletonize loading={keys.data === undefined} label={title}>
            <HolderBlock
              ref={holderRef}
              data={keys.data}
              memberName={memberName}
              disabled={setBlock.isPending}
              onBlock={() => ask(true)}
              onLift={() => ask(false)}
            />
            {list.length === 0 ? (
              <Text variant="muted">
                {t('apiKeys.memberKeys.empty', { name: memberName })}
              </Text>
            ) : (
              <ul
                aria-label={title}
                className="border-border divide-border divide-y rounded-lg border"
              >
                {list.map((apiKey) => (
                  <KeyRow key={apiKey.id} apiKey={apiKey} blocked={blocked} />
                ))}
              </ul>
            )}
          </Skeletonize>
        )}
      </ViewDialog>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        variant={blocking ? 'destructive' : 'default'}
        title={t(
          blocking
            ? 'apiKeys.memberKeys.blockDialog.title'
            : 'apiKeys.memberKeys.unblockDialog.title',
          { name: memberName },
        )}
        description={t(
          blocking
            ? 'apiKeys.memberKeys.blockDialog.description'
            : 'apiKeys.memberKeys.unblockDialog.description',
          { name: memberName },
        )}
        confirmText={t(
          blocking
            ? 'apiKeys.memberKeys.blockDialog.confirm'
            : 'apiKeys.memberKeys.unblockDialog.confirm',
        )}
        cancelText={tCommon('actions.cancel')}
        isLoading={setBlock.isPending}
        onConfirm={() => void handleConfirm()}
      />
    </>
  );
}
