import { expect, test } from 'bun:test';

import { peArchitecture, peMachine } from './pe-machine';

/** A minimal PE prefix: the MZ stub, its pointer, the signature and machine. */
function image(machine: number, header = 0x80): Uint8Array {
  const bytes = new Uint8Array(header + 24);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0x5a4d, true);
  view.setUint32(0x3c, header, true);
  view.setUint32(header, 0x00004550, true);
  view.setUint16(header + 4, machine, true);
  return bytes;
}

test('reads x64 and arm64 machine types', () => {
  expect(peArchitecture(image(0x8664))).toBe('x64');
  expect(peArchitecture(image(0xaa64))).toBe('arm64');
});

test('names no architecture for another machine', () => {
  expect(peMachine(image(0x014c))).toBe(0x014c);
  expect(peArchitecture(image(0x014c))).toBeUndefined();
});

test('refuses what is not a PE image', () => {
  expect(() => peMachine(new Uint8Array(16))).toThrow('no MZ header');
  const elf = new Uint8Array(0x80);
  elf.set([0x7f, 0x45, 0x4c, 0x46]);
  expect(() => peMachine(elf)).toThrow('no MZ header');
  const past = image(0x8664);
  new DataView(past.buffer).setUint32(0x3c, past.byteLength, true);
  expect(() => peMachine(past)).toThrow('past the end');
  const unsigned = image(0x8664);
  unsigned[0x80] = 0;
  expect(() => peMachine(unsigned)).toThrow('no PE signature');
});

test('reads a view into a larger buffer at its own offset', () => {
  const backing = new Uint8Array(512);
  backing.set(image(0xaa64), 64);
  expect(peArchitecture(backing.subarray(64))).toBe('arm64');
});
