// The NDJSON user-message line of a stream-json CLI, in a file of its own:
// the exec builder needs it, and the sandbox image runs the exec builder in a
// build stage that holds this folder alone and installs no package
// (services/sandbox-runtime/Dockerfile, `gemini-settings-build`). Nothing here,
// and nothing the exec builder imports, may reach outside the folder.
//
// Single source for the initial prompt and the platform's mid-run steer
// pushes, so they can't drift. Verified on the pinned CLI: it accepts
// {type:"user", message:{role, content:[{type:"text",…}]}} lines; a malformed
// line exits the whole process (the runner re-validates).

/** One newline-terminated stream-json user message. */
export function buildStdinUserMessage(text: string): string {
  return `${JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
  })}\n`;
}
