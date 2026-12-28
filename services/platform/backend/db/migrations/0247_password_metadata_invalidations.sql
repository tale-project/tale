-- 0.5 app migration 0247: a password that must be changed reaches every API
-- process at once.
--
-- While a password is waiting to be changed — an admin set it, or its
-- rotation period ran out — the server refuses everything but the change
-- itself (`auth/password-change-gate.ts`). The check runs on every request,
-- so each process keeps what it read of `app.user_password_metadata` beside
-- the sessions and memberships it caches, and drops it through the same log
-- (migration 0195): one row per change, kind 'password', whose `subject_id`
-- is the user's id.
--
-- The trigger is installed at boot with the others
-- (`db/auth-invalidation-triggers.ts`); a process that cannot see it answers
-- nothing from memory. An image that does not know the kind forgets
-- everything it cached, which is safe.
CREATE OR REPLACE FUNCTION app_realtime.auth_password_changed()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    INSERT INTO app_realtime.auth_invalidations (kind, subject_id)
    VALUES ('password', OLD.user_id);
  END IF;
  IF TG_OP = 'INSERT'
    OR (TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
    INSERT INTO app_realtime.auth_invalidations (kind, subject_id)
    VALUES ('password', NEW.user_id);
  END IF;
  RETURN NULL;
END
$$;
