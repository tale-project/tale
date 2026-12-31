---
title: Admin
description: Set up access, AI services, security, and organization settings.
---

Use organization settings to give people access, connect the services they need, and control how Tale handles work and data. Start with the task you need to complete; you do not have to configure every area before your team can begin.

<Video src="/videos/en/tutorials/ep9-governance/ep9-governance.en.mp4" poster="/videos/en/tutorials/ep9-governance/ep9-governance.en.webp" captions="/videos/en/tutorials/ep9-governance/ep9-governance.en.vtt" lang="en" title="Episode 9 — Governance, cost & trust" caption="Episode 9 — Governance, cost & trust (3:01)">

</Video>

## Set up a working organization

1. [Add members and choose their roles](/platform/admin/members-and-roles). Give each person the access their work requires.
2. [Create teams](/platform/admin/teams) when several people need the same project or conversation access.
3. [Connect an AI provider](/platform/admin/providers) so chats and agents have models available.
4. [Add connector credentials](/platform/admin/connectors) for the external services your workflows use.

Owners and Admins manage organization settings. Developers can reach the technical settings needed for integrations, but cannot manage members or open the full governance area. Personal account settings remain separate.

## Choose the right control

| You need to… | Open… |
| --- | --- |
| Choose default models or restrict model choices | [Models](/platform/admin/governance/content-models) |
| Limit usage, uploads, or retention | [Policies and limits](/platform/admin/governance/policies-and-limits) |
| Filter messages and set organization instructions | [Guardrails](/platform/admin/governance/guardrails) |
| Investigate actions or spending | [Audit logs](/platform/admin/governance/audit-logs) or [usage metrics](/platform/admin/governance/usage-analytics) |
| Find failing chat replies, agent runs, or automation runs | [Chat metrics](/platform/admin/governance/chat-metrics) or [runs and projects](/platform/admin/governance/operations-metrics) |
| Report usage, cost, and results for a month or any other period | [Metrics](/platform/admin/governance/metrics) |
| Recover retained data or preserve it against deletion | [Trash](/platform/admin/governance/trash) or [legal hold](/platform/admin/governance/legal-hold) |
| Review an erasure request | [Data subject requests](/platform/admin/governance/data-subject-requests) |
| Rename the organization, set its agents' default language, or delete it | [Organization settings](/platform/admin/organization) |

## Sign-in, integrations, and appearance

Configure [enterprise SSO](/platform/admin/enterprise-sso) for your identity provider and [two-factor authentication](/platform/admin/two-factor-authentication) for account protection. Use [API keys](/platform/admin/api-keys) when software needs to call Tale; a coding agent can also sign itself in, and [Connected agents](/platform/admin/connected-agents) shows those connections. A coding agent connected either way can change many of these settings itself, within the role of the key's owner or of the person who signed it in; [Settings over MCP](/develop/mcp-settings) lists which.

[Branding](/platform/admin/branding) changes the organization's logo and colors. [Sandboxes](/platform/admin/sandboxes) shows execution capacity and workload limits; with [sandbox devices](/platform/admin/sandbox-devices), your organization's sandboxes run on machines of your own. For a project agent's access to these resources, read [Agents (admin view)](/platform/admin/agents).

After an upgrade, [What's new](/platform/admin/changelog) helps you check which platform changes affect your team.
