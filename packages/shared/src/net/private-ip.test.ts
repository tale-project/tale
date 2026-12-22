import { describe, expect, it } from 'vitest';

import { isUnroutableAddress } from './private-ip';

describe('isUnroutableAddress', () => {
  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '169.254.1.1',
    '169.254.169.254',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '[::]',
    '0:0:0:0:0:0:0:0',
    'fe80::1',
    '[fe80::1%eth0]',
    'febf::1',
    'ff02::1',
    // IPv4-mapped spellings are judged as the IPv4 they carry.
    '::ffff:169.254.1.1',
    '[::ffff:a9fe:101]',
    '::ffff:0.0.0.0',
  ])('refuses %s', (address) => {
    expect(isUnroutableAddress(address)).toBe(true);
  });

  it.each([
    // Where a NAS sits, and where a test server sits on the same machine.
    '192.168.1.20',
    '10.0.0.5',
    '172.16.4.9',
    '100.64.0.1',
    '127.0.0.1',
    '[::1]',
    '::1',
    'fc00::1',
    'fd00::5',
    '::ffff:192.168.1.20',
    '::ffff:7f00:1',
    // Public addresses.
    '8.8.8.8',
    '2001:4860:4860::8888',
    // A name is not an address: only what it resolves to is judged, at the dial.
    'nas.lan',
    'localhost',
    '',
  ])('leaves %s to the other checks', (address) => {
    expect(isUnroutableAddress(address)).toBe(false);
  });
});
