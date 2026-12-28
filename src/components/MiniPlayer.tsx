/**
 * Compact playback bar above the tab bar. Shows the current song and a
 * play/pause button; tapping it opens the player.
 */
import Icon from '@/components/Icon';
import { useEffect } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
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
import { usePlaying } from '@/store/jam';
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

// Gesture thresholds: a share of the width to change track, a fixed distance
// downwards to dismiss. Measured while rendering rather than when this file was
// first imported, so turning the phone does not leave the thresholds — and the
// distance the card is thrown to get off screen — describing the other one (#131).
const SWIPE_SHARE = 0.25;
const DISMISS_Y = 80;
/** How far up the finger goes before the player starts coming up after it. */
const REVEAL_START = 12;
/** Past this share of the screen, letting go finishes opening it. */
const REVEAL_COMMIT = 0.2;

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
  // A radio saying what it plays says it here too: down here there is only room
  // for the track and whoever is playing it, so the station stays in the player.
  const live = useLiveInfo(song);
  const isPlaying = usePlaying();
  const playGlyph = usePlayGlyph();
  const toggle = usePlayerStore((s) => s.toggle);
  const next = usePlayerStore((s) => s.next);
  const previous = usePlayerStore((s) => s.previous);
  const reset = usePlayerStore((s) => s.reset);
  const t = useT();

  // Mini-player gestures: swipe left → next, swipe right → previous (same as
  // the player carousel), swipe down → dismiss (stop and clear), swipe up →
  // open the player. The pan is locked to the dominant axis to prevent
  // diagonal movement.
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  // 1 = next (slides out to the left), -1 = previous, 0 = not a track swap.
  const trackDir = useSharedValue(0);
  const switching = useSharedValue(false);
  // The exit animation was cancelled (a new touch, or the song arriving early).
  // Drop the lock so the next swipe still works; do not spring over a finger.
  const releaseTrackSwitch = () => {
    switching.value = false;
    if (trackDir.value !== 0) trackDir.value = 0;
  };
  const commitTrackSwipe = (dir: number) => {
    const st = usePlayerStore.getState();
    const beforeId = st.queue[st.index]?.id;
    const beforeIndex = st.index;
    const positionBefore = st.positionSec;
    const repeat = st.repeat;
    if (dir > 0) next();
    else previous();
    const after = usePlayerStore.getState();
    const idNow = after.queue[after.index]?.id;
    // Restarting the current song, or a next that the queue will not take,
    // never changes `song.id`, so the enter spring below would not run.
    const restarted =
      dir < 0 &&
      idNow === beforeId &&
      after.index === beforeIndex &&
      positionBefore > 3 &&
      after.positionSec === 0;
    const nextWasNoop =
      dir > 0 &&
      idNow === beforeId &&
      after.index === beforeIndex &&
      (repeat === 'one' ||
        st.queue.length <= 1 ||
        (repeat !== 'all' && beforeIndex >= st.queue.length - 1));
    if (restarted || nextWasNoop) {
      trackDir.value = 0;
      switching.value = false;
      translateX.value = withSpring(0, { damping: 24, stiffness: 280, mass: 0.9 });
      return;
    }
    // History restore swaps the song before `previous()` returns. The effect
    // glides that one in. `loadIndex` is the other path: the id changes only
    // after the awaits, and if it never does the card must come back.
    if (idNow !== beforeId) return;
    setTimeout(() => {
      const now = usePlayerStore.getState();
      if (now.queue[now.index]?.id === beforeId && trackDir.value !== 0) {
        trackDir.value = 0;
        switching.value = false;
        translateX.value = withSpring(0, { damping: 24, stiffness: 280, mass: 0.9 });
      }
    }, 1200);
  };
  // Pulled up, the player comes with the finger (see `playerReveal`): it is
  // opened with no animation and `revealOffset` places it.
  const revealing = useSharedValue(false);
  const startReveal = () => pushOnce('/player?reveal=1');
  // Down at the bottom, out of sight: it is let go of (`revealOffset` back to
  // -1) by the player as it unmounts, or it would flash back up for a frame.
  const cancelReveal = () => {
    if (playerOnTop.current) router.back();
    else revealOffset.value = -1;
  };
  const pan = Gesture.Pan()
    .minDistance(10)
    .onUpdate((e) => {
      // Once the player is coming up, the pull is only ever vertical.
      if (revealing.value) {
        revealOffset.value = Math.min(screenH, Math.max(0, screenH + e.translationY + REVEAL_START));
        return;
      }
      if (Math.abs(e.translationX) > Math.abs(e.translationY)) {
        translateX.value = e.translationX;
        translateY.value = 0;
      } else if (e.translationY >= 0) {
        translateY.value = e.translationY;
        translateX.value = 0;
      } else {
        translateX.value = 0;
        translateY.value = 0;
        if (e.translationY < -REVEAL_START) {
          revealing.value = true;
          revealOffset.value = screenH;
          scheduleOnRN(startReveal);
        }
      }
    })
    .onEnd((e) => {
      const horizontal = !revealing.value && Math.abs(e.translationX) > Math.abs(e.translationY);
      if (horizontal) {
        const swipeX = screenW * SWIPE_SHARE;
        const slideDist = Math.min(screenW * 0.45, 180);
        const isNext = e.translationX < -swipeX || e.velocityX < -800;
        const isPrev = !isNext && (e.translationX > swipeX || e.velocityX > 800);
        if ((isNext || isPrev) && !switching.value) {
          switching.value = true;
          trackDir.value = isNext ? 1 : -1;
          translateX.value = withTiming(
            isNext ? -slideDist : slideDist,
            { duration: 150, easing: Easing.out(Easing.cubic) },
            (finished) => {
              if (finished) scheduleOnRN(commitTrackSwipe, isNext ? 1 : -1);
              else scheduleOnRN(releaseTrackSwitch);
            },
          );
        } else if (!switching.value) {
          translateX.value = withSpring(0, { damping: 24, stiffness: 280, mass: 0.9 });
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
        translateX.value = withSpring(0, { damping: 20, stiffness: 200 });
        translateY.value = withSpring(0, { damping: 20, stiffness: 200 });
      }
    })
    // A pull that was cut off (the system took the touch) still ends somewhere:
    // opened, since the player is already up on the screen.
    .onFinalize(() => {
      if (!revealing.value) return;
      revealing.value = false;
      revealOffset.value = withTiming(0, { duration: motion.duration.move }, () => {
        revealOffset.value = -1;
      });
    });
  // The entire card only moves (and fades) when dismissed downward.
  const cardStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
    opacity: interpolate(translateY.value, [0, screenW * 0.6], [1, 0], Extrapolation.CLAMP),
  }));
  // On horizontal swipe the bar stays fixed: only the song details slide/fade,
  // to read as "changing track", not as dismissing.
  const detailsStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
    opacity: interpolate(Math.abs(translateX.value), [0, screenW * 0.5], [1, 0.15], Extrapolation.CLAMP),
  }));

  // A track change that this swipe started glides in from the other side.
  // Anything else (a button, the notification, the queue) still snaps home.
  useEffect(() => {
    if (trackDir.value === 0) {
      translateX.value = 0;
      translateY.value = 0;
      return;
    }
    const dist = Math.min(screenW * 0.45, 180);
    translateX.value = trackDir.value * dist * 0.7;
    trackDir.value = 0;
    switching.value = false;
    translateX.value = withSpring(0, { damping: 24, stiffness: 260, mass: 0.9 });
    translateY.value = 0;
  }, [song?.id, translateX, translateY, trackDir, switching, screenW]);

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

  const titleText = live?.title ?? song.title;
  const artistText = live?.artist ?? song.artist;
  const lineOneText = artistText ? `${titleText} • ${artistText}` : titleText;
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
  const deviceIcon = connectedDac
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
      <Animated.View style={[styles.details, detailsStyle]}>
        <Cover uri={cover} size={44} autoplay={active} station={stationOf(song)} />
        <View style={styles.info}>
          <MarqueeText
            text={lineOneText}
            style={styles.title}
            enabled={marqueeTitles}
            active={isPlaying}
          />
          <View style={styles.deviceRow}>
            <Icon name={deviceIcon} size={12} color={colors.accent} />
            <Text style={styles.deviceText} numberOfLines={1}>
              {deviceName}
            </Text>
          </View>
        </View>
      </Animated.View>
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
  details: {
    flex: 1,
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
