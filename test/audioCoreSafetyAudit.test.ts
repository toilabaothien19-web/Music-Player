import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { resolveEffectiveVolumeTarget } from '../src/lib/audiophileVolume.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('resolveEffectiveVolumeTarget covers full routing and failure matrix', () => {
  // fixed_100 always locks both stages regardless of output route.
  assert.equal(
    resolveEffectiveVolumeTarget({
      mode: 'fixed_100',
      outputMode: 'usb_exclusive',
      connectedDac: { hasVolumeControl: true },
    }),
    'fixed_100',
  );
  assert.equal(
    resolveEffectiveVolumeTarget({
      mode: 'fixed_100',
      outputMode: 'android_direct',
      connectedDac: null,
    }),
    'fixed_100',
  );

  // digital always uses DSP digital attenuation.
  assert.equal(
    resolveEffectiveVolumeTarget({
      mode: 'digital',
      outputMode: 'usb_exclusive',
      connectedDac: { hasVolumeControl: true },
    }),
    'digital',
  );

  // auto / dac_hardware with USB Exclusive + working Playback FU -> hardware_dac.
  for (const mode of ['auto', 'dac_hardware'] as const) {
    assert.equal(
      resolveEffectiveVolumeTarget({
        mode,
        outputMode: 'usb_exclusive',
        connectedDac: { hasVolumeControl: true },
        signalPathHasHwVol: true,
        signalPathActive: true,
      }),
      'hardware_dac',
    );
    assert.equal(
      resolveEffectiveVolumeTarget({
        mode,
        outputMode: 'auto',
        connectedDac: { hasVolumeControl: true },
      }),
      'hardware_dac',
    );

    // Runtime FU failure (signalPathHasHwVol=false while active) forces fallback to digital.
    assert.equal(
      resolveEffectiveVolumeTarget({
        mode,
        outputMode: 'usb_exclusive',
        connectedDac: { hasVolumeControl: true },
        signalPathHasHwVol: false,
        signalPathActive: true,
      }),
      'digital',
    );

    // Connected USB DAC without Playback FU (e.g. mic-only FU) -> digital.
    assert.equal(
      resolveEffectiveVolumeTarget({
        mode,
        outputMode: 'usb_exclusive',
        connectedDac: { hasVolumeControl: false },
      }),
      'digital',
    );

    // Non-USB routes (Bluetooth / speaker / Android Direct / Oboe) -> digital.
    for (const out of ['android_direct', 'oboe_aaudio', 'oboe_opensles', 'audiotrack'] as const) {
      assert.equal(
        resolveEffectiveVolumeTarget({
          mode,
          outputMode: out,
          connectedDac: { hasVolumeControl: true },
        }),
        'digital',
      );
    }
    assert.equal(
      resolveEffectiveVolumeTarget({
        mode,
        outputMode: 'auto',
        connectedDac: null,
      }),
      'digital',
    );
  }
});

test('Android volume controllers route through safe channel guards', () => {
  const usbMgr = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/UsbDacManager.kt',
  );
  assert.match(usbMgr, /onApplyInitialVolume:\s*\(initialDb:\s*Float,\s*hasVolCtrl:\s*Boolean\)\s*->\s*Unit/);
  assert.doesNotMatch(usbMgr, /NativeAudioCore\.nativeSetHardwareVolumeDb\(initialDb\)/);

  const hwCtrl = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/HardwareVolumeController.kt',
  );
  assert.match(hwCtrl, /outputModeVal != "usb_exclusive" && outputModeVal != "auto"/);
  assert.doesNotMatch(hwCtrl, /volumeStore\.saveVolume/);
  assert.doesNotMatch(hwCtrl, /NativeAudioCore\.nativeSetHardwareVolumeDb/);

  const coreMod = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophileCoreModule.kt',
  );
  assert.match(coreMod, /private fun isHardwareVolumeChannelActive\(\): Boolean/);
  assert.match(coreMod, /if \(isHardwareVolumeChannelActive\(\)\)\s*\{\s*volumeController\?\.syncCurrentDb\(clamped\)/);
  assert.match(coreMod, /if \(!isHardwareVolumeChannelActive\(\) && currentVolumeControlMode != "fixed_100"\)/);
});

test('AudiophilePlaybackService registers ACTION_AUDIO_BECOMING_NOISY safely for API 33+', () => {
  const svc = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophilePlaybackService.kt',
  );
  assert.match(svc, /AudioManager\.ACTION_AUDIO_BECOMING_NOISY/);
  assert.match(svc, /Context\.RECEIVER_NOT_EXPORTED/);
  assert.match(svc, /registerBecomingNoisyReceiver\(\)/);
  assert.match(svc, /unregisterBecomingNoisyReceiver\(\)/);
});

test('audiophile store orders attenuation before raising gain and guards fixed_100 exit', () => {
  const store = readRepoFile('src/store/audiophile.ts');
  assert.match(store, /prevMode === 'fixed_100' && mode !== 'fixed_100' && vol >= -0\.05 && prev\.safeVolumeOnNewDac/);

  // Digital branch must attenuate digital before lifting hardware to 0 dB.
  assert.match(
    store,
    /audiophileNative\?\.setDigitalVolume\(clamped\);\s*audiophileNative\?\.setHardwareVolume\(0\);/,
  );
  // Hardware branch must attenuate hardware before lifting digital to 0 dB.
  assert.match(
    store,
    /audiophileNative\?\.setHardwareVolume\(clamped\);\s*audiophileNative\?\.setDigitalVolume\(0\);/,
  );
});

test('player store routes non-USB audiophile volume and skips autoplay=false native start', () => {
  const player = readRepoFile('src/store/player.ts');
  assert.doesNotMatch(player, /else if \(audiophileActive && useAudiophile\.getState\(\)\.connectedDac\)/);
  assert.match(player, /else if \(audiophileActive\)\s*\{\s*const db =/);
  assert.match(player, /if \(!autoplay\)\s*\{\s*silenceDefaultPlayer\(\);\s*stopAudiophileNow\(\);/);
});
