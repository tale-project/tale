/**
 * Reads the machine type a Windows executable (PE) declares, so a binary
 * cross-compiled on Linux is shown to carry the architecture it was built
 * for before a Windows host runs it. A Windows arm64 host also runs x64
 * code under emulation, so a passing run alone would not tell the two apart.
 *
 * Run: bun run scripts/pe-machine.ts <path/to/tale.exe> <x64|arm64>
 */

import { readFileSync } from 'node:fs';

const MACHINES = { x64: 0x8664, arm64: 0xaa64 } as const;

export type PeArchitecture = keyof typeof MACHINES;

/** The COFF machine field of a PE image, or an error naming what is wrong. */
export function peMachine(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 0x40 || view.getUint16(0, true) !== 0x5a4d)
    throw new Error('not a PE image: no MZ header');
  const header = view.getUint32(0x3c, true);
  if (header + 6 > bytes.byteLength)
    throw new Error('not a PE image: the PE header lies past the end');
  if (view.getUint32(header, true) !== 0x00004550)
    throw new Error('not a PE image: no PE signature');
  return view.getUint16(header + 4, true);
}

/** The architecture a PE image declares, or undefined for any other machine. */
export function peArchitecture(bytes: Uint8Array): PeArchitecture | undefined {
  const machine = peMachine(bytes);
  return (Object.keys(MACHINES) as PeArchitecture[]).find(
    (architecture) => MACHINES[architecture] === machine,
  );
}

function isArchitecture(value: string | undefined): value is PeArchitecture {
  return value !== undefined && Object.hasOwn(MACHINES, value);
}

if (import.meta.main) {
  const [path, expected] = process.argv.slice(2);
  if (!path || !isArchitecture(expected)) {
    console.error('usage: bun run scripts/pe-machine.ts <file> <x64|arm64>');
    process.exit(2);
  }
  const bytes = readFileSync(path);
  const machine = peMachine(bytes);
  const actual = peArchitecture(bytes);
  if (actual !== expected) {
    console.error(
      `pe-machine: ${path} is ${actual ?? `machine 0x${machine.toString(16)}`}, expected ${expected}`,
    );
    process.exit(1);
  }
  console.log(`pe-machine: ${path} is ${actual}`);
}
