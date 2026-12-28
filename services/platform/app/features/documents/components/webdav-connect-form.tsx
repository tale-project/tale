'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Alert } from '@tale/ui/alert';
import { Button } from '@tale/ui/button';
import { Input } from '@tale/ui/input';
import { Text } from '@tale/ui/text';
import { useForm } from '@tale/ui/use-form';
import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import * as z from 'zod';

import { failureDetail } from '@/app/lib/backend/adapters';
import { useT } from '@/lib/i18n/client';

import { useSaveWebdavConnection } from '../hooks/actions';
import { useWebdavFailureText } from '../hooks/use-webdav-failure-text';

/** The longest each field goes (`connectionBodySchema` in
 * `backend/domains/webdav_source/routes.ts`): longer is refused as an invalid
 * body, which names no field. */
const ADDRESS_MAX = 2_000;
const USERNAME_MAX = 255;
const PASSWORD_MAX = 1_024;

/** The refusals that blame the address: the field they are shown under. */
const ADDRESS_CODES: ReadonlySet<string> = new Set([
  'INVALID_URL',
  'HOST_REFUSED',
  'NOT_WEBDAV',
  'UNREACHABLE',
  'TLS_ERROR',
  'NOT_FOUND',
  'LISTING_TOO_LARGE',
  'SERVER_ERROR',
]);

/** A placeholder shows what an address looks like; it is no label. */
const ADDRESS_PLACEHOLDER = 'https://nas.example.com:5006';

interface ConnectFormValues {
  baseUrl: string;
  username: string;
  password: string;
}

/** The last attempt's failure that belongs to no field. `attempt` makes the
 * same words announce again when a second try fails the same way. */
interface FormFailure {
  message: string;
  attempt: number;
}

export interface WebdavConnectFormProps {
  organizationId: string;
  /** What the saved connection holds — never the password. */
  defaults?: { baseUrl?: string; username?: string };
  /** What happened that brought the person here, above the fields. */
  notice?: string;
  /** The password field, for a dialog that opens on it: a reconnect has the
   *  address and the user name already, and only the password is stale. */
  passwordRef?: RefObject<HTMLInputElement | null>;
  /** Move focus to a field when the form appears inside a dialog that is
   *  already open (the dialog placed its own focus before the form was
   *  there, or on a control the form replaced). */
  focus?: 'baseUrl' | 'password';
  /** The connection was proven and saved. The form stays busy until this
   *  settles, so a caller can read the new state before the form goes. */
  onConnected: (saved: {
    accountLabel: string;
    baseUrl: string;
  }) => void | Promise<void>;
  onCancel: () => void;
}

/**
 * Connect a WebDAV server: its address and the user name and password of an
 * account on it. The door proves them with a request to the server before it
 * saves anything, so a refusal comes back in words under the field it blames
 * (the address, the password) or above the fields (anything else); the draft
 * stays for the next try. The password is typed here and goes nowhere but the
 * save: it is never kept, logged or shown again.
 */
export function WebdavConnectForm({
  organizationId,
  defaults,
  notice,
  passwordRef,
  focus,
  onConnected,
  onCancel,
}: WebdavConnectFormProps) {
  const { t } = useT('documents');
  const { t: tCommon } = useT('common');
  const describeFailure = useWebdavFailureText();
  const { mutateAsync: saveConnection } = useSaveWebdavConnection();
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Enter in a field submits as well as the button, which only a state flag
  // that has not rendered yet could miss.
  const submitting = useRef(false);
  const [failure, setFailure] = useState<FormFailure | undefined>(undefined);

  const addressLabel = t('webdavSource.address');
  const usernameLabel = t('webdavSource.username');
  const passwordLabel = t('webdavSource.password');
  const schema = useMemo(() => {
    const required = (field: string) =>
      tCommon('validation.required', { field });
    const tooLong = (field: string, max: number) =>
      tCommon('validation.maxLength', { field, max });
    return z.object({
      baseUrl: z
        .string()
        .trim()
        .min(1, required(addressLabel))
        .max(ADDRESS_MAX, tooLong(addressLabel, ADDRESS_MAX)),
      username: z
        .string()
        .trim()
        .min(1, required(usernameLabel))
        .max(USERNAME_MAX, tooLong(usernameLabel, USERNAME_MAX)),
      // Never trimmed: a space may be part of a password.
      password: z
        .string()
        .min(1, required(passwordLabel))
        .max(PASSWORD_MAX, tooLong(passwordLabel, PASSWORD_MAX)),
    });
  }, [tCommon, addressLabel, usernameLabel, passwordLabel]);

  const { handleSubmit, register, setError, setFocus, formState } =
    useForm<ConnectFormValues>({
      resolver: zodResolver(schema),
      defaultValues: {
        baseUrl: defaults?.baseUrl ?? '',
        username: defaults?.username ?? '',
        password: '',
      },
    });

  const { ref: registerPasswordRef, ...passwordField } = register('password');

  useEffect(() => {
    if (focus !== undefined) setFocus(focus);
  }, [focus, setFocus]);

  const onSubmit = async (values: ConnectFormValues) => {
    if (submitting.current) return;
    submitting.current = true;
    setIsSubmitting(true);
    try {
      const answer = await saveConnection({
        organizationId,
        baseUrl: values.baseUrl,
        username: values.username,
        password: values.password,
      });
      if (!answer.success) {
        const message = describeFailure(answer.code);
        if (ADDRESS_CODES.has(answer.code)) {
          setFailure(undefined);
          setError('baseUrl', { message }, { shouldFocus: true });
        } else if (answer.code === 'UNAUTHORIZED') {
          setFailure(undefined);
          setError('password', { message }, { shouldFocus: true });
        } else {
          setFailure((previous) => ({
            message,
            attempt: (previous?.attempt ?? 0) + 1,
          }));
        }
        return;
      }
      setFailure(undefined);
      await onConnected({
        accountLabel: answer.accountLabel,
        baseUrl: answer.baseUrl,
      });
    } catch (error) {
      // A refusal of the door itself (a refused body, a rate limit, a session
      // that ended) says why in its own words; a fault says nothing a person
      // can act on. The request is not logged: it carries the password.
      console.error('Failed to connect the WebDAV server:', error);
      setFailure((previous) => ({
        message: failureDetail(error) ?? tCommon('errors.generic'),
        attempt: (previous?.attempt ?? 0) + 1,
      }));
    } finally {
      submitting.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={handleSubmit(onSubmit)}
      className="flex flex-col gap-4"
      noValidate
    >
      {notice !== undefined && <Alert variant="warning" description={notice} />}
      {failure !== undefined && (
        <Alert
          key={failure.attempt}
          variant="destructive"
          description={failure.message}
        />
      )}
      <Text variant="muted">{t('webdavSource.accountHelp')}</Text>
      <Input
        {...register('baseUrl')}
        label={addressLabel}
        hint={t('webdavSource.addressHint')}
        type="url"
        inputMode="url"
        placeholder={ADDRESS_PLACEHOLDER}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        required
        errorMessage={formState.errors.baseUrl?.message}
      />
      <Input
        {...register('username')}
        label={usernameLabel}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore
        data-lpignore="true"
        data-form-type="other"
        data-bwignore="true"
        required
        errorMessage={formState.errors.username?.message}
      />
      <Input
        {...passwordField}
        ref={(node) => {
          registerPasswordRef(node);
          if (passwordRef !== undefined) passwordRef.current = node;
        }}
        label={passwordLabel}
        // A real password field, kept out of the browser's saved logins: this
        // is the password of an account on another server, not of Tale.
        type="password"
        autoComplete="off"
        data-1p-ignore
        data-lpignore="true"
        data-form-type="other"
        data-bwignore="true"
        required
        errorMessage={formState.errors.password?.message}
      />
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button
          type="button"
          variant="secondary"
          onClick={onCancel}
          disabled={isSubmitting}
        >
          {tCommon('actions.cancel')}
        </Button>
        <Button type="submit" isLoading={isSubmitting}>
          {t('webdavSource.connect')}
        </Button>
      </div>
    </form>
  );
}
