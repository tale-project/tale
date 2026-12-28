import { cn } from '@tale/ui/cn';

import { useT } from '@/lib/i18n/client';
import { telHref } from '@/lib/phone';

/**
 * The company phone number as a `tel:` link: the number as people read it,
 * dialled as `+` and digits. It opens the dialer on a phone and the call app
 * elsewhere, so it is a plain anchor — never the external link, which opens a
 * new tab. The number never wraps inside itself.
 */
export function PhoneLink({ className }: { className?: string }) {
  const { t } = useT('address');
  const phone = t('phone');
  return (
    <a
      href={telHref(phone)}
      className={cn(
        'text-fg-muted hover:text-fg-base focus-visible:outline-fg-base rounded-sm whitespace-nowrap underline underline-offset-4 transition-colors focus-visible:outline-2 focus-visible:outline-offset-4 motion-reduce:transition-none',
        className,
      )}
    >
      {phone}
    </a>
  );
}
