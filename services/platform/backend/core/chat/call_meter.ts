/**
 * Where a model call the platform makes for a person is held and booked.
 *
 * Core code runs on a ctx shim that has no ledger of its own, so the host
 * hands such a call a meter, the way the connector bridge takes its dispatch.
 * The call is small — a thread's title, the reading of a picture — but it is
 * a model call the organization pays for: held against the limits that bind
 * its person while it runs, and booked after it, whether or not its reply is
 * of any use.
 */
export interface CallMeter {
  /** Hold the call's worst case; `null` when a limit refuses it. */
  open(call: {
    provider: string;
    model: string;
    promptTokens: number;
    maxOutputTokens: number;
  }): Promise<{ lease: unknown } | null>;
  /** Book what the call reported in its hold's place. */
  settle(
    lease: unknown,
    usage: {
      provider: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
    },
  ): Promise<void>;
  /** Release the hold of a call that reported nothing. */
  release(lease: unknown): Promise<void>;
}
