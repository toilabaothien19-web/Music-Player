import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');

function readRel(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('audiophile.ts clears stale lastError and syncs runtime hardware volume failure', () => {
  const store = readRel('src/store/audiophile.ts');
  assert.match(store, /e\.isPlaying && !e\.ended && get\(\)\.lastError && !get\(\)\.diagnostics\.lastError/);
  assert.match(store, /addListener<TrackTransitionEvent>\('onTrackTransition', \(e\) => \{\s*if \(get\(\)\.lastError\) \{\s*set\(\{ lastError: '' \}\);/);
  assert.match(store, /const clearErr =\s*cur\.lastError !== '' &&/);
  assert.match(store, /const hwVolLost =\s*cur\.connectedDac\?\.hasVolumeControl === true &&/);
  assert.match(store, /connectedDac: \{ \.\.\.cur\.connectedDac, hasVolumeControl: false \}/);
});

test('SignalPathSheet distinguishes Cached (Local), Downloaded, and Local file and fixes volume/adapter labels', () => {
  const player = readRel('src/store/player.ts');
  assert.match(player, /export function localSourceKindFor\(song: Song\): 'local' \| 'download' \| 'cache' \| null/);

  const sheet = readRel('src/components/SignalPathSheet.tsx');
  assert.match(sheet, /case 'Channel downmix': return t\('Channel downmix'\);/);
  assert.match(sheet, /localKind === 'local'\s*\?\s*t\('Local file'\)/);
  assert.match(sheet, /localKind === 'download'\s*\?\s*t\('Downloaded'\)/);
  assert.match(sheet, /localKind === 'cache'\s*\?\s*t\('Cached \(Local\)'\)/);
  assert.match(sheet, /volMapMode === 'digital'/);
  assert.match(sheet, /label=\{t\('DAC hardware volume'\)\}\s*value=\{t\('Unsupported'\)\}/);
  assert.match(sheet, /isPassiveAnalogAdapter/);
  assert.match(sheet, /Passive analog adapter \(no USB DAC chip\)/);
});

test('audio-engine.tsx labels slider dynamically and usb-exclusive.tsx shows passive adapter banner', () => {
  const engine = readRel('src/app/settings/audio-engine.tsx');
  assert.match(engine, /volumeControlMode === 'digital' \|\|/);
  assert.match(engine, /\?\s*t\('Digital volume'\)\s*:\s*t\('Hardware volume'\)/);

  const usb = readRel('src/app/settings/usb-exclusive.tsx');
  assert.match(usb, /useAudioRoute/);
  assert.match(usb, /isPassiveAnalogAdapter/);
  assert.match(usb, /Passive analog adapter detected \(no USB Audio DAC chip\)/);
});

test('Kotlin bridge probes initial hardware volume before resolveInitialVolume and syncs runtime availability', () => {
  const store = readRel(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/DacVolumeStore.kt',
  );
  assert.match(store, /fun resolveInitialVolume\(vidPid: String, probedHardwareDb: Float\? = null\)/);
  assert.match(store, /probedHardwareDb\?\.coerceIn\(-127f, 0f\) \?: DEFAULT_SAFE_DB/);

  const mgr = readRel(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/UsbDacManager.kt',
  );
  assert.match(mgr, /fun setActiveHasVolumeControl\(available: Boolean\)/);
  assert.match(mgr, /initialHardwareVolumeDb/);
  const attachIdx = mgr.indexOf('nativeAttachUsbDac(');
  const resolveIdx = mgr.indexOf('volumeStore.resolveInitialVolume(vidPid, probedHwDb)');
  assert.ok(attachIdx > 0 && resolveIdx > attachIdx, 'nativeAttachUsbDac must run before resolveInitialVolume');

  const nativeCore = readRel(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/NativeAudioCore.kt',
  );
  assert.match(nativeCore, /fun onNativeHardwareVolumeAvailability\(available: Boolean\)/);

  const mod = readRel(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophileCoreModule.kt',
  );
  assert.match(mod, /NativeAudioCore\.hardwareVolumeAvailabilityListener = \{ available ->/);
  assert.match(mod, /usbManager\?\.setActiveHasVolumeControl\(available\)/);
  assert.match(mod, /NativeAudioCore\.hardwareVolumeAvailabilityListener = null/);
});
