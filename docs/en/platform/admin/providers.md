---
title: AI providers
description: Connect provider credentials, make models available, and diagnose missing model choices.
---

Connect an AI provider before asking Tale to run chats or agents. Under **Settings > AI providers**, Owners, Admins, and Developers manage the credentials their organization uses. The provider defines the connection and supported authentication; a credential supplies your organization's access to it.

<Frame caption="Each row is one credential. The Default badge identifies the credential used when a caller does not name one.">

![The AI providers settings page shows a credential with its provider, authentication method, and Default badge.](/images/get-started/settings-providers.webp)

</Frame>

## Add your first credential

1. Select **Add credential** and choose the provider. The catalog shows configured providers first; choosing one again adds another credential.
2. Choose an **Authentication method** if the provider offers more than one.
3. Check the **Name**. It starts as the provider's name, with a number added when another credential for that provider already uses it: `OpenRouter`, then `OpenRouter 2`. A name that identifies the purpose, such as `Production key` or `Finance team`, makes several credentials for one provider easier to tell apart. Fill in that method's required fields.
4. Review **Model allowlist**. For a provider with a catalog, leaving it empty allows the credential to use that catalog. Providers without a catalog need explicit model IDs.
5. Select **Add credential**. Check the new row and make it the default for that provider when ordinary requests should use it.

For **API key** or **Environment variable** credentials, open a chat and send a short test message with the intended model. A model must be available through an enabled credential and permitted by the organization's model-access rules. Verify subscription credentials with a task or automation agent, as described below. Saving a credential alone does not prove the provider will accept requests.

## Choose an authentication method

| Method | What you provide | When to use it |
| --- | --- | --- |
| **API key** | The provider's secret key | Standard metered API access. The stored secret is encrypted and later shown only as a masked fragment. |
| **Environment variable** | The name of a deployment variable | An operator manages the secret outside the UI. The name must start with `TALE_PROVIDER_KEY_`. |
| **Subscription key** | A supported vendor subscription secret | Runs through the vendor's supported agent runtime in tasks and automations, never in chat. |
| **Subscription broker** | A broker endpoint and token-response configuration | The deployment obtains usable subscription tokens from a broker for the vendor's agent runtime in tasks and automations, never in chat. |
| **Sign-in on a sandbox device** | Nothing. The Claude Code sign-in stays on a connected sandbox device | Runs use that device's own sign-in in tasks and automations, never in chat. |

Only methods supported by the selected provider appear. An environment reference does not create the variable: ask the operator to provision it using the [provider configuration guide](/self-hosted/configuration/providers).

## Use subscriptions in tasks, not in chat

A **Subscription key** or **Subscription broker** credential works only inside the agent runtime it is bound to: Claude Code for an Anthropic subscription and for the Moonshot and Z.ai coding plans, Codex for a ChatGPT subscription, Gemini CLI for Gemini, and Hermes for Nous Portal. Vendors do not permit subscription tokens in other applications, and Anthropic refuses them from any client other than Claude Code. Chat calls the provider's API from Tale itself, so it cannot use a subscription credential.

Tale therefore runs a subscription in tasks and automations, where its runtime works in a sandbox. Chat offers only models that an **API key** or **Environment variable** credential serves. The app says so in three places: the add form shows **Tasks and automations only** when you choose a subscription method, every subscription row in the credentials table carries the same note, and the chat model list names the subscriptions it leaves out.

These runs cost nothing per call. Tale still counts their tokens, and the [usage metrics](/platform/admin/governance/usage-analytics#read-cost-alongside-tokens) show what they would have cost at OpenRouter prices.

To chat with a model you reach through a subscription, add an API key or environment-variable credential for the same provider, or connect a provider such as OpenRouter that serves the model.

## Sign in on a sandbox device

**Sign-in on a sandbox device** runs Anthropic models with the Claude Code sign-in that a connected sandbox device holds. Tale stores no secret for this method, and the token never leaves the device. Like a subscription, it serves tasks and automations, never chat.

To add the sign-in to a device:

1. On the device, run `claude setup-token` and follow the sign-in it opens. Claude prints a long-lived OAuth token.
2. On the device, run `tale sandbox login claude-code` and paste the token. On an isolated raw device, which you [connected with `sudo`](/platform/admin/sandbox-devices#raw-devices), run the command with `sudo` too, so the token is stored for the device's own account.
3. In **Settings > AI providers**, add an **Anthropic** credential with the method **Sign-in on a sandbox device**, and save it. The credential names no token, so there is nothing else to enter.

Runs wait for a connected device that holds a sign-in. When a device's sign-in reaches its usage limit, the run moves to another connected device that holds one. When every device's sign-in is at its limit, the runs wait until the earliest one resets. The devices are listed on the [connected devices page](/platform/admin/sandbox-devices).

## Paste a Claude OAuth token

To use one Anthropic subscription without a broker, choose **Subscription key** and paste a Claude OAuth token, such as one from `claude setup-token`. Tale hands the token to Claude Code as `CLAUDE_CODE_OAUTH_TOKEN` in tasks and automations.

Tale does not refresh a pasted token. When it expires, or you move to another Claude account, use the row's replacement action to paste a new one, then run the task again. [Rotate or retire credentials](#rotate-or-retire-credentials) describes that action.

## Paste an OpenAI ChatGPT subscription token

Choose **Subscription key**, paste the access token, and enter the **ChatGPT account ID** from its `chatgpt_account_id` claim. Codex uses both values. Limit the credential to models your ChatGPT plan supports; it works in tasks and automations, never chat.

When the token expires, use the row's replacement action to paste a new one. Leave **ChatGPT account ID** empty to keep the stored ID, or enter the other account's ID when the new token belongs to a different ChatGPT account.

## Connect a subscription broker

Subscription brokers support Anthropic subscriptions through Claude Code and OpenAI ChatGPT subscriptions through Codex. These credentials serve task and automation agents; chats require direct API credentials, for the [reasons above](#use-subscriptions-in-tasks-not-in-chat).

| Provider and runtime | Target variable |
| --- | --- |
| Anthropic · Claude Code | `CLAUDE_CODE_OAUTH_TOKEN` |
| OpenAI · Codex | `TALE_SUBSCRIPTION_TOKEN` |

When adding the credential, choose **Subscription broker** and obtain the endpoint and authentication details from your operator. Use an endpoint that serves only the selected provider. For example, `/api/tokens/anthropic` or `/api/tokens/openai` on your broker.

Set **Token array path** to `$.tokens`, **Token field** to `access_token`, and **Target environment variable** to the value above. Under **Advanced**, use `status` for **Status field**, `active` for **Active status value**, and `expires_at` for **Expiry field**, and leave **Expiry safety margin (ms)** at its default. A broker can hold back an account whose token is about to be refreshed while another account can take the work (`hold: "refresh"`); Tale still uses it when no other available account can take the turn, for example while the others cool down after a rate limit. Your broker may use different paths. OpenAI pools must also supply the vendor's `account_id` for every usable token; the broker's own `id` is a separate account identifier.

For OpenAI, restrict **Model allowlist** to model IDs your ChatGPT plan supports. The OpenAI API catalog can include models that the subscription cannot use.

To run a GPT-6 model on the ChatGPT subscription, save the OpenAI broker credential, then configure a [project agent](/platform/projects/project-agents) with **Agent runtime** set to **Codex**. Under **Model**, search for the model ID, such as `gpt-6.1-sol`, and select the entry marked **OpenAI · Subscription**. [Run the GPT-6 models](#run-the-gpt-6-models) explains where else each model runs.

Choose **Token selection** according to how you want to distribute new agent turns:

- **Random**, the initial choice, picks uniformly from the usable accounts for each selection.
- **First usable** always takes the first usable account in the broker's order. Use it for an ordered preference, not to spread work.
- **Round-robin** picks the usable account that was selected least recently. All backend processes share the selection history for this organization and credential, including concurrent requests. Reordered responses and backend restarts preserve that history; stable broker account IDs also preserve it across token refreshes. This distributes selections; it does not promise equal token usage or equal numbers of running agents.

Save the credential, then run a short task or automation with the matching provider and agent runtime. Check that the agent completes a reply. If no account is usable, ask the operator to check account authorization, token expiry and planned refreshes, and reported quota. The [broker configuration reference](/self-hosted/configuration/providers#connect-a-subscription-broker) explains the optional account metadata, defaults and recovery.

## Run the GPT-6 models

The OpenAI catalog includes GPT-6 Astra (`gpt-6-astra`), GPT-6 Sol (`gpt-6-sol`), GPT-6 Luna (`gpt-6-luna`) and GPT-6.1 Sol (`gpt-6.1-sol`).

- **Chat** offers all four through an OpenAI **API key** or **Environment variable** credential, automatic model selection included. Astra and GPT-6.1 Sol make tool calls only through OpenAI's Responses API, so Tale calls them through it. GPT-6 Sol and Luna accept the chat's tools only with reasoning switched off, so the picker offers no effort levels for them.
- **Project agents and automations** run Astra and GPT-6.1 Sol only on **Codex**, the runtime that speaks the Responses API, on an API-key, environment-variable or ChatGPT-subscription credential. The model picker offers them for no other runtime.

## Configure Azure or another custom endpoint

Azure OpenAI requires **Endpoint URL**, typically `https://<resource>.openai.azure.com/openai/v1`. Each credential belongs to that resource. Azure model IDs are the deployment names configured in the Azure resource, so enter those names in **Model allowlist**; an empty list provides no models when there is no catalog to inherit.

Use the provider's documented endpoint and model identifiers. A display name from a marketing page is not necessarily the identifier accepted by its API.

## Define a custom provider

An organization can connect an endpoint the shipped catalog does not list: a self-hosted model server such as vLLM or Ollama, or an internal gateway that speaks the OpenAI or Anthropic API. Select **Add credential** and choose **Custom provider**, the entry pinned under the catalog:

1. Enter a **Provider name**. It names the provider and this credential, and the provider's identifier is derived from it.
2. Choose the **API format** the endpoint speaks and enter its **Base URL**, the API root the platform appends its paths to. A public host needs `https`. For a gateway such as Bifrost or LiteLLM, the API root usually ends in `/v1` (`https://gateway.example.com/v1`); the address of its dashboard is a web page, not the API.
3. Under **Models**, keep **Discover from the endpoint** to read the server's `/models` listing with this key, or choose **Enter model IDs** and list the exact IDs in the **Model allowlist** for an endpoint that cannot list them.
4. Fill in the **API key** (or the environment variable) and select **Add credential**.

Before you add it, **List models** reads the endpoint's `/models` with the API key you typed, nothing saved yet, and offers the models it lists in the **Model allowlist**. A gateway that lists its models only for a key, such as Bifrost with virtual keys, answers here with the models that key may use. If the listing is refused, the dialog says whether it sent a key: without one, the endpoint needs a key; with one, it refused that key. Once the base URL and the key are both entered, the list loads by itself when you stop typing, once for each address and key; **List models** lists again. When you add the provider, its models load with the new key, so the row and the model pickers offer them without **Check models**.

The credential row now shows the provider with a **Custom** badge, and the provider appears in the **Add credential** catalog with the same badge; choosing it there adds another credential for it. A private or loopback address also needs the deployment's private-host opt-in, which an operator sets; saving the credential does not grant it. Ask your operator to prepare endpoint access and deployment policy, then follow [Connect a local model server](/tutorials/admin/connect-local-provider). If coding agents will use the provider, test an agent session too: their model traffic passes through a separate gateway, which also needs network access and certificate trust.

A gateway often lists the vendor models it routes without saying what each one supports. For such a model, Tale uses what its own model catalog knows about it: whether it reads images, takes tools and lets you set a reasoning effort. Its context window and its longest reply come from there too when the listing leaves them out. For model IDs you entered yourself, those two sizes are all Tale takes from its catalog. A context window nobody states is assumed to hold 128,000 tokens. A model Tale doesn't know is offered with tools and without image input: it is told an image is attached but doesn't see it. A model whose name says it creates images, such as `gemini-3.1-flash-image`, is recognized as an image model even when Tale doesn't know it. An embedding, speech or image model that Tale recognizes isn't offered in chat. An embedding model is offered for knowledge search under **Settings > Data residency > Embedding model** instead, and an image model for [image generation](/platform/admin/governance/content-models#let-agents-generate-images) under **Settings > Governance > Models**. Tale reads no vector width from a gateway's listing, so choosing an embedding model there fills the width only where Tale's own catalog states it for that model, such as 1536 for `openrouter/qwen/qwen3-embedding-8b`.

For an OpenAI model whose tools OpenAI serves with reasoning only through its Responses API, such as GPT-5.6 Luna, chat uses the gateway's Responses API (`/responses` under the base URL). A gateway that converts such a model's answer back to Chat Completions can lose a tool call's input, and a step such as reading a web page then fails because the address is missing. If the gateway has no Responses API or doesn't let the key use it, chat uses Chat Completions instead. If a tool call from another model on the gateway arrives without its input, chat sends that model's later requests through the Responses API.

A gateway may also refuse to create images through its images API for a model it reaches only through chat, as Bifrost does for the image models it routes to OpenRouter. Tale then asks the same model for the image through Chat Completions, and does the same when the images API answers with no image at all; both answers are booked if both are billed. Once Chat Completions has served the model, Tale keeps asking there first for up to a day. Bifrost passes such an image on from version 2.4.0; an older Bifrost drops it, and the image request fails with a note that the model answered without an image. **Automatic** never picks a gateway's image model; select it under image generation to use it.

From the row's menu, **Check models** reads the endpoint's model list again with this credential's key, whether or not it is the default or enabled; in **Edit credential**, **List models** does the same before you save, **Edit credential** changes the base URL, API format and model source beside the credential's name, and **Delete** removes the credential. In the edit, **Save** changes the provider and the credential together: a duplicate name or a stale version is refused before either changes. If someone saved the provider or this credential after you opened the dialog, your save is refused instead of overwriting their change; reopen the dialog to load the current settings. Deleting a provider's last credential removes the provider itself, and the dialog says so beforehand. Every saved version of the definition stays in the organization's configuration history. Facts the form does not cover, such as a coding-agent endpoint, are set in the definition file the [provider configuration guide](/self-hosted/configuration/providers) describes.

If the connection drops during **Save**, the outcome may be unknown. Reload the page and check both the provider settings and the credential before retrying; a connection error does not prove that the save was rolled back.

## Select a default and restrict model access

Choose **Make default** from a credential's row menu. There is one default per provider; selecting another moves the badge. Disabled credentials cannot become the default. If no default exists, a caller must explicitly name a credential.

A credential's **Model allowlist** limits only that credential. [Models](/platform/admin/governance/content-models) sets default models and access rules for people, teams, and roles across providers. Both restrictions apply; widening one list cannot bypass the other.

The **Agent runtimes** section below the credentials is read-only. It shows available models and subscriptions for each agent runtime; change the credentials above to change that configuration. An agent runtime is marked **Recently failing** when at least half of its runs in the last 30 minutes failed, counting from three runs. When that check can't be read, a notice above the list says so, with **Try again**.

## Recover a missing or failing model

- If a provider has no default, select the intended active credential and make it the default.
- If the catalog failed to load, use **Refresh catalogs** and inspect the provider's result. Live catalogs are cached; built-in catalogs change with the platform, apart from their prices, which Tale [reads from OpenRouter once a day](/platform/admin/governance/usage-analytics#openrouter-prices).
- If the page says **Couldn't load the providers.**, or the credentials table shows an error in place of its rows, Tale couldn't read them; nothing was removed. Select **Try again**. While the providers can't be read, **Add credential** shows the same notice instead of the catalog.
- If a custom provider's row reads **Model catalog unavailable** because the base URL answered with a web page or has no model list, the base URL isn't the API root. Correct it with **Edit credential**; for most gateways it ends in `/v1`.
- If the row or the **Refresh catalogs** result says the endpoint couldn't be reached, needs an API key, refused the API key, or answered with a server error, the server's own words follow in parentheses, such as the HTTP status, whether the listing sent a key, or the connection error. Check that the endpoint is running and that this deployment can reach it; when the endpoint needs a key and none was sent, give the provider a default credential with its key; when it refused the key, replace the key of the provider's default credential; or refresh again later after a server error. Any other failure only says that the endpoint's model listing is unavailable; the backend log names its cause on a line that starts with `[catalog]`.
- If the row says it shows Tale's built-in list or the last loaded list, the provider's live list couldn't be loaded. The models shown stay available, but newer ones may be missing. Fix the reason the row names, then select **Refresh catalogs**.
- If a model is missing, check both the credential's allowlist and organization model-access rules. For a catalog-free provider, check the exact model IDs.
- If a request is rejected, verify the credential's enable state, provider account access, endpoint, and provider-side quota before changing model rules.

## Rotate or retire credentials

Use the row's replacement action to rotate a secret while keeping its name and references. **Disable** pauses a credential without removing its configuration; **Enable** restores it. Confirm a replacement works with the intended model.

<Warning>

Deleting a credential removes access for callers that depend on it. Move those callers first. If you delete the default, select a replacement default so unnamed requests can resolve a credential. A credential the knowledge embedding model resolves — the one named under **Settings > Data residency > Embedding model**, or that provider's last active default — cannot be deleted: the delete dialog names the dependency and Tale refuses the delete. Choose another credential for the embedding model first.

Deleting a provider's last active credential also stops its models from being offered. If settings still name them — default models, model access, the vision, audio transcription or image generation model, the standard agent, or project agents — the delete dialog lists them. The delete still goes through and leaves those settings as they are; choose other models for them afterwards (see [Models](/platform/admin/governance/content-models)).

</Warning>
