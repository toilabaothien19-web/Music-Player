import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');

function readRel(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('AudiophilePlaybackService guards artwork with hasExtra and scales local/remote bitmaps to <= 512px', () => {
  const kt = readRel(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophilePlaybackService.kt',
  );

  // Preserve existing artwork when intent omits EXTRA_ARTWORK.
  assert.match(kt, /if\s*\(\s*intent\.hasExtra\(EXTRA_ARTWORK\)\s*\)/);
  assert.match(kt, /val nextArt = intent\.getStringExtra\(EXTRA_ARTWORK\)\?\.takeIf\s*\{\s*it\.isNotBlank\(\)\s*\}/);

  // Support HTTP/HTTPS, content://, file://, and absolute local paths.
  assert.match(kt, /lower\.startsWith\("http:\/\/"\)\s*\|\|\s*lower\.startsWith\("https:\/\/"\)/);
  assert.match(kt, /lower\.startsWith\("content:\/\/"\)/);
  assert.match(kt, /lower\.startsWith\("file:\/\/"\)/);
  assert.match(kt, /trimmed\.startsWith\("\/"\)/);
  assert.match(kt, /contentResolver\.openInputStream/);

  // Redirect handling and 5s timeouts.
  assert.match(kt, /connectTimeout\s*=\s*5000/);
  assert.match(kt, /readTimeout\s*=\s*5000/);
  assert.match(kt, /instanceFollowRedirects\s*=\s*true/);
  assert.match(kt, /getHeaderField\("Location"\)/);

  // Downscaling to max 512px to stay well below Android Binder transaction limits.
  assert.match(kt, /private const val MAX_ARTWORK_DIM_PX = 512/);
  assert.match(kt, /inJustDecodeBounds\s*=\s*true/);
  assert.match(kt, /inSampleSize\s*=\s*sample/);
  assert.match(kt, /Bitmap\.createScaledBitmap/);
});

test('AudiophileCoreModule persists lastArtworkUrl, syncs volume callback state, and exposes digitalVolumeDb', () => {
  const kt = readRel(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophileCoreModule.kt',
  );

  assert.match(kt, /private var lastArtworkUrl: String\? = null/);
  assert.match(kt, /val hasArtworkKey = meta\.containsKey\("artworkUrl"\)/);
  assert.match(kt, /artworkUrl = lastArtworkUrl/);
  assert.match(kt, /"digitalVolumeDb" to 0\.0/);

  // Physical volume button adjustments update native digital/hardware volume tracking.
  assert.match(kt, /currentHardwareVolumeDb = clamped/);
  assert.match(kt, /currentDigitalVolumeDb = clamped/);

  // Clear stale artwork on stop and task removal.
  const clearMatches = kt.match(/lastArtworkUrl = null/g) ?? [];
  assert.ok(clearMatches.length >= 2, `expected >= 2 clears of lastArtworkUrl, got ${clearMatches.length}`);

  // Near-zero digital volume snaps to exact 0.0.
  assert.match(kt, /val clamped = if \(rawClamped > -0\.01\) 0\.0 else rawClamped/);
  assert.match(kt, /val restoredDig = if \(currentDigitalVolumeDb > -0\.01\) 0\.0 else currentDigitalVolumeDb/);
});

test('HardwareVolumeController snaps near-zero volume adjustments to exact 0f', () => {
  const kt = readRel(
    'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/HardwareVolumeController.kt',
  );
  assert.match(kt, /val clamped = if \(raw > -0\.01f\) 0f else raw/);
});

test('player.ts accepts local artwork URIs and clears stale artwork explicitly', () => {
  const ts = readRel('src/store/player.ts');
  assert.match(
    ts,
    /\^?\(https\?:\\\/\\\/\|file:\\\/\\\/\|content:\\\/\\\/\|\\\/\)/,
  );
  assert.match(ts, /\bartworkUrl,/);
});

test('audiophile.ts and SignalPathSheet.tsx keep digitalVolumeDb distinct from hardwareVolumeDb', () => {
  const store = readRel('src/store/audiophile.ts');
  const volHelper = readRel('src/lib/audiophileVolume.ts');
  assert.match(store, /digitalVolumeDb\?: number;/);
  assert.match(store, /digitalVolumeDb: 0,/);
  assert.match(store, /resolveEffectiveVolumeTarget\(/);
  assert.match(volHelper, /connectedDac\.hasVolumeControl/);
  assert.match(
    store,
    /e\.isHardware\s*\?\s*\{\s*hardwareVolumeDb: snapped,\s*digitalVolumeDb: 0\s*\}\s*:\s*\{\s*digitalVolumeDb: snapped,\s*hardwareVolumeDb: 0\s*\}/,
  );

  const sheet = readRel('src/components/SignalPathSheet.tsx');
  assert.match(sheet, /resolveActiveUsbVolumeMode\(volumeControlMode, signalPath, connectedDac\)/);
  assert.match(sheet, /volMapMode === 'fixed_100'\s*\?\s*0/);
  assert.match(sheet, /isUsbExclusiveActive\s*\?\s*hardwareVolumeDb\s*:\s*\(signalPath\.digitalVolumeDb \?\? 0\)/);

  // Ensure volMapMode is declared before volDb so there is no TDZ error.
  const volMapIdx = sheet.indexOf('const volMapMode =');
  const volDbIdx = sheet.indexOf('const volDb =');
  assert.ok(volMapIdx > 0 && volDbIdx > volMapIdx, 'volMapMode must be declared before volDb');
});

test('engine.rs exports digital_volume_db and resolves effective volume mode for Bit-Perfect checks', () => {
  const rs = readRel('modules/audiophile-core/rust/audio-core/src/engine.rs');
  assert.match(rs, /pub digital_volume_db: f32,/);
  assert.match(rs, /digital_volume_db: effective_dsp_cfg\.digital_volume_db as f32,/);
  assert.match(rs, /g\.dsp_config\.digital_volume_db = if clamped > -0\.01 \{ 0\.0 \} else \{ clamped \};/);
  assert.match(rs, /compute_bit_perfect_blockers\(\s*&effective_dsp_cfg,\s*&volume_mapping_mode,/);
  assert.match(rs, /let resolved_vol_mode = resolve_volume_mapping_mode\(/);
});
