---
title: Ask about files and images
description: Attach a document, image, or recording to a chat and understand when its contents are ready for the assistant.
---

Attach a file when it is needed for the current conversation. The assistant receives images, retrieves text from supported documents, and reads transcripts of recordings. For files that several chats should reuse, upload them to a [project](/platform/projects/manage-files) or the [Knowledge library](/platform/knowledge/documents) instead.

## Add an attachment

Open the `+` menu beside the message field and choose **Add photos & files**. You can also drag files onto the composer or paste a screenshot into the message field. A message can carry up to ten files.

Images appear as thumbnails; other files appear as named chips. A document’s chip shows **Reading…** while Tale reads it, which takes a few seconds, then its size: the assistant can read it, while Tale indexes it for search in the background. Only a very large document shows its indexing progress instead, as described below. Check the filenames before sending. Use a staged attachment’s remove control to leave it out of the message.

After sending, **Edit message** changes the text in a new version of the conversation and keeps the original attachments. You do not need to upload them again.

<Frame caption="A staged document shows its name and size: it is ready to send with your question.">

![The chat composer shows an attached document above the message field, with its file size and a control to remove it.](/images/platform/chat-document-attachment.webp)

</Frame>

Write a question that tells the assistant what to look for, such as “Read the meeting note and list the decisions, their owners, and any missing deadlines.” Attaching a file without a question leaves the intended task unclear.

When you try to attach audio or video, Tale checks whether the organization has an available transcription model. If the check prevents the upload, a dialog explains the problem and offers the recovery actions you can use. Those files are refused before transfer; other supported files in the same selection can still upload. Close the dialog to keep composing, follow the settings action if you have access, or ask an admin to check [Models](/platform/admin/governance/content-models).

## Understand what the assistant receives

| Attachment | What the model uses | What to check |
| --- | --- | --- |
| Image or pasted screenshot | The image itself, when the selected model supports vision; otherwise a [text reading of it](#images-for-text-only-models). | Confirm the picker offers an image-capable model and the text is legible. Tale makes an image over 1 MB smaller before it uploads it, to 2 MB at most, the largest image a model is shown. An animated GIF is never made smaller: over 2 MB, the model gets only its name, and the composer says so. |
| PDF, modern Office document, or supported text file | The document’s text, which the assistant reads with its retrieval tools: from the search index, or, while the document is still being indexed, from the text Tale read when it was uploaded. | Check for a reading step in the reply. A PDF, Word, PowerPoint, or OpenDocument file over 50 MiB, a spreadsheet over 20 MiB, a text file over 4 MiB, or a file with more than about four million characters of text can only be read once it is indexed. |
| Audio or video file | A text transcript. | An admin must configure transcription; check names, numbers, and specialist terms against the recording. |
| Legacy Office file without a text extractor | The filename, without searchable document text. | Save it as `.docx`, `.xlsx`, or `.pptx` and attach that copy. |

The assistant also receives every attachment’s file type and size, so it can answer questions about them without reading the file.

File upload support and text extraction are separate. A file that appears in the chat is not necessarily a file whose contents the assistant can read. Your organization’s secret scan and privacy (PII) policy apply to an attachment the same way they apply to the search index: a document they refuse cannot be read, not even by code the assistant runs, and a policy that masks personal data masks it in what the assistant reads.

## When the model cannot see images {#images-for-text-only-models}

A model that only reads text cannot look at a picture. When the model you chose is one of them, Tale has the organization’s vision model read each image the message carries, and each image of the earlier messages in the chat, and gives that text to the model before it answers. You can ask about a screenshot or a diagram as usual; the reply starts once the images have been read.

- **What the model gets.** The vision model transcribes the text it finds, in the language the text is written in and with tables kept as tables, then briefly describes the rest: the parts of a diagram and where its arrows point, the values in a chart, the layout. The model answers from that reading, not from the pixels, and a reading can contain mistakes. Check names, numbers and small print against the image.
- **Who reads the image.** The model your admins chose under **Settings > Governance > Models**, or, on **Automatic**, one the organization can reach; see [Models](/platform/admin/governance/content-models). It can be a different model from the one you chose, from another provider, and that provider receives the image. When the organization has no such model, or the one it pinned cannot be served, the assistant tells you it could not read the image.
- **What it counts against.** Each image read is an AI request that counts against you, like a chat reply, and appears under `image-read` in Usage analytics; [How usage is counted](/platform/admin/governance/usage-attribution) says who each request counts against. A usage limit that applies to you can stop a read. Your message is still answered, and the assistant says that a limit kept it from reading the image.
- **What Tale keeps.** Nothing is stored with your message or the file. The server keeps a reading in its memory for up to half an hour, so a follow-up question does not read the image again. After that, after a restart, or on another server, the image is read again.
- **What stays unread.** The organization’s secret scan and privacy (PII) policy apply to a reading as they do to a document: a policy that masks personal data masks it in the reading, and one that blocks it refuses the reading. A reply reads at most the eight most recent images of the chat. An image over 2 MB, and one the vision model fails to read or takes longer than 45 seconds to read, stay unread. The assistant is told why and says so instead of guessing.

## Send while processing continues

If documents are still being read, or recordings or video links are still processing when you send, Tale queues the message and sends it after they are ready. Reading a document takes a few seconds: the message does not wait for its search index. The exception is a document too large to read before it is indexed — a PDF, Word, PowerPoint, or OpenDocument file over 50 MiB, a spreadsheet over 20 MiB, a text file over 4 MiB, or a file with more than about four million characters of text — which holds the message until its indexing finishes; its chip shows the progress. The queued message appears above the composer. Cancel it there if you need to change the question; its text returns to the field.

Paste a supported video link into the message field to start creating an attachment. A URL entered by typing stays ordinary message text. Tale retrieves captions first and uses audio transcription when captions are unavailable, then supplies the transcript to the assistant. When the captions show two people speaking at the same moment, the transcript keeps the words of both. Pasting a link remains available without a transcription model because usable captions do not need one. Pasting a link again in an existing chat before sending reuses the attachment that chat already has for it, even if you pasted the link in another chat in between; each chat keeps its own. A failed or removed attachment, or one added more than a day earlier, is not reused. If that link fails, retry it or remove it before sending. If Tale cannot remove a link, its chip comes back and a message says why; the link stays attached until a removal succeeds.

A model change applies to new transcription work; completed attachments keep their existing transcript. Uploading the same bytes again reuses completed work for the same transcription target, but transcribes them again when the target provider or model differs.

## Keep the file in the right place

Chat attachments belong to that conversation. They do not automatically enter the organization’s Knowledge library or become available in another chat. Switching conversations clears staged attachments, so check the chips again after changing chats.

A regenerated reply uses the original message’s stored attachments. If you need to ask about a different version of a file, send the new file and identify which version the assistant should use.

<Tip>

For recurring questions about a brief or policy, put the file in the appropriate project once. Start later chats inside that project instead of uploading a separate copy each time.

</Tip>

## Resolve attachment problems

| Symptom | Action |
| --- | --- |
| The image cannot be read by the selected model | Choose a vision-capable model. A model that cannot see images gets a reading of the image from the organization’s vision model instead; if the assistant says it could not read the image, see [When the model cannot see images](#images-for-text-only-models) for the possible reasons. On Auto, Tale considers compatible image models; if none are available, ask an admin to configure one. |
| The composer says an image is larger than 2 MB | The model will get only that image’s name. Attach a smaller copy, or a PNG or JPEG instead of an animated GIF. |
| Processing fails | Retry the file. If a small supported file also fails, ask an admin to check storage, indexing, or transcription as indicated by the error. |
| The assistant knows the name but not the contents | Check the format and processing status. Convert legacy files to a supported modern format. |
| A document shows **Can't be read** | Your organization’s secret scan or privacy (PII) policy refuses its content. Remove the password, key, or personal data from the file and attach it again, or ask an admin about the policy. |
| A document shows **No readable text** or **Can't be opened** | Tale found no text in the file: it is empty, a scan without a text layer, damaged, or password-protected. Attach a copy with a text layer and without a password. |
| The answer invents detail from a recording | Check the transcript against the recording and supply the corrected passage before continuing. |
| A queued message has not sent | Inspect every attachment’s status, including video links. Remove or retry failed items. |
| A removed video link comes back | Tale could not remove it, and the message that appears says why. The link is still attached. Remove it again once the cause is resolved, for example when your connection is back or after you sign in again. |

Return to [Chat basics](/platform/chat/basics) to check sources and continue the conversation.
