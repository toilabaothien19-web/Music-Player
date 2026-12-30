/**
 * Compact playback bar above the tab bar. Shows the current song and a
 * play/pause button; tapping it opens the player.
 */
import Icon from '@/components/Icon';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { COVER, canGoIntoPlaylist, type Song } from '@/api/data';
import { episodeHeart, heartedSong } from '@/api/podcasts';
import { stationLook, stationOf } from '@/lib/stationLook';
import { usePodcastFavoriteIds } from '@/lib/podcastFavorites';
import { tintForMode, useDominantColor } from '@/hooks/useDominantColor';
import { useAudioRoute } from '@/hooks/useAudioRoute';
import { useFavoriteIds } from '@/hooks/useFavoriteIds';
import { usePlayGlyph } from '@/hooks/usePlayGlyph';
import { useT } from '@/i18n';
import { haptic } from '@/lib/haptics';
import { router } from 'expo-router';
import { playerOnTop, revealOffset } from '@/lib/playerReveal';
import { pushOnce } from '@/lib/pushOnce';
import { useJam, usePlaying } from '@/store/jam';
import { useAudiophile } from '@/store/audiophile';
import { currentSong, useLiveInfo, usePlayerStore } from '@/store/player';
import { usePlaylistPicker } from '@/store/playlistPicker';
import { CONTENT_MAX_WIDTH, useScreenSize } from '@/hooks/useScreenSize';
import { useSettings } from '@/store/settings';
import { useToast } from '@/store/toast';
import { colors, fontSize, PILL_RADIUS, radius, restyled, spacing, themed, useThemeMode } from '@/theme';
import { motion } from '@/theme/motion';
import { BarBlur, useBarBlur } from './BarBlur';
import { Cover, playbackCoverUrl } from './Cover';
import { FavoriteButton } from './FavoriteButton';
import { MarqueeText } from './MarqueeText';

// Gesture thresholds: a share of the viewport width (or flick velocity matching
// the full-screen player) to change track, a fixed distance downwards to dismiss.
const SWIPE_SHARE = 0.25;
const SWIPE_VELOCITY = 600;
const DISMISS_Y = 80;
/** How far up the finger goes before the player starts coming up after it. */
const REVEAL_START = 12;
/** Past this share of the screen, letting go finishes opening it. */
const REVEAL_COMMIT = 0.2;
const SPRING_CAROUSEL = { damping: 22, stiffness: 240, mass: 0.9 } as const;

function useMiniPaneStyle(
  offset: SharedValue<number>,
  k: number,
  step: SharedValue<number>,
) {
  return useAnimatedStyle(() => {
    const w = step.value;
    if (w <= 0) {
      return {
        transform: [{ translateX: k === 0 ? 0 : 9999 }],
        opacity: k === 0 ? 1 : 0,
      };
    }
    const m = k + 3 * Math.round((-offset.value / w - k) / 3);
    const x = m * w + offset.value;
    return {
      transform: [{ translateX: x }],
      opacity: interpolate(Math.abs(x), [0, w * 0.85], [1, 0.35], Extrapolation.CLAMP),
    };
  });
}

function MiniTrackPane({
  song,
  isCurrent,
  live,
  active,
  isPlaying,
  marqueeTitles,
  deviceIcon,
  deviceName,
}: {
  song: Song;
  isCurrent: boolean;
  live?: { title?: string; artist?: string } | null;
  active: boolean;
  isPlaying: boolean;
  marqueeTitles: boolean;
  deviceIcon: keyof typeof Icon.glyphMap;
  deviceName: string;
}) {
  const cover = playbackCoverUrl(song, COVER.thumb);
  const titleText = live?.title ?? song.title;
  const artistText = live?.artist ?? song.artist;
  const lineOneText = artistText ? `${titleText} • ${artistText}` : titleText;
  return (
    <>
      <Cover
        uri={cover}
        size={44}
        transition={0}
        autoplay={active && isCurrent}
        station={stationOf(song)}
      />
      <View style={styles.info}>
        <MarqueeText
          text={lineOneText}
          style={styles.title}
          enabled={marqueeTitles && isCurrent}
          active={isPlaying && isCurrent}
        />
        <View style={styles.deviceRow}>
          <Icon name={deviceIcon} size={12} color={colors.accent} />
          <Text style={styles.deviceText} numberOfLines={1}>
            {deviceName}
          </Text>
        </View>
      </View>
    </>
  );
}

/**
 * Isolated progress bar: the only thing that subscribes to `positionSec`
 * (updated every 500ms), so the whole MiniPlayer (cover, title, favorite,
 * play) doesn't re-render 2×/sec while something is playing — only this bar.
 */
function MiniProgress({ song }: { song: Song }) {
  const positionSec = usePlayerStore((s) => s.positionSec);
  const durationSec = usePlayerStore((s) => s.durationSec);
  const duration = durationSec || song.duration || 0;
  const progress = duration > 0 ? Math.min(1, positionSec / duration) : 0;
  return (
    <View style={styles.progressTrack} pointerEvents="none">
      <View style={[styles.progressFill, { width: `${progress * 100}%` }]} />
    </View>
  );
}

export function MiniPlayer({ active = true }: { active?: boolean }) {
  const { width: screenW, height: screenH, wide } = useScreenSize();
  const song = usePlayerStore(currentSong);
  const queueLen = usePlayerStore((s) => s.queue.length);
  const index = usePlayerStore((s) => s.index);
  const repeat = usePlayerStore((s) => s.repeat);
  const prevSong = usePlayerStore((s) =>
    s.queue.length > 1 && s.index > 0 ? s.queue[s.index - 1] : undefined,
  );
  const nextSong = usePlayerStore((s) => {
    if (s.queue.length <= 1) return undefined;
    if (s.index < s.queue.length - 1) return s.queue[s.index + 1];
    return s.repeat === 'all' ? s.queue[0] : undefined;
  });
  const jamHeld = useJam((s) => s.role === 'guest' && s.state?.ctl !== 'all');
  const canPrev = !jamHeld && queueLen > 1 && index > 0;
  const canNext = !jamHeld && queueLen > 1 && (index < queueLen - 1 || repeat === 'all');
  // A radio saying what it plays says it here too: down here there is only room
  // for the track and whoever is playing it, so the station stays in the player.
  const live = useLiveInfo(song);
  const isPlaying = usePlaying();
  const playGlyph = usePlayGlyph();
  const toggle = usePlayerStore((s) => s.toggle);
  const next = usePlayerStore((s) => s.next);
  const previous = usePlayerStore((s) => s.previous);
  const jumpTo = usePlayerStore((s) => s.jumpTo);
  const reset = usePlayerStore((s) => s.reset);
  const t = useT();

  // Derived carousel spin count (updated during render, never in effects, and
  // never reading refs during render so React Compiler hooks rules stay quiet).
  const [carousel, setCarousel] = useState({
    spins: 0,
    pendingSpins: 0,
    id: song?.id,
    index,
    nextId: nextSong?.id,
    prevId: prevSong?.id,
    syncSeq: 0,
  });
  if (
    carousel.id !== song?.id ||
    carousel.index !== index ||
    carousel.nextId !== nextSong?.id ||
    carousel.prevId !== prevSong?.id
  ) {
    const trackChanged = !!song && (carousel.id !== song.id || carousel.index !== index);
    if (trackChanged && carousel.pendingSpins !== 0) {
      setCarousel({
        spins: carousel.spins + carousel.pendingSpins,
        pendingSpins: 0,
        id: song.id,
        index,
        nextId: nextSong?.id,
        prevId: prevSong?.id,
        syncSeq: carousel.syncSeq,
      });
    } else if (trackChanged) {
      const by =
        song.id === carousel.nextId ? 1 : song.id === carousel.prevId ? -1 : 0;
      setCarousel({
        spins: carousel.spins + by,
        pendingSpins: 0,
        id: song.id,
        index,
        nextId: nextSong?.id,
        prevId: prevSong?.id,
        syncSeq: by !== 0 ? carousel.syncSeq + 1 : carousel.syncSeq,
      });
    } else {
      setCarousel({
        ...carousel,
        nextId: nextSong?.id,
        prevId: prevSong?.id,
      });
    }
  }

  // Mini-player gestures: continuous 3-frame carousel swipe left → next,
  // swipe right → previous (matching player.tsx), swipe down → dismiss (stop
  // and clear), swipe up → reveal the full-screen player.
  const offset = useSharedValue(0);
  const spinsSV = useSharedValue(0);
  const stepSV = useSharedValue(Math.max(160, screenW - 160));
  // 0 = unlocked, 1 = horizontal carousel, 2 = vertical reveal/dismiss.
  const dragAxis = useSharedValue<0 | 1 | 2>(0);
  const dragBase = useSharedValue(0);
  const dragStartX = useSharedValue(0);
  const canPrevSV = useSharedValue(canPrev);
  const canNextSV = useSharedValue(canNext);
  const translateY = useSharedValue(0);
  // Pulled up, the player comes with the finger (see `playerReveal`): it is
  // opened with no animation and `revealOffset` places it.
  const revealing = useSharedValue(false);

  useLayoutEffect(() => {
    canPrevSV.value = canPrev;
    canNextSV.value = canNext;
  }, [canPrev, canNext, canPrevSV, canNextSV]);

  const lastSyncSeqRef = useRef(0);
  useLayoutEffect(() => {
    if (carousel.syncSeq === lastSyncSeqRef.current) return;
    lastSyncSeqRef.current = carousel.syncSeq;
    spinsSV.value = carousel.spins;
    offset.value = -carousel.spins * stepSV.value;
  }, [carousel.syncSeq, carousel.spins, offset, spinsSV, stepSV]);

  // Rapid consecutive swipe tracking (refs are only accessed in callbacks,
  // timers, and effects).
  const pendingTargetRef = useRef<{ index: number; at: number } | null>(null);
  const pendingDeltaRef = useRef(0);
  const rollbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    pendingTargetRef.current = null;
    pendingDeltaRef.current = 0;
    if (rollbackTimerRef.current) {
      clearTimeout(rollbackTimerRef.current);
      rollbackTimerRef.current = null;
    }
    translateY.value = 0;
  }, [song?.id, index, translateY]);

  useEffect(() => {
    return () => {
      if (rollbackTimerRef.current) {
        clearTimeout(rollbackTimerRef.current);
        rollbackTimerRef.current = null;
      }
    };
  }, []);

  const commitSwipe = (advance: 1 | -1) => {
    const st = usePlayerStore.getState();
    const { queue, repeat: r } = st;
    const pending = pendingTargetRef.current;
    const baseIndex = pending && Date.now() - pending.at < 800 ? pending.index : st.index;
    const to =
      advance === 1
        ? baseIndex < queue.length - 1
          ? baseIndex + 1
          : r === 'all' && queue.length > 1
            ? 0
            : -1
        : baseIndex > 0
          ? baseIndex - 1
          : -1;
    if (to < 0) {
      spinsSV.value -= advance;
      offset.value = withSpring(-spinsSV.value * stepSV.value, SPRING_CAROUSEL);
      return;
    }
    pendingTargetRef.current = { index: to, at: Date.now() };
    pendingDeltaRef.current += advance;
    setCarousel((c) => ({ ...c, pendingSpins: c.pendingSpins + advance }));
    if (rollbackTimerRef.current) clearTimeout(rollbackTimerRef.current);
    rollbackTimerRef.current = setTimeout(() => {
      rollbackTimerRef.current = null;
      const delta = pendingDeltaRef.current;
      pendingDeltaRef.current = 0;
      pendingTargetRef.current = null;
      if (delta !== 0) {
        spinsSV.value -= delta;
        offset.value = withSpring(-spinsSV.value * stepSV.value, SPRING_CAROUSEL);
        setCarousel((c) => (c.pendingSpins !== 0 ? { ...c, pendingSpins: 0 } : c));
      }
    }, 700);
    jumpTo(to, 'skip');
  };

  const startReveal = () => pushOnce('/player?reveal=1');
  // Down at the bottom, out of sight: it is let go of (`revealOffset` back to
  // -1) by the player as it unmounts, or it would flash back up for a frame.
  const cancelReveal = () => {
    if (playerOnTop.current) router.back();
    else revealOffset.value = -1;
  };
  const pan = Gesture.Pan()
    .minDistance(10)
    .onStart(() => {
      dragAxis.value = 0;
    })
    .onUpdate((e) => {
      // Once the player is coming up, the pull is only ever vertical.
      if (revealing.value) {
        revealOffset.value = Math.min(screenH, Math.max(0, screenH + e.translationY + REVEAL_START));
        return;
      }
      if (dragAxis.value === 0) {
        if (Math.abs(e.translationX) >= Math.abs(e.translationY)) {
          dragAxis.value = 1;
          cancelAnimation(offset);
          dragBase.value = offset.value;
          dragStartX.value = e.translationX;
          translateY.value = 0;
        } else {
          dragAxis.value = 2;
        }
      }
      if (dragAxis.value === 1) {
        const w = stepSV.value > 0 ? stepSV.value : screenW;
        const rest = -spinsSV.value * w;
        const rawDelta = dragBase.value + (e.translationX - dragStartX.value) - rest;
        const goingPrev = rawDelta > 0;
        const blocked = goingPrev ? !canPrevSV.value : !canNextSV.value;
        if (blocked) {
          const damped = Math.max(-w * 0.35, Math.min(w * 0.35, rawDelta * 0.25));
          offset.value = rest + damped;
        } else {
          const clamped = Math.max(-w, Math.min(w, rawDelta));
          offset.value = rest + clamped;
        }
      } else if (e.translationY >= 0) {
        translateY.value = e.translationY;
      } else {
        translateY.value = 0;
        if (e.translationY < -REVEAL_START) {
          revealing.value = true;
          revealOffset.value = screenH;
          scheduleOnRN(startReveal);
        }
      }
    })
    .onEnd((e) => {
      if (dragAxis.value === 1) {
        const w = stepSV.value > 0 ? stepSV.value : screenW;
        const swipeX = w * SWIPE_SHARE;
        const delta = offset.value - -spinsSV.value * w;
        const wantNext = canNextSV.value && (delta < -swipeX || e.velocityX < -SWIPE_VELOCITY);
        const wantPrev = canPrevSV.value && (delta > swipeX || e.velocityX > SWIPE_VELOCITY);
        const advance: 1 | -1 | 0 = wantNext ? 1 : wantPrev ? -1 : 0;
        const nextSpin = spinsSV.value + advance;
        const target = -nextSpin * w;
        if (advance !== 0) {
          spinsSV.value = nextSpin;
          offset.value = withSpring(target, { ...SPRING_CAROUSEL, velocity: e.velocityX });
          scheduleOnRN(commitSwipe, advance);
        } else {
          offset.value = withSpring(target, SPRING_CAROUSEL);
        }
        translateY.value = 0;
      } else if (revealing.value) {
        revealing.value = false;
        const opened = -e.translationY > screenH * REVEAL_COMMIT || e.velocityY < -600;
        if (opened) {
          revealOffset.value = withTiming(0, { duration: motion.duration.move }, () => {
            revealOffset.value = -1;
          });
        } else {
          revealOffset.value = withTiming(screenH, { duration: motion.duration.move }, (f) => {
            if (f) scheduleOnRN(cancelReveal);
            else revealOffset.value = -1;
          });
        }
      } else if (e.translationY > DISMISS_Y || e.velocityY > 800) {
        translateY.value = withTiming(screenH, { duration: motion.duration.move }, (finished) => {
          if (finished) scheduleOnRN(reset);
        });
      } else {
        translateY.value = withSpring(0, { damping: 20, stiffness: 200 });
      }
    })
    // A pull that was cut off (the system took the touch) still ends somewhere:
    // opened if the player is already up on screen, otherwise spring back cleanly.
    .onFinalize((_e, success) => {
      if (revealing.value) {
        revealing.value = false;
        revealOffset.value = withTiming(0, { duration: motion.duration.move }, () => {
          revealOffset.value = -1;
        });
      } else if (!success) {
        if (dragAxis.value === 1) {
          offset.value = withSpring(-spinsSV.value * stepSV.value, SPRING_CAROUSEL);
        } else if (dragAxis.value === 2) {
          translateY.value = withSpring(0, { damping: 20, stiffness: 200 });
        }
      }
      dragAxis.value = 0;
    });

  // The entire card only moves (and fades) when dismissed downward.
  const cardStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
    opacity: interpolate(translateY.value, [0, screenW * 0.6], [1, 0], Extrapolation.CLAMP),
  }));

  const paneStyles = [
    useMiniPaneStyle(offset, 0, stepSV),
    useMiniPaneStyle(offset, 1, stepSV),
    useMiniPaneStyle(offset, 2, stepSV),
  ];
  const paneRel = (k: number) => k + 3 * Math.round((carousel.spins - k) / 3) - carousel.spins;
  const onViewportLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    if (w > 0 && Math.abs(w - stepSV.value) > 0.5) {
      stepSV.value = w;
      offset.value = -spinsSV.value * w;
    }
  };

  // A radio has no album, but the station may carry its own image.
  const cover = song ? playbackCoverUrl(song, COVER.thumb) : undefined;
  // Dominant color from the cover art, if the setting is active; otherwise neutral surface.
  const miniColor = useSettings((s) => s.miniPlayerColorBackground);
  const marqueeTitles = useSettings((s) => s.marqueeTitles);
  // The palette is extracted from the SAME image the player uses (600px):
  // with different sizes the quantization picks different colors and the mini
  // ended up one color and the player screen another for the same song.
  const colorSource = song
    ? playbackCoverUrl(song, COVER.card)
    : undefined;
  const coverTint = useDominantColor(miniColor ? colorSource : undefined);
  const mode = useThemeMode();
  // A station with no logo: the color of its drawing.
  const drawn = cover ? undefined : stationOf(song);
  const dominant = drawn ? tintForMode(stationLook(drawn).body, mode) : coverTint;
  const bg = miniColor ? dominant : colors.surfaceHighlight;
  const blur = useBarBlur('miniPlayer');
  const pills = useSettings((s) => s.miniPlayerPills);
  const buttons = useSettings((s) => s.miniPlayerButtons);
  const showProgress = useSettings((s) => s.miniPlayerProgress);
  const connectedDac = useAudiophile((s) => s.connectedDac);
  const outputDeviceName = useAudiophile((s) => s.signalPath.outputDeviceName);
  const bitPerfectActive = useAudiophile((s) => s.signalPath.bitPerfectActive);
  const setSignalSheetOpen = useAudiophile((s) => s.setSignalSheetOpen);
  const route = useAudioRoute();
  // Not "unless the file is on the phone": see the player screen, which had the
  // same test in the same two places and the same hole under it.
  const favIds = useFavoriteIds(!!song && buttons === 'favorite');
  // A podcast episode's heart is the device's own, filed in SQLite.
  const podcastFav = usePodcastFavoriteIds(!!song?.podcastChannelId && buttons === 'favorite');

  if (!song) return null;

  // The central list wins when loaded; `song.starred` from the queue becomes
  // stale (only kept as backup for local files or while loading).
  const favorited = heartedSong(song, podcastFav, favIds);
  // The heart writes the device's own SQLite favorite for an episode.
  const podcastHeart = episodeHeart(song);
  /**
   * What holding the heart does: the app's playlist sheet, with this song
   *  (#286). The sheet is the one mounted in the root layout above this bar,
   *  so opening it is a store write and no navigation. A station's and an
   *  episode's id names no track a playlist can take (`canGoIntoPlaylist`),
   *  so those are handed nothing and their heart stays a tap, as it was.
   */
  const openPlaylistSheet = canGoIntoPlaylist(song)
    ? () => usePlaylistPicker.getState().open([song])
    : undefined;

  const hasRealDevice =
    !!connectedDac ||
    bitPerfectActive ||
    route?.kind === 'bluetooth' ||
    route?.kind === 'wired' ||
    route?.kind === 'car' ||
    route?.kind === 'airplay';
  const deviceName =
    connectedDac?.productName ||
    (outputDeviceName && outputDeviceName !== '—' ? outputDeviceName : '') ||
    route?.name ||
    t('Phone speaker');
  const deviceIcon: keyof typeof Icon.glyphMap = connectedDac
    ? 'hardware-chip-outline'
    : route?.kind === 'bluetooth'
      ? 'bluetooth'
      : route?.kind === 'wired'
        ? 'headset-outline'
        : route?.kind === 'car'
          ? 'car-outline'
          : route?.kind === 'airplay'
            ? 'tv-outline'
            : 'volume-medium-outline';

  return (
    <GestureDetector gesture={pan}>
      <Animated.View style={cardStyle}>
        {/* It stops growing on a wide screen. Across a tablet the title ends
            up alone on the left with the buttons a forearm away on the right,
            and nothing about a bar with three things in it needs 1280 points
            (#131). */}
        {/* The shadow sits outside the card, which clips its own contents. */}
        <View style={[styles.card, wide && styles.narrow, pills && { borderRadius: PILL_RADIUS, boxShadow: undefined }]}>
        <Pressable
          style={[styles.container, { backgroundColor: blur ? 'transparent' : bg }, pills && { borderRadius: PILL_RADIUS }]}
          onPress={() => pushOnce('/player')}
        >
          {blur ? <BarBlur tint={bg} alpha={0.55} /> : null}
          <View style={styles.carouselViewport} onLayout={onViewportLayout}>
            {paneStyles.map((paneStyle, k) => {
              const rel = paneRel(k);
              const paneSong = rel === 0 ? song : rel === 1 ? nextSong : prevSong;
              return (
                <Animated.View
                  key={k}
                  style={[styles.carouselPane, paneStyle]}
                  pointerEvents={rel === 0 ? 'auto' : 'none'}
                >
                  {paneSong ? (
                    <MiniTrackPane
                      song={paneSong}
                      isCurrent={rel === 0}
                      live={rel === 0 ? live : undefined}
                      active={active}
                      isPlaying={isPlaying}
                      marqueeTitles={marqueeTitles}
                      deviceIcon={deviceIcon}
                      deviceName={deviceName}
                    />
                  ) : null}
                </Animated.View>
              );
            })}
          </View>
      <Pressable
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel={t('Audio signal path')}
        onPress={(e) => {
          e.stopPropagation();
          setSignalSheetOpen(true);
        }}
        onLongPress={() => {
          haptic('light');
          pushOnce('/settings/usb-exclusive');
        }}
      >
        <Icon
          name={deviceIcon}
          size={20}
          color={hasRealDevice ? colors.accent : colors.textSecondary}
        />
      </Pressable>
      {buttons === 'favorite' ? (
        <FavoriteButton
          id={song.id}
          starred={favorited}
          podcast={podcastHeart}
          size={24}
          hold={openPlaylistSheet}
        />
      ) : null}
      {buttons === 'previousNext' ? (
        <Pressable
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel={t('Previous')}
          onPress={(e) => {
            e.stopPropagation();
            previous();
          }}
        >
          <Icon name="play-skip-back" size={24} color={colors.text} />
        </Pressable>
      ) : null}
      <Pressable
        hitSlop={12}
        accessibilityRole="button"
        accessibilityLabel={isPlaying ? t('Pause') : t('Play')}
        onPress={(e) => {
          e.stopPropagation();
          toggle();
        }}
        // Real stop: stops and clears queue, mini player, and notification.
        onLongPress={() => {
          haptic('medium');
          void usePlayerStore
            .getState()
            .stopAndClear()
            .then((undo) => {
              if (undo) {
                useToast.getState().show(t('Playback stopped'), { label: t('Undo'), run: undo });
              }
            });
        }}
      >
        {playGlyph.glyph === 'spinner' ? (
          <ActivityIndicator size="small" color={colors.text} style={styles.spinner} />
        ) : (
          <Icon
            name={playGlyph.glyph}
            size={28}
            color={colors.text}
          />
        )}
      </Pressable>
      {buttons === 'next' || buttons === 'previousNext' ? (
        <Pressable
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel={t('Next')}
          onPress={(e) => {
            e.stopPropagation();
            next();
          }}
        >
          <Icon name="play-skip-forward" size={24} color={colors.text} />
        </Pressable>
      ) : null}

          {showProgress ? <MiniProgress song={song} /> : null}
          {pills ? <View pointerEvents="none" style={styles.pillOutline} /> : null}
        </Pressable>
        </View>
      </Animated.View>
    </GestureDetector>
  );
}

const styles = themed((colors) => ({
  card: {
    marginHorizontal: spacing.sm,
    // lg with Round, a step down with Pointier.
    borderRadius: restyled(radius.lg, radius.md),
    boxShadow: '0px 6px 16px rgba(0, 0, 0, 0.3)',
  },
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.surfaceHighlight,
    padding: spacing.sm,
    // lg with Round, a step down with Pointier.
    borderRadius: restyled(radius.lg, radius.md),
    overflow: 'hidden',
  },
  pillOutline: {
    ...StyleSheet.absoluteFill,
    borderRadius: PILL_RADIUS,
    borderWidth: 0.5,
    borderColor: colors.highlight,
  },
  /** Centred and no wider than a wide screen wants it. */
  narrow: { maxWidth: CONTENT_MAX_WIDTH, width: '100%', alignSelf: 'center' },
  progressTrack: {
    position: 'absolute',
    // 14 in from both sides with Round; with Pointier it lines up with the
    // cover's own edges instead.
    left: restyled(14, spacing.sm),
    right: restyled(14, spacing.sm),
    bottom: 0,
    height: 2.5,
    borderRadius: radius.pill,
    backgroundColor: colors.highlight,
    overflow: 'hidden',
  },
  progressFill: { height: 2.5, borderRadius: radius.pill, backgroundColor: colors.text },
  spinner: { width: 28, height: 28 },
  carouselViewport: {
    flex: 1,
    height: 44,
    overflow: 'hidden',
  },
  carouselPane: {
    ...StyleSheet.absoluteFill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  info: {
    flex: 1,
  },
  title: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '600',
  },
  deviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 1,
  },
  deviceText: {
    flexShrink: 1,
    color: colors.accent,
    fontSize: fontSize.xs,
    fontWeight: '500',
  },
}));
