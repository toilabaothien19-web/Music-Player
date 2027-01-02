import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  expoAudioMayUpdateState,
  positionAfterExpoBeat,
  serverUrlReloadPlan,
} from '@/lib/audiophileClock';

test('expo-audio cannot overwrite position or start beside USB playback', () => {
  assert.equal(expoAudioMayUpdateState(true), false);
  assert.equal(expoAudioMayUpdateState(false), true);

  // The two clocks from a LAN → public HTTPS reload: 1:52 and 3:04.
  assert.equal(positionAfterExpoBeat(true, 112, 184), 112);
  // Pause used to jump 2:05 → 3:27 because the paused expo-audio beat won.
  assert.equal(positionAfterExpoBeat(true, 125, 207), 125);
  assert.equal(positionAfterExpoBeat(false, 112, 184), 184);
});

test('a server URL change reloads through Audiophile Core instead of expo-audio', () => {
  const playing = serverUrlReloadPlan(true, true, 112);
  assert.deepEqual(playing, { kind: 'audiophile', autoplay: true, positionSec: 112 });

  const paused = serverUrlReloadPlan(true, false, 125);
  assert.deepEqual(paused, { kind: 'audiophile', autoplay: false, positionSec: 125 });

  assert.equal(serverUrlReloadPlan(false, true, 112).kind, 'expo-handoff');
  assert.equal(serverUrlReloadPlan(false, false, 112).kind, 'expo-hard');
});

test('player.ts keeps handoff/crossfade/bgRetry off Rust and passes reload positions directly', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.resolve(import.meta.dirname, '..');
  const player = fs.readFileSync(path.join(root, 'src/store/player.ts'), 'utf8');
  const silenceFn = player.slice(
    player.indexOf('function silenceDefaultPlayer'),
    player.indexOf('function stopAudiophileNow'),
  );
  assert.match(silenceFn, /cancelHandoff\(\)/);
  assert.match(silenceFn, /cutCrossfade\(\)/);
  assert.match(silenceFn, /stopBgRetry\(\)/);
  assert.match(silenceFn, /for \(const p of players\)/);

  const hardReloadFn = player.slice(
    player.indexOf('function hardReload('),
    player.indexOf('function handoffToNewSource('),
  );
  assert.match(hardReloadFn, /loadIndex\(index, autoplay, useAudioCore \? sec : undefined\)/);
  assert.match(hardReloadFn, /if \(!audiophileActive && sec > 0\) seekActive\(sec\)/);

  const reloadFn = player.slice(
    player.indexOf('async function reloadCurrent('),
    player.indexOf('const RESUME_WATCH_MS'),
  );
  assert.match(reloadFn, /loadIndex\(index, autoplay, useAudioCore \? resumePos : undefined\)/);
  assert.match(reloadFn, /if \(resumePos > 0 && !audiophileActive\)/);

  assert.match(player, /if \(bgWaiting\) \{\s*stopBgRetry\(\);\s*if \(!audiophileActive\)/);

  const discord = fs.readFileSync(path.join(root, 'src/lib/discordPresence.ts'), 'utf8');
  assert.match(discord, /const ART_PROBE_MS = 2500;/);
  assert.match(discord, /withDeadline\(ART_PROBE_MS/);
  assert.match(discord, /\|track:\$\{trackId\}/);
});
