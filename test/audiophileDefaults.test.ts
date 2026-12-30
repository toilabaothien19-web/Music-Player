import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildDefaultAudiophilePrefs,
  extractAudiophilePrefs,
  resolveTransientFocusLossAction,
} from '@/lib/audiophileDefaults';

describe('audiophile defaults & undo snapshots', () => {
  it('resets Audio Engine prefs to clean defaults while preserving saved devicePresets', () => {
    const savedPresets = [
      {
        deviceKey: 'usb:2972:0128',
        label: 'FIIO QX13',
        preampDb: -4.5,
        filters: [{ enabled: true, type: 'PK', freq: 1000, gain: 2.0, q: 1.4 }],
        updatedAt: 1000,
      },
    ];
    const defaults = buildDefaultAudiophilePrefs(savedPresets);
    assert.equal(defaults.outputMode, 'auto');
    assert.equal(defaults.bitPerfect, true);
    assert.equal(defaults.peqEnabled, false);
    assert.equal(defaults.audioFocusEnabled, true);
    assert.equal(defaults.transientFocusLossMode, 'duck');
    assert.equal(defaults.showNotificationCloseButton, true);
    assert.equal(defaults.terminateOnTaskRemoved, true);
    assert.equal(defaults.devicePresets.length, 1);
    assert.equal(defaults.devicePresets[0].deviceKey, 'usb:2972:0128');

    // Deep clone guarantees snapshot immutability on Undo
    const snap = extractAudiophilePrefs({
      ...defaults,
      outputMode: 'usb_exclusive',
      peqEnabled: true,
    });
    defaults.peqFilters[0].gain = 9;
    defaults.devicePresets[0].filters[0].gain = -9;
    assert.equal(snap.outputMode, 'usb_exclusive');
    assert.equal(snap.peqEnabled, true);
    assert.notEqual(snap.peqFilters[0].gain, 9);
    assert.notEqual(snap.devicePresets[0].filters[0].gain, -9);
  });
});

describe('resolveTransientFocusLossAction', () => {
  it('ducks digitally or via DAC hardware, falls back to pause in Bit-Perfect fixed_100/no-HW mode, and respects pause/ignore', () => {
    assert.equal(
      resolveTransientFocusLossAction({
        mode: 'duck',
        bitPerfect: false,
        volumeControlMode: 'digital',
      }),
      'duck_digital',
    );
    assert.equal(
      resolveTransientFocusLossAction({
        mode: 'duck',
        bitPerfect: true,
        volumeControlMode: 'digital',
      }),
      'duck_digital',
    );
    assert.equal(
      resolveTransientFocusLossAction({
        mode: 'duck',
        bitPerfect: true,
        volumeControlMode: 'dac_hardware',
        hasHardwareVolume: true,
      }),
      'duck_hardware',
    );
    assert.equal(
      resolveTransientFocusLossAction({
        mode: 'duck',
        bitPerfect: true,
        volumeControlMode: 'auto',
        hasHardwareVolume: false,
      }),
      'pause',
    );
    assert.equal(
      resolveTransientFocusLossAction({
        mode: 'duck',
        bitPerfect: true,
        volumeControlMode: 'fixed_100',
        hasHardwareVolume: true,
      }),
      'pause',
    );
    assert.equal(
      resolveTransientFocusLossAction({
        mode: 'pause',
        bitPerfect: false,
        volumeControlMode: 'digital',
      }),
      'pause',
    );
    assert.equal(
      resolveTransientFocusLossAction({
        mode: 'ignore',
        bitPerfect: true,
        volumeControlMode: 'fixed_100',
      }),
      'ignore',
    );
  });
});
