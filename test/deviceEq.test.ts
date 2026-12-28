import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  findDevicePreset,
  removeDevicePreset,
  resolveOutputDevice,
  upsertDevicePreset,
  type DeviceEqPreset,
} from '@/lib/deviceEq';

describe('deviceEq', () => {
  it('resolves USB DAC ahead of system route', () => {
    const dev = resolveOutputDevice(
      { vidPid: '2972:0053', productName: 'FiiO KA13' },
      { kind: 'bluetooth', name: 'Sony WH-1000XM5' },
    );
    assert.deepEqual(dev, {
      key: 'usb:2972:0053',
      label: 'FiiO KA13',
      kind: 'usb',
    });
  });

  it('resolves Bluetooth, wired, and speaker routes', () => {
    assert.equal(
      resolveOutputDevice(null, { kind: 'bluetooth', name: 'AirPods Pro' }).key,
      'bt:airpods-pro',
    );
    assert.equal(
      resolveOutputDevice(null, { kind: 'wired', name: '' }).key,
      'wired',
    );
    assert.equal(
      resolveOutputDevice(null, { kind: 'builtin', name: '' }).key,
      'speaker',
    );
  });

  it('upserts, finds, and removes device presets cleanly', () => {
    const first: DeviceEqPreset = {
      deviceKey: 'usb:2972:0053',
      label: 'FiiO KA13',
      preampDb: -4.5,
      filters: [{ enabled: true, type: 'PK', freq: 1000, gain: 2, q: 1.4 }],
      updatedAt: 100,
    };
    let list = upsertDevicePreset([], first);
    assert.equal(list.length, 1);
    assert.equal(findDevicePreset(list, 'usb:2972:0053')?.preampDb, -4.5);

    const updated = { ...first, preampDb: -6.0, updatedAt: 200 };
    list = upsertDevicePreset(list, updated);
    assert.equal(list.length, 1);
    assert.equal(findDevicePreset(list, 'usb:2972:0053')?.preampDb, -6.0);

    list = removeDevicePreset(list, 'usb:2972:0053');
    assert.equal(findDevicePreset(list, 'usb:2972:0053'), null);
  });
});
