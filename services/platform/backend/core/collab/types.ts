/**
 * Collaboration vocabulary: per-user content notifications, task
 * subscriptions, and per-user notification preferences.
 *
 * Content notifications use a PER-USER row (one row per recipient) rather than
 * the org-wide `notifications` table's `readBy[]` array, which does not scale to
 * large orgs. The org `notifications` table stays for system/security alerts.
 */

export type NotificationType =
  | 'task_assigned'
  // The assignee was removed and nobody replaced them (or someone else did):
  // the person who was carrying it is told they no longer are. Bell only —
  // losing work is not an inbox action.
  | 'task_unassigned'
  | 'task_status_changed'
  | 'task_commented'
  | 'mention'
  // Start date reached / due soon / overdue. Its own type (not
  // `task_status_changed`) so muting board churn can't mute a deadline, and so
  // it can email the person carrying the work.
  | 'task_deadline'
  // --- Task-ops automation types. ---
  // Work awaits human review (the in_review gate — agent OR human
  // submission). Actionable.
  | 'task_review_requested'
  // The user was designated a task's reviewer while the work is still in
  // flight — a heads-up, so NOT actionable (bell only, no email). The
  // actionable request follows when the task reaches in_review.
  | 'task_reviewer_assigned'
  // A controlled document was submitted to the user for review
  // (documents/records.ts). Actionable — the named reviewer must know.
  | 'document_review_requested'
  // The user's controlled-document submission was approved / sent back.
  | 'document_review_resolved'
  // An agent needs a human: an automation turn parked on an `ask_human`
  // question (`collab/notify_agent_asks.ts`), or a root escalation / circuit
  // breaker. Actionable.
  | 'agent_escalation'
  // A project agent's run on a task failed and nothing retries it by itself
  // (`collab/service.ts` `notifyAgentRunFailed`): one row for the person who
  // started the run and for the task's watchers, withdrawn when a new run
  // starts. Gated by the `escalation` preference. Actionable.
  | 'agent_run_failed'
  // A schedule was paused because its runs kept failing for a reason the
  // next occurrence would repeat (`automations/trigger-failures.ts`): one
  // row per owner and admin, who fix the automation and turn the trigger
  // back on. Gated by the `automation_alerts` preference; the rest of the
  // 0.4 group (budget_alert / runtime_offline) never made the port.
  // Actionable.
  | 'automation_failed'
  // A message an automation step sent (`notify.member`): the author's own
  // title and words in a frame that names the automation, one row per
  // recipient and step execution — each is news, so it never collapses.
  // Gated by the `automation_messages` preference. Actionable: a person an
  // automation names is being asked to look.
  | 'automation_message'
  // RETIRED — no emitter writes this type anymore (the digest automation was
  // removed). The literal stays so stored rows keep typing; drop it once the
  // stored rows are gone.
  | 'workforce_digest'
  // Inbound customer message in Conversations (automation-driven).
  | 'conversation_message'
  // A conversation was assigned to a member by an admin (targeted; the new
  // assignee is notified, mirroring task_assigned). Actionable.
  | 'conversation_assigned'
  // A OneDrive / Google Drive sync the member owns stopped working — the
  // grant is dead (only reconnecting resumes it) or the failure has lasted
  // an hour (`domains/onedrive/sync-health.ts`). One row per episode, marked
  // read by the run that recovers. Actionable.
  | 'cloud_sync_failed'
  // A member hit a usage limit and asked for more credits
  // (`organizations/routes.ts`): one row per owner and admin, who alone can
  // raise the budget. Actionable.
  | 'usage_credits_requested'
  // An Owner or Admin made an API key that acts as the member in this
  // organization (`api_keys/service.ts`): the member hears of a credential
  // in their name, and can revoke it. Bell only — nothing waits on them.
  | 'api_key_created'
  // An Owner or Admin blocked the member's own API keys in this organization,
  // or lifted the block (`api_keys/blocks.ts`): the holder hears that their
  // keys stopped, or work again, here. Bell only — nothing waits on them.
  | 'api_key_blocked'
  | 'api_key_unblocked'
  // A coding agent the member connected was disconnected by something other
  // than their own hand (`agent_connections/end.ts`): a refresh token used
  // twice, a password or sign-in method that changed, an admin's disconnect.
  // Bell only: never e-mailed, never shown to anyone else.
  | 'agent_connection_ended';
