import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  findFailoverMatch,
  isServerMarkedOffline,
  isServerSyncedOnline,
  type FailoverCandidateSong,
  type FailoverServerStatus,
} from '@/lib/playbackFailover';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const readRepoFile = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), 'utf8');

// ---------------------------------------------------------------------------
// Scenario 5 — Audio Focus & Smart Ducking (-12 dB) Edge Cases
// ---------------------------------------------------------------------------

type TransientMode = 'duck' | 'pause' | 'ignore';
type VolumeControlMode = 'auto' | 'dac_hardware' | 'digital' | 'fixed_100';

interface FocusSimState {
  playing: boolean;
  bitPerfect: boolean;
  volumeControlMode: VolumeControlMode;
  transientMode: TransientMode;
  usbConnected: boolean;
  usbHasHwVol: boolean;
  userDigitalDb: number;
  appliedDigitalDb: number;
  userHwDb: number;
  appliedHwDb: number;
  isDucked: boolean;
  duckedViaHw: boolean;
  resumeOnFocusGain: boolean;
  mediaSessionRemote: boolean;
}

function createFocusSim(overrides: Partial<FocusSimState> = {}): FocusSimState {
  return {
    playing: true,
    bitPerfect: false,
    volumeControlMode: 'auto',
    transientMode: 'duck',
    usbConnected: true,
    usbHasHwVol: true,
    userDigitalDb: 0,
    appliedDigitalDb: 0,
    userHwDb: -18,
    appliedHwDb: -18,
    isDucked: false,
    duckedViaHw: false,
    resumeOnFocusGain: false,
    mediaSessionRemote: true,
    ...overrides,
  };
}

function clearDucking(st: FocusSimState): void {
  if (!st.isDucked) return;
  const wasHw = st.duckedViaHw;
  st.isDucked = false;
  st.duckedViaHw = false;
  st.appliedDigitalDb = st.userDigitalDb;
  if (wasHw && st.usbConnected) {
    st.appliedHwDb = st.userHwDb;
  }
}

function focusEvent(
  st: FocusSimState,
  event:
    | 'LOSS'
    | 'LOSS_TRANSIENT'
    | 'LOSS_TRANSIENT_CAN_DUCK'
    | 'GAIN'
    | 'DAC_DETACH'
    | 'TRACK_SWITCH'
    | 'STOP',
): void {
  switch (event) {
    case 'LOSS':
      st.resumeOnFocusGain = false;
      clearDucking(st);
      st.playing = false;
      st.mediaSessionRemote = false;
      break;
    case 'LOSS_TRANSIENT':
      st.resumeOnFocusGain = st.playing;
      clearDucking(st);
      st.playing = false;
      st.mediaSessionRemote = false;
      break;
    case 'LOSS_TRANSIENT_CAN_DUCK':
      if (!st.playing) return;
      if (st.transientMode === 'ignore') return;
      if (st.transientMode === 'pause') {
        st.resumeOnFocusGain = true;
        st.playing = false;
        st.mediaSessionRemote = false;
        return;
      }
      if (!st.bitPerfect || st.volumeControlMode === 'digital') {
        st.isDucked = true;
        st.duckedViaHw = false;
        st.appliedDigitalDb = Math.max(-96, Math.min(0, st.userDigitalDb - 12));
      } else if (st.volumeControlMode !== 'fixed_100' && st.usbConnected && st.usbHasHwVol) {
        st.isDucked = true;
        st.duckedViaHw = true;
        st.appliedHwDb = Math.max(-127, Math.min(0, st.userHwDb - 12));
      } else {
        // Bit-Perfect fixed_100 cannot attenuate digitally -> pause cleanly instead.
        st.resumeOnFocusGain = true;
        st.playing = false;
        st.mediaSessionRemote = false;
      }
      break;
    case 'GAIN':
      clearDucking(st);
      if (st.resumeOnFocusGain) {
        st.resumeOnFocusGain = false;
        st.playing = true;
      }
      break;
    case 'DAC_DETACH':
      clearDucking(st);
      st.usbConnected = false;
      st.usbHasHwVol = false;
      st.mediaSessionRemote = false;
      st.playing = false;
      break;
    case 'TRACK_SWITCH':
      clearDucking(st);
      st.resumeOnFocusGain = false;
      st.playing = true;
      break;
    case 'STOP':
      clearDucking(st);
      st.resumeOnFocusGain = false;
      st.playing = false;
      st.mediaSessionRemote = false;
      break;
  }
}

describe('Scenario 5 — Audio Focus & Smart Ducking (-12 dB) Edge Cases', () => {
  it('ducks digital and hardware volume by -12 dB and restores cleanly on GAIN', () => {
    const dig = createFocusSim({ bitPerfect: false, userDigitalDb: -2, appliedDigitalDb: -2 });
    focusEvent(dig, 'LOSS_TRANSIENT_CAN_DUCK');
    assert.equal(dig.isDucked, true);
    assert.equal(dig.appliedDigitalDb, -14);
    focusEvent(dig, 'GAIN');
    assert.equal(dig.isDucked, false);
    assert.equal(dig.appliedDigitalDb, -2);

    const hw = createFocusSim({ bitPerfect: true, userHwDb: -18, appliedHwDb: -18 });
    focusEvent(hw, 'LOSS_TRANSIENT_CAN_DUCK');
    assert.equal(hw.isDucked, true);
    assert.equal(hw.duckedViaHw, true);
    assert.equal(hw.appliedHwDb, -30);
    focusEvent(hw, 'GAIN');
    assert.equal(hw.isDucked, false);
    assert.equal(hw.appliedHwDb, -18);
  });

  it('never leaves volume stuck at -12 dB after DAC detach, track switch, or stop mid-duck', () => {
    const detach = createFocusSim({ bitPerfect: false, userDigitalDb: 0, appliedDigitalDb: 0 });
    focusEvent(detach, 'LOSS_TRANSIENT_CAN_DUCK');
    assert.equal(detach.appliedDigitalDb, -12);
    focusEvent(detach, 'DAC_DETACH');
    assert.equal(detach.isDucked, false);
    assert.equal(detach.appliedDigitalDb, 0);
    assert.equal(detach.mediaSessionRemote, false);

    const switched = createFocusSim({ bitPerfect: false, userDigitalDb: -3, appliedDigitalDb: -3 });
    focusEvent(switched, 'LOSS_TRANSIENT_CAN_DUCK');
    assert.equal(switched.appliedDigitalDb, -15);
    focusEvent(switched, 'TRACK_SWITCH');
    assert.equal(switched.isDucked, false);
    assert.equal(switched.appliedDigitalDb, -3);

    const stopped = createFocusSim({ bitPerfect: true, userHwDb: -20, appliedHwDb: -20 });
    focusEvent(stopped, 'LOSS_TRANSIENT_CAN_DUCK');
    assert.equal(stopped.appliedHwDb, -32);
    focusEvent(stopped, 'STOP');
    assert.equal(stopped.isDucked, false);
    assert.equal(stopped.appliedHwDb, -20);
  });

  it('pauses instead of altering digital signal in Bit-Perfect fixed_100 mode and resumes on GAIN', () => {
    const st = createFocusSim({
      bitPerfect: true,
      volumeControlMode: 'fixed_100',
      userDigitalDb: 0,
      appliedDigitalDb: 0,
      userHwDb: 0,
      appliedHwDb: 0,
    });
    focusEvent(st, 'LOSS_TRANSIENT_CAN_DUCK');
    assert.equal(st.playing, false);
    assert.equal(st.isDucked, false);
    assert.equal(st.appliedDigitalDb, 0);
    assert.equal(st.appliedHwDb, 0);
    assert.equal(st.resumeOnFocusGain, true);
    assert.equal(st.mediaSessionRemote, false);
    focusEvent(st, 'GAIN');
    assert.equal(st.playing, true);
  });

  it('verifies pause, ignore, and permanent LOSS modes', () => {
    const pauseMode = createFocusSim({ transientMode: 'pause' });
    focusEvent(pauseMode, 'LOSS_TRANSIENT_CAN_DUCK');
    assert.equal(pauseMode.playing, false);
    assert.equal(pauseMode.resumeOnFocusGain, true);
    focusEvent(pauseMode, 'GAIN');
    assert.equal(pauseMode.playing, true);

    const ignoreMode = createFocusSim({ transientMode: 'ignore' });
    focusEvent(ignoreMode, 'LOSS_TRANSIENT_CAN_DUCK');
    assert.equal(ignoreMode.playing, true);
    assert.equal(ignoreMode.isDucked, false);

    const permLoss = createFocusSim({ bitPerfect: false });
    focusEvent(permLoss, 'LOSS_TRANSIENT_CAN_DUCK');
    focusEvent(permLoss, 'LOSS');
    assert.equal(permLoss.playing, false);
    assert.equal(permLoss.isDucked, false);
    assert.equal(permLoss.resumeOnFocusGain, false);
    focusEvent(permLoss, 'GAIN');
    assert.equal(permLoss.playing, false);
  });

  it('verifies AudiophileCoreModule.kt & AudiophilePlaybackService.kt wire duck cleanup everywhere', () => {
    const moduleKt = readRepoFile(
      'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophileCoreModule.kt',
    );
    const serviceKt = readRepoFile(
      'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophilePlaybackService.kt',
    );
    assert.match(moduleKt, /private fun clearAudioFocusDucking\(\)/);
    const moduleCalls = (moduleKt.match(/clearAudioFocusDucking\(\)/g) ?? []).length;
    assert.ok(moduleCalls >= 10, `expected >= 10 clearAudioFocusDucking references, got ${moduleCalls}`);
    assert.match(serviceKt, /private fun clearDuckingIfNeeded\(\)/);
    assert.match(serviceKt, /activeVolumeProvider = null\s*\n\s*updateVolumeProvider\(null\)/);
  });
});

// ---------------------------------------------------------------------------
// Scenario 6 — DirectAudioTrackBridge Alignment & Routing Matrix
// ---------------------------------------------------------------------------

type Enc = 'PCM_16BIT' | 'PCM_24BIT_PACKED' | 'PCM_32BIT' | 'PCM_FLOAT';
const ENC_BYTES: Record<Enc, number> = {
  PCM_16BIT: 2,
  PCM_24BIT_PACKED: 3,
  PCM_32BIT: 4,
  PCM_FLOAT: 4,
};

function alignedBufferSize(minBuf: number, channels: number, enc: Enc): number {
  if (minBuf <= 0) return -1;
  const frameSize = Math.max(1, channels) * ENC_BYTES[enc];
  const raw = Math.max(16_384, minBuf * 4);
  return Math.floor((raw + frameSize - 1) / frameSize) * frameSize;
}

function selectFallbackEncoding(original: Enc, supported: Enc[]): Enc | null {
  const chain: Enc[] = [original, ...(['PCM_FLOAT', 'PCM_16BIT'] as Enc[]).filter((e) => e !== original)];
  for (const cand of chain) {
    if (supported.includes(cand)) return cand;
  }
  return null;
}

function pickPreferredOutputDevice(types: string[]): string | null {
  return types.find((t) => t === 'TYPE_USB_DEVICE' || t === 'TYPE_USB_HEADSET') ?? null;
}

describe('Scenario 6 — DirectAudioTrackBridge Alignment & Routing Matrix', () => {
  it('aligns bufferSize to frameSize across full 32-case rate × channel × encoding matrix', () => {
    const rates = [44_100, 48_000, 96_000, 192_000];
    const channels = [1, 2];
    const encodings: Enc[] = ['PCM_16BIT', 'PCM_24BIT_PACKED', 'PCM_32BIT', 'PCM_FLOAT'];
    let cases = 0;

    for (const rate of rates) {
      for (const ch of channels) {
        for (const enc of encodings) {
          const frameSize = ch * ENC_BYTES[enc];
          // Use an intentionally unaligned minBuf (e.g. prime-like odd number)
          const oddMinBuf = Math.floor(rate / 10) + 1;
          const aligned = alignedBufferSize(oddMinBuf, ch, enc);
          assert.ok(aligned >= 16_384, `buffer too small for ${rate}/${ch}/${enc}`);
          assert.equal(aligned % frameSize, 0, `misaligned buffer ${aligned} for frameSize ${frameSize} (${enc})`);
          cases += 1;
        }
      }
    }
    assert.equal(cases, 32);
    assert.equal(alignedBufferSize(0, 2, 'PCM_24BIT_PACKED'), -1);
    assert.equal(alignedBufferSize(-2, 2, 'PCM_16BIT'), -1);
  });

  it('falls back cleanly PCM_24BIT_PACKED -> PCM_FLOAT -> PCM_16BIT and never picks BUILTIN_EARPIECE', () => {
    assert.equal(selectFallbackEncoding('PCM_24BIT_PACKED', ['PCM_FLOAT', 'PCM_16BIT']), 'PCM_FLOAT');
    assert.equal(selectFallbackEncoding('PCM_24BIT_PACKED', ['PCM_16BIT']), 'PCM_16BIT');
    assert.equal(selectFallbackEncoding('PCM_24BIT_PACKED', []), null);

    assert.equal(
      pickPreferredOutputDevice(['TYPE_BUILTIN_EARPIECE', 'TYPE_BLUETOOTH_A2DP', 'TYPE_BUILTIN_SPEAKER']),
      null,
    );
    assert.equal(
      pickPreferredOutputDevice(['TYPE_BUILTIN_EARPIECE', 'TYPE_USB_DEVICE', 'TYPE_BUILTIN_SPEAKER']),
      'TYPE_USB_DEVICE',
    );
    assert.equal(
      pickPreferredOutputDevice(['TYPE_BUILTIN_SPEAKER', 'TYPE_USB_HEADSET']),
      'TYPE_USB_HEADSET',
    );
  });

  it('verifies DirectAudioTrackBridge.kt & CompatAudioTrackBridge.kt enforce alignment, safe fallback, and negative write propagation', () => {
    const directKt = readRepoFile(
      'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/DirectAudioTrackBridge.kt',
    );
    const compatKt = readRepoFile(
      'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/CompatAudioTrackBridge.kt',
    );
    assert.match(directKt, /if \(minBuf <= 0\) return -1/);
    assert.match(directKt, /\(\(raw \+ frameSize - 1\) \/ frameSize\) \* frameSize/);
    assert.match(directKt, /if \(written < 0\) written else written \/ 4/);
    assert.match(directKt, /if \(written < 0\) written else written \/ 3/);
    assert.doesNotMatch(directKt, /outputs\.firstOrNull\(\)/);
    assert.match(directKt, /Downgrading BIT_PERFECT to fallback because routedDevice is non-USB/);
    assert.match(directKt, /clearPreferredMixerAttributes\(a, dev\)/);

    assert.match(compatKt, /if \(minBuf <= 0\) return -1/);
    assert.match(compatKt, /\(\(raw \+ frameSize - 1\) \/ frameSize\) \* frameSize/);
    assert.match(compatKt, /if \(written < 0\) written else written \/ 4/);
  });
});

// ---------------------------------------------------------------------------
// Scenario 8 — Recents Shutdown / Close Button, MediaSession & Multi-Server Failover
// ---------------------------------------------------------------------------

describe('Scenario 8 — Clean Recents Shutdown, MediaSession & Cross-Source Failover', () => {
  it('verifies Recents shutdown, Close button, and local MediaSession contracts in Kotlin', () => {
    const serviceKt = readRepoFile(
      'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/AudiophilePlaybackService.kt',
    );
    const cleanupKt = readRepoFile(
      'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/TaskRemovedCleanupService.kt',
    );
    const volKt = readRepoFile(
      'modules/audiophile-core/android/src/main/java/expo/modules/audiophilecore/HardwareVolumeController.kt',
    );

    assert.match(serviceKt, /return START_NOT_STICKY/);
    assert.doesNotMatch(serviceKt, /return START_STICKY/);
    assert.match(serviceKt, /if \(!isTerminateOnTaskRemovedEnabled\(this\)\)/);
    assert.match(serviceKt, /ACTION_CLOSE ->/);
    assert.match(serviceKt, /s\.setPlaybackToLocal\(AudioManager\.STREAM_MUSIC\)/);
    assert.match(serviceKt, /override fun onStop\(\)[\s\S]*notifyServiceStopped\(\)[\s\S]*isServiceRunning = false/);
    assert.match(cleanupKt, /return START_NOT_STICKY/);
    assert.match(volKt, /AudiophilePlaybackService\.setVolumeProvider\(null\)/);
  });

  it('stress-tests cross-source failover across 5 servers going offline sequentially with zero loops', () => {
    const canon = (k: string) => k.trim().toLowerCase();
    const target: FailoverCandidateSong = {
      id: 'track-101',
      title: 'Time',
      artist: 'Hans Zimmer',
      duration: 275,
    };
    const buckets: { serverKey: string; songs: FailoverCandidateSong[] }[] = [
      { serverKey: 's1-lan', songs: [{ id: 'track-101', title: 'Time', artist: 'Hans Zimmer', duration: 275 }] },
      { serverKey: 's2-guest', songs: [{ id: 'track-101', title: 'Time', artist: 'Hans Zimmer', duration: 275 }] },
      { serverKey: 's3-navi', songs: [{ id: 'nv-77', title: '  time ', artist: 'hans zimmer', duration: 276 }] },
      { serverKey: 's4-tailscale', songs: [{ id: 'ts-88', title: 'TIME', artist: 'Hans  Zimmer', duration: 274 }] },
      { serverKey: 's5-backup', songs: [{ id: 'bk-99', title: 'Different Song', artist: 'Other', duration: 200 }] },
    ];
    const statuses: Record<string, FailoverServerStatus> = {
      's1-lan': { serverKey: 's1-lan', state: 'offline' },
      's2-guest': { serverKey: 's2-guest', state: 'ok' },
      's3-navi': { serverKey: 's3-navi', state: 'ok' },
      's4-tailscale': { serverKey: 's4-tailscale', state: 'ok' },
      's5-backup': { serverKey: 's5-backup', state: 'ok' },
    };

    const excluded = new Set<string>([canon('s1-lan')]);
    assert.equal(isServerMarkedOffline(statuses, 's1-lan', canon), true);
    const hopLog: string[] = [];

    for (let hop = 0; hop < 10; hop++) {
      const onlineBuckets = buckets.filter((b) => isServerSyncedOnline(statuses, b.serverKey, canon, excluded));
      const match = findFailoverMatch(target, onlineBuckets, excluded, canon);
      if (!match) break;
      hopLog.push(`${match.serverKey}:${match.matchedBy}`);
      excluded.add(canon(match.serverKey));
      statuses[match.serverKey] = { ...statuses[match.serverKey], state: 'offline' };
    }

    assert.deepEqual(hopLog, [
      's2-guest:id',
      's3-navi:metadata',
      's4-tailscale:metadata',
    ]);

    // Verify player.ts prunes stale failedServerKeysByTrack on track switch & clears on reset.
    const playerTs = readRepoFile('src/store/player.ts');
    assert.match(playerTs, /for \(const key of failedServerKeysByTrack\.keys\(\)\)/);
    assert.match(playerTs, /failedServerKeysByTrack\.clear\(\);/);
  });
});
