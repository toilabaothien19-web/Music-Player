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
