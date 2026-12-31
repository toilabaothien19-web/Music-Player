import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  mergeConnectedDacInfo,
  resolveConnectedDacVolumeMode,
  resolveEffectiveVolumeTarget,
  resolveReturnVolumeDbFromFixed100,
} from '@/lib/audiophileVolume';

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
    for (const out of ['android_direct', 'aaudio', 'opensl_es', 'audio_track'] as const) {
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

test('mergeConnectedDacInfo preserves DAC capabilities across detectDacs() polling', () => {
  const prev = {
    vidPid: '2972:0128',
    productName: 'FIIO QX13',
    hasVolumeControl: true,
    uacVersion: 'UAC2 (2.0)',
    initialVolumeDb: -20,
    isFirstConnection: false,
    effectiveVolumeControlMode: 'dac_hardware' as const,
    hasSavedVolumeMode: true,
  };
  const strippedPoll = {
    vidPid: '2972:0128',
    productName: 'FIIO QX13',
  };
  const merged = mergeConnectedDacInfo(strippedPoll, prev);
  assert.ok(merged);
  assert.equal(merged.hasVolumeControl, true);
  assert.equal(merged.uacVersion, 'UAC2 (2.0)');
  assert.equal(merged.initialVolumeDb, -20);
  assert.equal(merged.isFirstConnection, false);
  assert.equal(merged.effectiveVolumeControlMode, 'dac_hardware');
  assert.equal(merged.hasSavedVolumeMode, true);

  // Switching to a different VID:PID must NOT inherit previous DAC metadata.
  const otherDac = { vidPid: '05AC:110A', productName: 'USB-C Dongle' };
  const mergedOther = mergeConnectedDacInfo(otherDac, prev);
  assert.ok(mergedOther);
  assert.equal(mergedOther.hasVolumeControl, undefined);
  assert.equal(mergedOther.effectiveVolumeControlMode, undefined);

  assert.equal(mergeConnectedDacInfo(null, prev), null);
});

test('per-DAC volume mode resolution never leaks fixed_100 onto unseen DACs', () => {
  // Unseen dongle after QX13 in fixed_100 -> must start in auto.
  assert.equal(
    resolveConnectedDacVolumeMode({
      hasSavedVolumeMode: false,
      currentGlobalMode: 'fixed_100',
    }),
    'auto',
  );
  // Explicit native effectiveVolumeControlMode always wins.
  assert.equal(
    resolveConnectedDacVolumeMode({
      effectiveVolumeControlMode: 'auto',
      hasSavedVolumeMode: false,
      currentGlobalMode: 'fixed_100',
    }),
    'auto',
  );
  assert.equal(
    resolveConnectedDacVolumeMode({
      effectiveVolumeControlMode: 'fixed_100',
      hasSavedVolumeMode: true,
      currentGlobalMode: 'auto',
    }),
    'fixed_100',
  );
  // Restoring a known DAC with saved mode honors current mode.
  assert.equal(
    resolveConnectedDacVolumeMode({
      hasSavedVolumeMode: true,
      currentGlobalMode: 'fixed_100',
    }),
    'fixed_100',
  );
});

test('resolveReturnVolumeDbFromFixed100 always returns safe attenuation below 0 dB', () => {
  assert.equal(
    resolveReturnVolumeDbFromFixed100({ savedDacDb: -35, safeVolumeDb: -20 }),
    -35,
  );
  assert.equal(
    resolveReturnVolumeDbFromFixed100({ savedDacDb: null, safeVolumeDb: -24 }),
    -24,
  );
  assert.equal(
    resolveReturnVolumeDbFromFixed100({ savedDacDb: 0, safeVolumeDb: -20 }),
    -20,
  );
  assert.equal(
    resolveReturnVolumeDbFromFixed100({ savedDacDb: null, safeVolumeDb: 0 }),
    -20,
  );
});

test('Android volume controllers route through safe channel guards and per-DAC persistence', () => {
  const dacStore = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/DacVolumeStore.kt',
  );
  assert.match(dacStore, /private fun modeKey\(vidPid: String\): String = "dac_mode_\$\{vidPid\.uppercase\(\)\}"/);
  assert.match(dacStore, /fun resolveVolumeControlMode\(vidPid: String\): Pair<String, Boolean>/);
  assert.match(dacStore, /"auto" to false/);
  assert.match(dacStore, /fun resolveReturnVolumeFromFixed100\(vidPid: String\?\): Float/);

  const usbMgr = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/UsbDacManager.kt',
  );
  assert.match(
    usbMgr,
    /onApplyInitialVolume:\s*\(initialDb:\s*Float,\s*hasVolCtrl:\s*Boolean,\s*effectiveMode:\s*String,\s*hasSavedMode:\s*Boolean\)\s*->\s*Unit/,
  );
  assert.match(usbMgr, /volumeStore\.resolveVolumeControlMode\(vidPid\)/);
  assert.match(usbMgr, /map\["hasVolumeControl"\] = activeHasVolCtrl/);
  assert.match(usbMgr, /map\["uacVersion"\] = activeUacVersion \?: "UAC"/);
  assert.doesNotMatch(usbMgr, /NativeAudioCore\.nativeSetHardwareVolumeDb\(initialDb\)/);

  const hwCtrl = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/HardwareVolumeController.kt',
  );
  assert.match(hwCtrl, /outputModeVal != "usb_exclusive" && outputModeVal != "auto"/);
  assert.match(hwCtrl, /"dac_hardware", "auto" -> hasDac && hasHw/);
  assert.match(hwCtrl, /private fun updateProviderVolume\(pct: Int\)/);
  assert.match(hwCtrl, /Looper\.myLooper\(\) == Looper\.getMainLooper\(\)/);
  assert.doesNotMatch(hwCtrl, /volumeStore\.saveVolume/);
  assert.doesNotMatch(hwCtrl, /NativeAudioCore\.nativeSetHardwareVolumeDb/);

  const coreMod = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophileCoreModule.kt',
  );
  assert.match(
    coreMod,
    /private fun isHardwareVolumeChannelActive\(\): Boolean =\s*\(currentVolumeControlMode == "dac_hardware" \|\| currentVolumeControlMode == "auto"\) &&\s*usbManager\?\.activeHasVolumeControl\(\) == true/,
  );
  assert.match(
    coreMod,
    /\(\(effectiveMode == "auto" \|\| effectiveMode == "dac_hardware"\) && !hasVolCtrl\)/,
  );
  assert.match(coreMod, /private fun shouldDuckViaDigital\(\): Boolean =/);
  assert.match(coreMod, /private fun resetDigitalVolumeForNonUsbRoute\(\)/);
  assert.match(coreMod, /NativeAudioCore\.nativeSwitchVolumeControlMode\("fixed_100", 0\.0\)/);
  assert.match(coreMod, /Function\("switchVolumeControlMode"\)/);
  assert.match(coreMod, /Function\("getSavedDacVolume"\)/);
  assert.match(coreMod, /NativeAudioCore\.nativeSetDigitalVolumeDb\(appliedDig\)/);
  assert.match(coreMod, /if \(currentVolumeControlMode == "fixed_100"\)\s*\{\s*\/\/[^\n]*\s*return@Function/);
  assert.match(coreMod, /if \(isHardwareVolumeChannelActive\(\)\)\s*\{\s*volumeController\?\.syncCurrentDb\(clamped\)/);
  assert.match(
    coreMod,
    /if \(!isHardwareVolumeChannelActive\(\) && currentVolumeControlMode != "fixed_100"\)\s*\{\s*volumeController\?\.syncCurrentDb\(clamped\.toFloat\(\)\)\s*usbManager\?\.activeVidPid\(\)\?\.let \{ vidPid ->\s*volumeStore\?\.saveVolume\(vidPid, clamped\.toFloat\(\)\)/,
  );
  assert.match(
    coreMod,
    /usbManager\?\.activeVidPid\(\)\?\.let \{ vidPid ->\s*store\.saveVolume\(vidPid, clamped\.toFloat\(\)\)/,
  );
  assert.match(
    coreMod,
    /if \(volumeControlMode != "fixed_100"\)\s*\{\s*volumeController\?\.syncCurrentDb\(\s*if \(isHardwareVolumeChannelActive\(\)\) currentHardwareVolumeDb else currentDigitalVolumeDb\.toFloat\(\),/,
  );
  assert.match(coreMod, /val usbEstablished =/);
  assert.match(coreMod, /if \(!usbEstablished && usbManager\?\.activeHasVolumeControl\(\) == true\)/);
});

test('AudiophilePlaybackService registers ACTION_AUDIO_BECOMING_NOISY safely for API 33+', () => {
  const svc = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophilePlaybackService.kt',
  );
  assert.match(svc, /AudioManager\.ACTION_AUDIO_BECOMING_NOISY/);
  assert.match(svc, /Context\.RECEIVER_NOT_EXPORTED/);
  assert.match(svc, /activeVolumeProvider = null\s*updateVolumeProvider\(null\)\s*if \(NativeAudioCore\.isLoaded\)/);
  assert.match(svc, /registerBecomingNoisyReceiver\(\)/);
  assert.match(svc, /unregisterBecomingNoisyReceiver\(\)/);
});

test('audiophile store orders attenuation before raising gain, preserves fixed_100 hardware level, and guards unseen DACs', () => {
  const store = readRepoFile('src/store/audiophile.ts');
  assert.match(store, /hardwareVolumeDb: next\.volumeControlMode === 'fixed_100' \? 0 : -20/);
  assert.match(store, /resolveConnectedDacVolumeMode\(/);
  assert.match(store, /mergeConnectedDacInfo\(/);
  assert.match(store, /resolveReturnVolumeDbFromFixed100\(/);
  assert.match(store, /audiophileNative\?\.switchVolumeControlMode/);
  assert.match(store, /effectiveMode === 'fixed_100'\s*\?\s*0/);
  assert.match(store, /!usbVolumePromptDac\.hasSavedVolumeMode/);

  // onHardwareVolumeChange zeroes the inactive volume field.
  assert.match(
    store,
    /e\.isHardware\s*\?\s*\{\s*hardwareVolumeDb: snapped,\s*digitalVolumeDb: 0\s*\}\s*:\s*\{\s*digitalVolumeDb: snapped,\s*hardwareVolumeDb: 0\s*\}/,
  );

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

test('UsbVolumePromptModal warns in red on fixed_100 and SignalPathSheet shows System volume on non-USB routes', () => {
  const modal = readRepoFile('src/components/UsbVolumePromptModal.tsx');
  assert.match(modal, /Warning: Outputs 100% \(0 dB\)/);
  assert.match(modal, /color="#EF4444"/);
  assert.match(modal, /styles\.warningBox/);

  const sheet = readRepoFile('src/components/SignalPathSheet.tsx');
  assert.match(sheet, /!isUsbExclusiveActive/);
  assert.match(sheet, /t\('System volume'\)/);
});

test('settings screens align digitalVolBreaksBp with Rust Bit-Perfect blockers', () => {
  for (const rel of ['src/app/settings/usb-exclusive.tsx', 'src/app/settings/audio-engine.tsx']) {
    const src = readRepoFile(rel);
    assert.match(
      src,
      /const digitalVolBreaksBp =\s*bitPerfect &&\s*hardwareVolumeDb < -0\.05 &&\s*\(volumeControlMode === 'digital' \|\|\s*\(!signalPath\.hasHardwareVolume &&\s*\(volumeControlMode === 'auto' \|\| volumeControlMode === 'dac_hardware'\)\)\);/,
      `digitalVolBreaksBp mismatch in ${rel}`,
    );
  }
});

test('player store routes non-USB audiophile volume and skips autoplay=false native start', () => {
  const player = readRepoFile('src/store/player.ts');
  assert.doesNotMatch(player, /else if \(audiophileActive && useAudiophile\.getState\(\)\.connectedDac\)/);
  assert.match(player, /else if \(audiophileActive\)\s*\{\s*const db =/);
  assert.match(player, /if \(!autoplay\)\s*\{\s*silenceDefaultPlayer\(\);\s*stopAudiophileNow\(\);/);
});
