/** What a calculation returned, and the work it took. */
export interface ProcessorTime<T> {
  result: T;
  /** The time a processor spent on it, in milliseconds. */
  ms: number;
}

/**
 * Runs a calculation and measures the processor time its thread spent on it.
 *
 * A budget on a calculation is about the code, and the clock on the wall also
 * counts every moment the processors give to something else. With sixty busy
 * processes on twelve processors, 41 ms of work took 265 to 457 ms by that
 * clock, in each of nine runs, so the fastest of several runs fails a budget
 * of 250 ms too. By the thread's own clock it took 44 to 66 ms.
 *
 * Only for work that stays on the thread: what it awaits, or hands to a worker
 * or another process, is not counted.
 */
export function processorTime<T>(calculate: () => T): ProcessorTime<T> {
  const before = process.threadCpuUsage();
  const result = calculate();
  const { user, system } = process.threadCpuUsage(before);
  return { result, ms: (user + system) / 1000 };
}
