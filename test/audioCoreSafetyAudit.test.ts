import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import {
  buildDefaultAudiophilePrefs,
  extractAudiophilePrefs,
} from '@/lib/audiophileDefaults';
import {
  createTrailingDebounce,
  dbToVolumePercent,
  isDigitalVolumeBlockingBitPerfect,
  mergeConnectedDacInfo,
  resolveConnectedDacVolumeMode,
  resolveActiveUsbVolumeMode,
  resolveEffectiveVolumeTarget,
  resolveReturnVolumeDbFromFixed100,
  shouldConfirmLoudVolume,
  shouldShowForegroundVolumeHud,
  stepVolumeDb,
  VOLUME_MUTE_DB,
  volumePercentToDb,
} from '@/lib/audiophileVolume';

const require = createRequire(import.meta.url);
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
    /if \(!isHardwareVolumeChannelActive\(\) && currentVolumeControlMode != "fixed_100"\)\s*\{\s*volumeController\?\.syncCurrentDb\(clamped\.toFloat\(\)\)\s*usbManager\?\.activeVidPid\(\)\?\.let \{ vidPid ->\s*volumeStore\?\.saveVolumeDebounced\(vidPid, clamped\.toFloat\(\)\)/,
  );
  assert.match(
    coreMod,
    /usbManager\?\.activeVidPid\(\)\?\.let \{ vidPid ->\s*store\.saveVolumeDebounced\(vidPid, clamped\.toFloat\(\)\)/,
  );
  assert.match(
    coreMod,
    /if \(volumeControlMode != "fixed_100"\)\s*\{\s*volumeController\?\.syncCurrentDb\(\s*if \(isHardwareVolumeChannelActive\(\)\) currentHardwareVolumeDb else currentDigitalVolumeDb\.toFloat\(\),/,
  );
  assert.match(coreMod, /val usbEstablished =/);
  assert.match(coreMod, /if \(!usbEstablished && usbManager\?\.activeHasVolumeControl\(\) == true\)/);
  assert.match(coreMod, /AudiophilePlaybackService\.onServiceStarted =/);
  assert.match(coreMod, /AudiophilePlaybackService\.onPlaybackPaused =/);
  assert.match(coreMod, /volumeStore\?\.flushPendingSave\(\)/);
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
  assert.match(store, /volumeTelemetryDebouncer\.schedule\(\(\) => get\(\)\.refreshTelemetry\(\)\)/);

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

test('settings screens align digitalVolBreaksBp with connected DAC and separate smoothVolumeHandoff', () => {
  for (const rel of ['src/app/settings/usb-exclusive.tsx', 'src/app/settings/audio-engine.tsx']) {
    const src = readRepoFile(rel);
    assert.match(
      src,
      /const digitalVolBreaksBp = isDigitalVolumeBlockingBitPerfect\(\{/,
      `digitalVolBreaksBp helper missing in ${rel}`,
    );
  }
  const usbScreen = readRepoFile('src/app/settings/usb-exclusive.tsx');
  assert.doesNotMatch(
    usbScreen,
    /setSafeVolumeOnNewDac\(on\);\s*setSmoothVolumeHandoff\(on\);/,
  );
  assert.match(usbScreen, /t\('Smooth volume handoff'\)/);
  assert.match(usbScreen, /onValueChange=\{setSmoothVolumeHandoff\}/);
});

test('player store routes non-USB audiophile volume and skips autoplay=false native start', () => {
  const player = readRepoFile('src/store/player.ts');
  assert.doesNotMatch(player, /else if \(audiophileActive && useAudiophile\.getState\(\)\.connectedDac\)/);
  assert.match(player, /else if \(audiophileActive\)\s*\{\s*const db =/);
  assert.match(player, /if \(!autoplay\)\s*\{\s*silenceDefaultPlayer\(\);\s*stopAudiophileNow\(\);/);
});

test('volumePercentToDb and dbToVolumePercent round-trip bijectively across 0..100', () => {
  assert.equal(volumePercentToDb(0), VOLUME_MUTE_DB);
  assert.equal(VOLUME_MUTE_DB, -96);
  assert.equal(volumePercentToDb(1), -60);
  assert.equal(volumePercentToDb(100), 0);
  assert.equal(dbToVolumePercent(-60.5), 0);
  assert.equal(dbToVolumePercent(-96), 0);
  assert.equal(dbToVolumePercent(-60), 1);
  assert.equal(dbToVolumePercent(0), 100);
  for (let pct = 0; pct <= 100; pct += 1) {
    const db = volumePercentToDb(pct);
    assert.equal(dbToVolumePercent(db), pct, `round-trip mismatch at pct=${pct}, db=${db}`);
  }
});

test('createTrailingDebounce coalesces rapid calls into one trailing invocation', async () => {
  const calls: string[] = [];
  const debouncer = createTrailingDebounce(25);
  debouncer.schedule(() => calls.push('first'));
  debouncer.schedule(() => calls.push('second'));
  debouncer.schedule(() => calls.push('final'));
  assert.deepEqual(calls, []);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(calls, ['final']);
});

test('isDigitalVolumeBlockingBitPerfect gates warnings on connected DAC and active volume path', () => {
  const dac = { vidPid: '2972:0128' };
  // No DAC connected -> never warn.
  assert.equal(
    isDigitalVolumeBlockingBitPerfect({
      bitPerfect: true,
      connectedDac: null,
      volumeControlMode: 'digital',
      hasHardwareVolume: false,
      hardwareVolumeDb: -20,
      digitalVolumeDb: -20,
      isPlaying: true,
      bitPerfectBlockers: ['Digital volume'],
    }),
    false,
  );
  // DAC connected, bitPerfect off -> false.
  assert.equal(
    isDigitalVolumeBlockingBitPerfect({
      bitPerfect: false,
      connectedDac: dac,
      volumeControlMode: 'digital',
      hasHardwareVolume: false,
      hardwareVolumeDb: -20,
      digitalVolumeDb: -20,
    }),
    false,
  );
  // DAC connected, playing, Rust reports Digital volume blocker -> true.
  assert.equal(
    isDigitalVolumeBlockingBitPerfect({
      bitPerfect: true,
      connectedDac: dac,
      volumeControlMode: 'auto',
      hasHardwareVolume: true,
      hardwareVolumeDb: 0,
      digitalVolumeDb: -12,
      isPlaying: true,
      bitPerfectBlockers: ['Digital volume'],
    }),
    true,
  );
  // DAC connected, playing, digital volume at 0 dB -> false even if hardwareVolumeDb is -20.
  assert.equal(
    isDigitalVolumeBlockingBitPerfect({
      bitPerfect: true,
      connectedDac: dac,
      volumeControlMode: 'digital',
      hasHardwareVolume: false,
      hardwareVolumeDb: -20,
      digitalVolumeDb: 0,
      isPlaying: true,
    }),
    false,
  );
  // DAC connected, idle in digital mode at -20 dB -> true.
  assert.equal(
    isDigitalVolumeBlockingBitPerfect({
      bitPerfect: true,
      connectedDac: dac,
      volumeControlMode: 'digital',
      hasHardwareVolume: false,
      hardwareVolumeDb: -20,
      isPlaying: false,
    }),
    true,
  );
  // DAC connected, fixed_100 -> false.
  assert.equal(
    isDigitalVolumeBlockingBitPerfect({
      bitPerfect: true,
      connectedDac: dac,
      volumeControlMode: 'fixed_100',
      hasHardwareVolume: true,
      hardwareVolumeDb: -20,
      isPlaying: false,
    }),
    false,
  );
});

test('Samsung One UI volume bar anti-spam guards and Rust rate-limiter/test-tone contracts', () => {
  const hwCtrl = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/HardwareVolumeController.kt',
  );
  assert.match(hwCtrl, /if \(isPlaying == playing && !immediate\) return/);
  assert.match(hwCtrl, /private enum class AttachedTarget \{ NONE, SERVICE, FALLBACK \}/);
  assert.match(hwCtrl, /fun onServiceStarted\(\)/);
  assert.match(hwCtrl, /TRACK_TRANSITION_GRACE_MS = 500L/);
  assert.match(hwCtrl, /const val MUTE_DB = -96\.0f/);
  assert.match(hwCtrl, /if \(currentVolume != targetPct\)/);
  assert.doesNotMatch(hwCtrl, /existing\.currentVolume\s*=/);

  const svc = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophilePlaybackService.kt',
  );
  assert.match(svc, /private var appliedVolumeProvider: VolumeProviderCompat\? = null/);
  assert.match(svc, /private var isRemotePlayback: Boolean = false/);
  assert.match(svc, /POSITION_DRIFT_RESYNC_MS = 2500L/);
  assert.match(svc, /notifyServiceStarted\(\)/);
  const pauseNotifies = svc.match(/notifyPlaybackPaused\(\)/g) ?? [];
  assert.ok(pauseNotifies.length >= 3, `expected >= 3 notifyPlaybackPaused calls, got ${pauseNotifies.length}`);

  const storeKt = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/DacVolumeStore.kt',
  );
  assert.match(storeKt, /fun saveVolumeDebounced\(/);
  assert.match(storeKt, /fun flushPendingSave\(\)/);
  assert.match(storeKt, /SAVE_DEBOUNCE_MS = 280L/);

  const engineRs = readRepoFile('modules/audiophile-core/rust/audio-core/src/engine.rs');
  assert.match(engineRs, /struct HardwareVolumeRateLimiter/);
  assert.match(engineRs, /const HW_VOL_MIN_INTERVAL: Duration = Duration::from_millis\(28\)/);
  assert.match(engineRs, /crate::jni_bridge::emit_playback_state\(true, 0, 0, false, 0\)/);
});

test('withAudiophileCore patches MainActivity dispatchKeyEvent cleanly after withoutFontWeightAdjustment and is idempotent', () => {
  const plugin = require('../plugins/withAudiophileCore.js') as {
    applyMainActivityVolumeKeyOverride: (source: string) => string;
  };
  const patchedByFontPlugin = `package com.resonus.app

import android.content.Context
import android.content.res.Configuration
import android.os.Build
import com.facebook.react.ReactActivity

class MainActivity : ReactActivity() {
  override fun attachBaseContext(newBase: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
      super.attachBaseContext(newBase)
      return
    }
    val config = Configuration(newBase.resources.configuration)
    config.fontWeightAdjustment = 0
    super.attachBaseContext(newBase.createConfigurationContext(config))
  }
}
`;

  const once = plugin.applyMainActivityVolumeKeyOverride(patchedByFontPlugin);
  assert.match(once, /import android\.view\.KeyEvent/);
  assert.match(once, /import expo\.modules\.audiophilecore\.HardwareVolumeController/);
  assert.match(once, /override fun dispatchKeyEvent\(event: KeyEvent\): Boolean/);
  assert.match(once, /HardwareVolumeController\.handleForegroundKeyEvent\(event\)/);
  assert.match(once, /override fun attachBaseContext\(newBase: Context\)/);

  const twice = plugin.applyMainActivityVolumeKeyOverride(once);
  assert.equal(twice, once);
  assert.equal((twice.match(/import android\.view\.KeyEvent/g) ?? []).length, 1);
  assert.equal(
    (twice.match(/override fun dispatchKeyEvent/g) ?? []).length,
    1,
  );
});

test('shouldShowForegroundVolumeHud and shouldConfirmLoudVolume cover edge cases', () => {
  assert.equal(shouldShowForegroundVolumeHud('foreground_key'), true);
  assert.equal(shouldShowForegroundVolumeHud('remote_provider'), false);
  assert.equal(shouldShowForegroundVolumeHud('readback'), false);
  assert.equal(shouldShowForegroundVolumeHud(undefined), false);

  // Upward crossing triggers confirmation at each preset threshold.
  for (const thresholdPct of [60, 70, 80, 90] as const) {
    const belowDb = volumePercentToDb(thresholdPct - 5);
    const aboveDb = volumePercentToDb(thresholdPct + 5);
    const exactDb = volumePercentToDb(thresholdPct);
    assert.equal(
      shouldConfirmLoudVolume({
        enabled: true,
        thresholdPct,
        currentDb: belowDb,
        nextDb: aboveDb,
        fixedVolume: false,
      }),
      true,
      `expected confirm when crossing above ${thresholdPct}%`,
    );
    // Landing exactly on the threshold does not trigger (strictly above).
    assert.equal(
      shouldConfirmLoudVolume({
        enabled: true,
        thresholdPct,
        currentDb: belowDb,
        nextDb: exactDb,
        fixedVolume: false,
      }),
      false,
    );
    // Already above threshold -> do not re-prompt.
    assert.equal(
      shouldConfirmLoudVolume({
        enabled: true,
        thresholdPct,
        currentDb: aboveDb,
        nextDb: volumePercentToDb(Math.min(100, thresholdPct + 8)),
        fixedVolume: false,
      }),
      false,
    );
    // Downward drag -> never prompt.
    assert.equal(
      shouldConfirmLoudVolume({
        enabled: true,
        thresholdPct,
        currentDb: aboveDb,
        nextDb: belowDb,
        fixedVolume: false,
      }),
      false,
    );
    // Disabled or fixed_100 -> never prompt.
    assert.equal(
      shouldConfirmLoudVolume({
        enabled: false,
        thresholdPct,
        currentDb: belowDb,
        nextDb: aboveDb,
        fixedVolume: false,
      }),
      false,
    );
    assert.equal(
      shouldConfirmLoudVolume({
        enabled: true,
        thresholdPct,
        currentDb: belowDb,
        nextDb: aboveDb,
        fixedVolume: true,
      }),
      false,
    );
  }
});

test('audiophileDefaults enables Confirm loud volume at 80% by default and preserves it in extractAudiophilePrefs', () => {
  const defaults = buildDefaultAudiophilePrefs();
  assert.equal(defaults.confirmLoudVolume, true);
  assert.equal(defaults.loudVolumeThresholdPct, 80);

  const extracted = extractAudiophilePrefs({
    ...defaults,
    confirmLoudVolume: false,
    loudVolumeThresholdPct: 70,
  });
  assert.equal(extracted.confirmLoudVolume, false);
  assert.equal(extracted.loudVolumeThresholdPct, 70);
});

test('PR 3 native, HUD, 6-stage SignalPathSheet, player pill, and usb-exclusive contracts hold', () => {
  const hwCtrl = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/HardwareVolumeController.kt',
  );
  assert.match(hwCtrl, /fun handleForegroundKeyEvent\(event: KeyEvent\): Boolean/);
  assert.match(hwCtrl, /FOREGROUND_REPEAT_MIN_MS = 70L/);
  assert.match(hwCtrl, /KeyEvent\.ACTION_DOWN ->/);
  assert.match(hwCtrl, /downConsumedKeyCode/);
  assert.match(hwCtrl, /KeyEvent\.ACTION_UP ->/);
  assert.match(hwCtrl, /VOLUME_CONTROL_ABSOLUTE,\s*100,/);

  const coreMod = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophileCoreModule.kt',
  );
  assert.match(coreMod, /volumeExecutor/);
  assert.match(coreMod, /volumeEpoch/);
  assert.match(coreMod, /NativeAudioCore\.hardwareVolumeReadbackListener =/);
  assert.match(coreMod, /if \(!audioFocusDucked\) \{/);
  assert.match(coreMod, /volumeExecutor\.shutdownNow\(\)/);

  const keepAlive = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/OneUiKeepAliveManager.kt',
  );
  assert.match(keepAlive, /USAGE_MEDIA/);

  const hud = readRepoFile('src/components/UsbVolumeHud.tsx');
  assert.match(hud, /const HUD_AUTO_HIDE_MS = 1900;/);
  assert.match(hud, /inModal/);
  assert.match(hud, /signalSheetVisibleCount/);
  assert.match(hud, /export function LoudVolumeConfirmDialog\(\)/);

  const sheet = readRepoFile('src/components/SignalPathSheet.tsx');
  assert.match(sheet, /overSheet=\{\(\) => <UsbVolumeHud inModal \/>\}/);
  assert.match(sheet, /setSignalSheetMounted\(true\)/);
  assert.match(sheet, /title=\{t\('Source'\)\}/);
  assert.match(sheet, /title="Resonus Core"/);
  assert.match(sheet, /title=\{t\('Playback stream'\)\}/);
  assert.match(sheet, /title=\{t\('Sample rate conversion'\)\}/);
  assert.match(sheet, /title="DSP"/);
  assert.match(sheet, /title=\{t\('Output'\)\}/);
  assert.match(sheet, /t\('Readback'\)/);

  const bar = readRepoFile('src/components/AudioSignalBar.tsx');
  assert.match(bar, /export function PlayerDacStatusPill\(/);
  const player = readRepoFile('src/app/player.tsx');
  assert.match(player, /<PlayerDacStatusPill onPress=\{\(\) => pushOnce\('\/settings\/usb-exclusive'\)\} \/>/);

  const usbScreen = readRepoFile('src/app/settings/usb-exclusive.tsx');
  assert.match(usbScreen, /t\('Confirm loud volume'\)/);
  assert.match(usbScreen, /const LOUD_VOLUME_THRESHOLDS: LoudVolumeThresholdPct\[\] = \[60, 70, 80, 90\];/);
  assert.match(usbScreen, /t\('Readback'\)/);
});

test('PR A Android Kotlin audio core safety contracts hold', () => {
  const usbMgr = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/UsbDacManager.kt',
  );
  assert.match(usbMgr, /"attached_secondary"/);
  assert.match(usbMgr, /"detached_secondary"/);
  assert.match(usbMgr, /private val usbExecutor = Executors\.newSingleThreadExecutor/);
  assert.match(usbMgr, /private val connectionLock = Any\(\)/);
  assert.match(usbMgr, /private val permissionLock = Any\(\)/);
  assert.match(usbMgr, /fun disconnect\(expectHalRebind: Boolean = false, skipServiceStop: Boolean = false\)/);

  const dacStore = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/DacVolumeStore.kt',
  );
  assert.match(
    dacStore,
    /fun saveVolume\(vidPid: String, db: Float\)\s*\{\s*synchronized\(pendingLock\)\s*\{\s*if \(pendingVidPid\?\.equals\(vidPid, ignoreCase = true\) == true\)\s*\{\s*pendingVidPid = null\s*saveHandler\.removeCallbacks\(flushRunnable\)/,
  );

  const coreMod = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophileCoreModule.kt',
  );
  assert.match(coreMod, /private val volumeDispatchLock = Any\(\)/);
  assert.match(coreMod, /NativeAudioCore\.nativeSetDuckGainDb\(/);
  assert.match(
    coreMod,
    /if \(!audioFocusDucked\) \{\s*if \(isHardwareVolumeChannelActive\(\) && currentVolumeControlMode != "fixed_100"\)/,
  );
  assert.match(
    coreMod,
    /currentVolumeControlMode = normalizedMode\s*if \(normalizedMode == "fixed_100"\)\s*\{\s*clearAudioFocusDucking\(\)/,
  );
  assert.match(coreMod, /val nextSeq = latestPlaySeq\.incrementAndGet\(\)/);
  assert.match(coreMod, /usbManager\?\.disconnect\(skipServiceStop = true\)/);
  assert.match(coreMod, /volumeController\?\.onPlaybackChanged\(false, immediate = true\)/);

  const svc = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophilePlaybackService.kt',
  );
  const onDestroyIdx = svc.indexOf('override fun onDestroy()');
  const stoppedIdx = svc.indexOf('isServiceRunning = false', onDestroyIdx);
  const removeCallbacksIdx = svc.indexOf('mainHandler.removeCallbacksAndMessages(null)', onDestroyIdx);
  assert.ok(
    onDestroyIdx > 0 && stoppedIdx > onDestroyIdx && removeCallbacksIdx > stoppedIdx,
    'onDestroy must clear isServiceRunning before removing handler callbacks',
  );
  assert.match(svc, /fun noteProgress\([\s\S]*?if \(!isServiceRunning \|\| instance !== this\) return/);
  assert.match(svc, /private fun handleAudioFocusChange\([\s\S]*?if \(!isServiceRunning \|\| instance !== this\) return/);
  assert.match(svc, /override fun onPause\(\)[\s\S]*?NativeAudioCore\.nativePause\(\)/);
  assert.match(svc, /override fun onStop\(\)[\s\S]*?NativeAudioCore\.nativeStop\(\)/);
  assert.match(svc, /fun clearDuckFlag\(\)/);

  const keepAlive = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/OneUiKeepAliveManager.kt',
  );
  assert.match(keepAlive, /val wantAdpf =\s*keepAliveEnabledFlag &&/);
  assert.match(keepAlive, /catch \(_: Throwable\) \{\s*try \{\s*track\?\.release\(\)/);
});

test('stepVolumeDb transitions cleanly across the mute (-96 dB) <-> -60 dB boundary', () => {
  // Stepping up from mute lands cleanly at -60 dB (1%).
  assert.equal(stepVolumeDb(-96, 1, 2), -60);
  assert.equal(stepVolumeDb(-60.5, 1, 2), -60);
  // Stepping down from -60 dB (or anything <= -60 dB) snaps straight to mute (-96 dB).
  assert.equal(stepVolumeDb(-60, -1, 2), VOLUME_MUTE_DB);
  assert.equal(stepVolumeDb(-59, -1, 2), -60);
  assert.equal(stepVolumeDb(-96, -1, 2), VOLUME_MUTE_DB);
  // Normal steps inside (-60, 0].
  assert.equal(stepVolumeDb(-20, 1, 2), -18);
  assert.equal(stepVolumeDb(-20, -1, 2), -22);
  // Upper clamp at 0 dB.
  assert.equal(stepVolumeDb(-1, 1, 2), 0);
  assert.equal(stepVolumeDb(0, 1, 2), 0);
});

test('PR B UI polish, store sync, telemetry, and i18n contracts hold', () => {
  const signalBar = readRepoFile('src/components/AudioSignalBar.tsx');
  assert.match(signalBar, /useIsFocused\(\)/);
  assert.match(signalBar, /AppState\.addEventListener\('change'/);
  assert.doesNotMatch(signalBar, /chevron-forward/);
  // PlayerDacStatusPill hides completely when no USB DAC is connected.
  assert.match(signalBar, /if \(connectedDac == null\) return null;/);
  // Status dot supports green, amber, and red (#EF4444).
  assert.match(signalBar, /#EF4444/);
  // Pure text spaced with 3 spaces, no middot separator in AudioSignalBar/PlayerDacStatusPill.
  assert.doesNotMatch(signalBar, /' · '/);

  const player = readRepoFile('src/app/player.tsx');
  assert.doesNotMatch(player, /AudioQualityBadge/);
  assert.match(player, /<AudioSignalBar song=\{song\} onPress=\{\(\) => setSignalPathOpen\(true\)\} \/>/);
  assert.match(player, /<PlayerDacStatusPill onPress=\{\(\) => pushOnce\('\/settings\/usb-exclusive'\)\} \/>/);

  const store = readRepoFile('src/store/audiophile.ts');
  assert.match(
    store,
    /if \(e\.reason === 'attached_secondary' \|\| e\.reason === 'detached_secondary'\)/,
  );
  assert.match(store, /sliderResetSeq:\s*s\.sliderResetSeq \+ 1/);
  assert.match(
    store,
    /cancelPendingLoudVolume:\s*\(\) => \{\s*set\(\(s\) => \(\{ pendingLoudVolumeDb: null, sliderResetSeq: s\.sliderResetSeq \+ 1 \}\)\);/,
  );
  assert.doesNotMatch(
    store,
    /else \{\s*get\(\)\.setVolumeButtonControl\(false\);\s*get\(\)\.setVolumeControlMode\('fixed_100'\);/,
  );
  assert.match(store, /isSignalPathEqual\(cur\.signalPath, signalPath\)/);
  assert.match(store, /isDiagnosticsEqual\(cur\.diagnostics, diagnostics\)/);

  const hud = readRepoFile('src/components/UsbVolumeHud.tsx');
  assert.match(hud, /useRef\(triggerId\)/);
  assert.match(hud, /onTouchCancel=/);
  assert.match(hud, /pendingLoudVolumeDb !== null/);
  assert.match(hud, /key=\{sliderResetSeq\}/);
  assert.match(hud, /position:\s*'absolute'/);

  const sheet = readRepoFile('src/components/SignalPathSheet.tsx');
  assert.match(sheet, /useThemeMode\(\)/);
  assert.match(sheet, /const playerIsPlaying = usePlayerStore\(\(s\) => s\.isPlaying\);/);
  assert.match(sheet, /const effectivePlaying = isAudiophile \? signalPath\.isPlaying : playerIsPlaying;/);
  assert.match(sheet, /case 'DSD to PCM': return t\('DSD to PCM'\);/);
  assert.match(sheet, /AppState\.addEventListener\('change'/);

  const usbScreen = readRepoFile('src/app/settings/usb-exclusive.tsx');
  assert.match(usbScreen, /useIsFocused\(\)/);
  assert.match(usbScreen, /AppState\.addEventListener\('change'/);
  assert.match(usbScreen, /key=\{sliderResetSeq\}/);
  assert.match(usbScreen, /stepVolumeDb\(hardwareVolumeDb, -1, 2\)/);
  assert.match(usbScreen, /stepVolumeDb\(hardwareVolumeDb, 1, 2\)/);
  assert.match(usbScreen, /t\('Waiting for connection::usb'\)/);
  assert.match(usbScreen, /position:\s*'absolute'/);

  const audioEngine = readRepoFile('src/app/settings/audio-engine.tsx');
  assert.match(audioEngine, /useIsFocused\(\)/);
  assert.match(audioEngine, /AppState\.addEventListener\('change'/);
  assert.match(audioEngine, /sliderKey=\{sliderResetSeq\}/);

  const vi = JSON.parse(readRepoFile('src/i18n/locales/vi.json')) as Record<string, string>;
  assert.equal(vi['Inactive'], 'Không hoạt động');
  assert.equal(vi['Waiting for connection'], 'Đang chờ kết nối mạng');
  assert.equal(vi['Waiting for connection::usb'], 'Đang chờ kết nối USB');
  assert.equal(vi['DSD to PCM'], 'DSD sang PCM');
});

test('resolveActiveUsbVolumeMode unifies USB volume mode across stale digital signalPath defaults', () => {
  // Stale default signalPath.volumeMappingMode === 'digital' & digitalVolumeDb === 0 must not hide HW VOL.
  const staleDigitalPath = { hasHardwareVolume: true, volumeMappingMode: 'digital' };
  const hwDac = { hasVolumeControl: true };
  assert.equal(resolveActiveUsbVolumeMode('auto', staleDigitalPath, hwDac), 'hardware_dac');
  assert.equal(
    resolveActiveUsbVolumeMode('auto', { hasHardwareVolume: false, volumeMappingMode: 'digital' }, hwDac),
    'hardware_dac',
  );
  assert.equal(
    resolveActiveUsbVolumeMode('auto', { hasHardwareVolume: true, volumeMappingMode: 'digital' }, { hasVolumeControl: false }),
    'hardware_dac',
  );
  assert.equal(
    resolveActiveUsbVolumeMode('auto', { hasHardwareVolume: false, volumeMappingMode: 'digital' }, { hasVolumeControl: false }),
    'digital',
  );
  assert.equal(resolveActiveUsbVolumeMode('dac_hardware', staleDigitalPath, hwDac), 'hardware_dac');
  assert.equal(resolveActiveUsbVolumeMode('digital', staleDigitalPath, hwDac), 'digital');
  assert.equal(resolveActiveUsbVolumeMode('fixed_100', staleDigitalPath, hwDac), 'fixed_100');
});

test('PR C unifies volume mode/dB across HUD, pill, SignalPathSheet, and usb-exclusive plus URB err & Zero-pad labels', () => {
  const signalBar = readRepoFile('src/components/AudioSignalBar.tsx');
  assert.match(signalBar, /resolveActiveUsbVolumeMode\(volumeControlMode, signalPath, connectedDac\)/);
  assert.match(signalBar, /const dbVal = resolvedMode === 'fixed_100' \? 0 : hardwareVolumeDb;/);
  assert.doesNotMatch(signalBar, /signalPath\.digitalVolumeDb \?\? hardwareVolumeDb/);

  const hud = readRepoFile('src/components/UsbVolumeHud.tsx');
  assert.match(hud, /resolveActiveUsbVolumeMode\(volumeControlMode, signalPath, connectedDac\)/);

  const sheet = readRepoFile('src/components/SignalPathSheet.tsx');
  assert.match(sheet, /resolveActiveUsbVolumeMode\(volumeControlMode, signalPath, connectedDac\)/);
  assert.match(sheet, /isUsbExclusiveActive\s*\?\s*hardwareVolumeDb\s*:\s*\(signalPath\.digitalVolumeDb \?\? 0\)/);
  assert.match(sheet, /\$\{urbErrors\} \$\{t\('URB err'\)\} \/ \$\{underruns\} underrun/);
  assert.match(sheet, /\$\{srcBits\}-bit → \$\{outBits\}-bit \(Zero-pad\)/);

  const usbScreen = readRepoFile('src/app/settings/usb-exclusive.tsx');
  assert.match(usbScreen, /resolveActiveUsbVolumeMode\(\s*volumeControlMode,\s*signalPath,\s*connectedDac,\s*\)/);
  assert.match(usbScreen, /const effectiveVolDb = fixedVolume \? 0 : hardwareVolumeDb;/);

  const en = JSON.parse(readRepoFile('src/i18n/locales/en.json')) as Record<string, string>;
  const vi = JSON.parse(readRepoFile('src/i18n/locales/vi.json')) as Record<string, string>;
  assert.equal(en['URB err'], 'URB err');
  assert.equal(vi['URB err'], 'lỗi URB');
});

test('PR #34-36 audit preserves all 4 mandatory safety invariants', () => {
  // 1. OneUiKeepAliveManager keeps USAGE_MEDIA
  const keepAlive = readRepoFile(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/OneUiKeepAliveManager.kt',
  );
  assert.match(keepAlive, /AudioAttributes\.USAGE_MEDIA/);

  // 2. fixed_100 never sends SET_CUR(VOLUME) = 0.0 dB
  const usbRs = readRepoFile('modules/audiophile-core/rust/audio-core/src/sink/usb_exclusive.rs');
  assert.match(
    usbRs,
    /fn set_hardware_volume_db\(&mut self, db: f32\) -> Result<\(\), String> \{\s*if self\.config\.volume_control_mode == "fixed_100" \{\s*return Ok\(\(\)\);\s*\}/,
  );
  const engineRs = readRepoFile('modules/audiophile-core/rust/audio-core/src/engine.rs');
  assert.match(engineRs, /should_reapply_hw_vol_after_reopen\(is_usb_exclusive, resolved_vol_mode\)/);

  // 3. Confirm loud volume never blocks volume-down or fixed/hardware keys
  assert.equal(
    shouldConfirmLoudVolume({
      enabled: true,
      thresholdPct: 80,
      currentDb: -5,
      nextDb: -15,
      fixedVolume: false,
    }),
    false,
  );
  assert.equal(
    shouldConfirmLoudVolume({
      enabled: true,
      thresholdPct: 80,
      currentDb: -20,
      nextDb: -2,
      fixedVolume: true,
    }),
    false,
  );
  const audiophileStore = readRepoFile('src/store/audiophile.ts');
  const sliderReq = audiophileStore.slice(
    audiophileStore.indexOf('requestSliderVolumeDb: (db) => {'),
    audiophileStore.indexOf('confirmPendingLoudVolume: () => {'),
  );
  assert.match(sliderReq, /shouldConfirmLoudVolume\(/);
  assert.equal(
    audiophileStore.match(/shouldConfirmLoudVolume\(/g)?.length ?? 0,
    1,
    'shouldConfirmLoudVolume must only gate slider drags, never hardware keys',
  );

  // 4. Bit-Perfect / Raw DSD bypass SafeHeadroom and DSP completely
  const dspRs = readRepoFile('modules/audiophile-core/rust/audio-core/src/dsp.rs');
  assert.match(dspRs, /!bit_perfect && !raw_dsd && \(peq_on \|\| replay_gain_active \|\| other_dsp\)/);
  assert.match(
    dspRs,
    /if self\.config\.bit_perfect \{\s*if self\.relay\.active\(\)/,
  );
});


