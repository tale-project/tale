# Providers — who can define a model provider, and when one cannot be removed

> **Prefix** `PROV-` · **Docs** [`admin/providers`](../../../../../docs/en/platform/admin/providers.md)

A provider is a service an organization gets its AI models from. Some ship with Tale; an
organization can also define its own, with its address and the models it offers. These rules
cover who can change an organization's own provider definitions, what a change is held to, whose
models each provider lists and how large they are, and where the prices of the shipped models come
from. The rest of the shipped providers and the credentials are not covered; see Not yet.

## Defining a provider

### PROV-R1 · A member cannot change or delete a provider definition

A member is refused (HTTP 403). An owner, an admin and a developer can define, change and
delete a provider.

- **Example**: Mia is a member. She saves a new provider definition → refused.

### PROV-R2 · A definition with an unknown field or an invalid value is refused as a whole

The same holds for a request that is not valid JSON. Nothing is saved, and the refusal does
not repeat what was sent, so a mistyped key cannot end up in an error message.

- **Example**: Noah saves a definition with a field the platform does not know → refused, and
  the stored definition is unchanged.

### PROV-R3 · A change made from an outdated copy of a definition is refused

A save or a delete says which version of the definition it started from. When the definition
changed in between, it is refused (HTTP 409).

- **Example**: Noah and Ada open the same provider. Ada saves first. Noah deletes it from the
  page he opened earlier → refused.

### PROV-R4 · A provider that is still in use cannot be deleted

The delete is refused (`PROVIDER_IN_USE`). Once nothing uses the provider, it is deleted, and
the definition it had is kept in the history.

- **Example**: An agent is set to a model of a provider Ada's organization defined. Ada
  deletes the provider → refused.

## Listing a provider's models

### PROV-R5 · A listing with a key that is not saved goes to its asker alone

While a provider is being set up, its models can be listed with the key typed beside it, or
with one saved key the person names. The answer is never kept or shown to anyone else, and a
refused listing says whether a key was sent. A key goes only to the provider's own model
listing, never to a public catalog the provider reads instead, and a saved key lists even
while its credential is disabled.

- **Example**: Ada types a gateway's address and her key, then lists its models → she sees
  the models her key may use. Noah, in another organization, lists the same gateway without
  a key → refused, told that no key was sent.

### PROV-R6 · Each provider lists only its own models

A provider's model list comes from that provider alone, so an organization's own provider never
adds models to a shipped one, never removes any from it, and never replaces its list. A
provider whose list cannot be fetched changes no other provider's list; an organization's own
provider shows the failure on its own entry.

- **Example**: Ada's organization uses OpenRouter. She defines its own provider at an address
  that does not resolve → OpenRouter still lists all its models, and the new provider lists none
  and says its address cannot be reached.

### PROV-R12 · A model Tale knows keeps its own size where its provider does not say it

Some providers list their models by name alone, and others list nothing, so an admin types the
model IDs. When Tale's built-in lists hold a model of that ID, in either spelling of it, the model
has the context window and the longest reply they give. A window the provider itself publishes
always wins. For an ID they do not hold, such as the name of an Azure deployment, a window of
128,000 tokens is assumed. A typed ID takes those two sizes and nothing else: not that the model
reads images, not a reasoning effort and no price. An organization's context limit narrows the
window of its agents and chats as before, and never widens it.

- **Example**: Ada's organization uses a gateway that lists no models. She types `claude-opus-5-6`
  and `gpt-5-eu-prod` → an agent on the first works in a window of 1,000,000 tokens, one on the
  second in 128,000.
- **Example**: Ada then sets a context limit of 300,000 tokens for all users → the agent on
  `claude-opus-5-6` works in 300,000.
- **Example**: Noah's own model server lists `glm-5.2` with the 131,072 tokens it was started
  with → his agents work in 131,072, however much the vendor offers.

### PROV-R9 · A provider that shows a fallback list says so

When a provider's live list cannot be fetched, the provider keeps serving the last list that was
fetched or, when there is none, the list Tale ships for it. Its own entry in the provider
settings then says which of the two it shows and why the live list failed. The models stay
usable, and no other provider's entry changes. A provider with neither list shows the failure
alone. The places where a person picks a model do not show the fallback. When only OpenRouter's
separate list of transcription models fails, its entry does not say so.

- **Example**: Tale starts while OpenRouter cannot be reached → OpenRouter offers the models Tale
  ships for it, and its entry says that this is Tale's built-in list and that OpenRouter could
  not be reached. Once the live list loads, the note is gone.

## Model prices

### PROV-R7 · Prices are read from OpenRouter once a day, and the last ones read stay in use

An installation starts with the prices its version shipped with. Once a day Tale reads
OpenRouter's public price list and the shipped models' own pages there, and prices everything
from then on with what it read: chats, limits, agents and the figures at OpenRouter's prices. A
model is priced as its own vendor sells it, not as the cheapest host does. When a reading fails,
the prices there are stay in use and it is tried again an hour later. A price that rose tenfold
or fell below a tenth is not believed: the model keeps the one it had until a new version of Tale
brings the new one. What counts is what a call would be charged, and without a price of its own
cached input is charged like any other. An owner, an admin or a developer can have the prices read
at once.

- **Example**: A vendor halves a model's price on Monday → from Tuesday on, Mia's chats with it
  cost half, without an upgrade of Tale.
- **Example**: One day OpenRouter's list leaves out what cached input costs → Mia's long chats
  still cost what they did the day before.

### PROV-R8 · Reading prices tells OpenRouter nothing about an organization

What goes out names the models Tale ships and the ones whose listed price changed, the same for
every installation, and no key, organization or person. An operator can switch the reading off;
the prices the installed version shipped with then apply, whatever had been read before.

- **Example**: Ada's organization uses three models → the reading asks for the same pages as in an
  installation that uses none of them.

## Not yet

- **The providers that ship with Tale**, and how an organization's own definition appears
  beside them in the list (`config.ts`).
- **Refreshing the list of models** a provider offers for everyone.
- **Credentials**: see the provider credentials spec.
- **Which models an organization can use for chat, embedding and transcription**, and the
  message when none is set for transcription (`NO_TRANSCRIPTION_MODEL`).
