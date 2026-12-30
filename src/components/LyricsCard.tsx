/**
 * Spotify/Apple Music style lyrics for the player: card below the controls
 * with the cover's dominant color. Inside, karaoke with auto-scroll if the
 * lyrics are synced (tapping a line seeks to that point) and animated focus on
 * the current line (the rest are dimmed). Button to expand to full screen
 * (/lyrics). If the song has no lyrics, nothing is rendered.
 */
import Icon from '@/components/Icon';
import { LinearGradient } from 'expo-linear-gradient';
import * as Font from 'expo-font';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
  type TextStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  scrollTo,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedStyle,
  useScrollViewOffset,
  useSharedValue,
  type SharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import { COVER, songCoverUrl, type Song } from '@/api/data';
import { useCoverRadius } from '@/components/Cover';
import { KaraokeWords } from '@/components/KaraokeWords';
import { type LyricLine, type LyricVoice, type LyricWord } from '@/api/subsonic';
import { useDominantColor } from '@/hooks/useDominantColor';
import { useJapaneseRomaji } from '@/hooks/useJapaneseRomaji';
import { useLyrics } from '@/hooks/useLyrics';
import { usePositionClock } from '@/hooks/usePositionClock';
import { useT } from '@/i18n';
import { haptic } from '@/lib/haptics';
import {
  LYRICS_ACTIVE_SCALE_DELTA,
  LYRICS_SCROLL_SPRING,
  lyricBlurRadius,
  WORD_SWEEP_LEAD_MS,
} from '@/lib/lyricMotion';
import { hasDuetVoices } from '@/lib/lyricWords';
import { lyricsShareText } from '@/lib/lyricShare';
import { clamp01, hasGapAfter, hasIntroGap, lineEndMs } from '@/lib/lyricSweep';
import { pushOnce } from '@/lib/pushOnce';
import { currentSong, usePlayerStore } from '@/store/player';
import {
  LYRICS_SIZE_POINTS,
  APP_FONT_FAMILY,
  type LyricsAlign,
  type LyricsSize,
  type LyricsWeight,
  useSettings,
} from '@/store/settings';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';
import { motion } from '@/theme/motion';

/** No lines picked: one shared empty set, so "nothing" is always the same value. */
const NO_LINES: ReadonlySet<number> = new Set();

/** Single live synced lyric line for Full-bleed Now Playing hero mode. */
export function SingleSyncedLyricLine({ song, color }: { song: Song; color?: string }) {
  const { data } = useLyrics(song);
  const lines = data?.synced ? data.lines : undefined;
  const currentIdx = usePlayerStore((s) => {
    if (!lines || lines.length === 0) return -1;
    const posMs = s.positionSec * 1000 + 250;
    let at = -1;
    for (let i = 0; i < lines.length && (lines[i].start ?? 0) <= posMs; i++) at = i;
    return at;
  });

  if (!lines || currentIdx < 0) return null;
  const text = lines[currentIdx]?.value?.trim();
  if (!text) return null;

  return (
    <Text
      style={[styles.singleLyric, color ? { color } : null]}
      numberOfLines={2}
    >
      {text}
    </Text>
  );
}

export function LyricsCard() {
  const t = useT();
  const song = usePlayerStore(currentSong);
  const { data } = useLyrics(song ?? undefined);
  // Same setting as the full screen; without color, neutral gray (surface)
  // so the card still stands out from the player background.
  // Its own setting (no blurred-cover option): `bg` doubles as the solid
  // `fadeColor` the synced lyrics fade into, which an image can't provide.
  const tinted = useSettings((s) => s.lyricsCardBackground) !== 'none';
  const dominant = useDominantColor(
    // Without color the palette is not extracted (same savings the player does).
    tinted ? song ? songCoverUrl(song, COVER.card) : undefined : undefined,
  );
  const bg = tinted ? dominant : colors.surface;
  const lineStyle = useLyricsLineStyle();
  const align = useSettings((s) => s.lyricsAlign);
  const centered = align === 'center';
  const showJapaneseRomaji = useSettings((s) => s.showJapaneseRomaji);

  if (!data || !song) return null;

  const handleShare = () => {
    const allIndices = data.lines.map((_, i) => i);
    const message = lyricsShareText(data.lines, allIndices, song.title, song.artist);
    if (!message) return;
    void Share.share({ message });
  };

  return (
    <View style={[styles.card, { backgroundColor: bg }]}>
      <View style={styles.cardHeader}>
        <Text style={styles.title}>{t('Lyrics')}</Text>
        <View style={styles.cardActions}>
          <Pressable
            style={({ pressed }) => [styles.cardIconBtn, pressed && { opacity: 0.7 }]}
            accessibilityRole="button"
            accessibilityLabel={t('Share')}
            hitSlop={8}
            onPress={handleShare}
          >
            <Icon name="share-outline" size={16} color={colors.text} />
          </Pressable>
          <Pressable
            style={({ pressed }) => [styles.cardIconBtn, pressed && { opacity: 0.7 }]}
            accessibilityRole="button"
            accessibilityLabel={t('Lyrics')}
            hitSlop={8}
            onPress={() => pushOnce('/lyrics')}
          >
            <Icon name="expand-outline" size={16} color={colors.text} />
          </Pressable>
        </View>
      </View>
      <View style={styles.body}>
        {data.synced ? (
          <SyncedLyricsView key={song.id} songId={song.id} lines={data.lines} nested fadeColor={bg} />
        ) : (
          <ScrollView
            key={song.id}
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
            contentContainerStyle={[styles.content, centered && styles.contentCentered]}
          >
            <PlainLyricsLines
              songId={song.id}
              lines={data.lines}
              lineStyle={lineStyle}
              align={align}
              showJapaneseRomaji={showJapaneseRomaji}
            />
          </ScrollView>
        )}
      </View>
    </View>
  );
}

/**
 * Lyrics in place of the cover art ("Lyrics on the cover" setting): occupies
 * the same box as the player cover. Same karaoke as the card, with a button
 * in the corner to go back to the cover. Shows a spinner while fetching and
 * an empty message if no lyrics are available.
 */
export function CoverLyrics({ size, onClose }: { size: number; onClose: () => void }) {
  const t = useT();
  const corner = useCoverRadius(size);
  const song = usePlayerStore(currentSong);
  const { data, isLoading } = useLyrics(song ?? undefined);
  const lineStyle = useLyricsLineStyle();
  const align = useSettings((s) => s.lyricsAlign);
  const centered = align === 'center';
  const showJapaneseRomaji = useSettings((s) => s.showJapaneseRomaji);

  return (
    // Transparent background: the lyrics go directly over the player background
    // (the cover is hidden while showing).
    <View style={[styles.coverBox, { width: size, height: size, borderRadius: corner }]}>
      <View style={styles.coverBody}>
        {isLoading ? (
          <View style={styles.coverStatus}>
            <ActivityIndicator color={colors.text} />
          </View>
        ) : data?.synced ? (
          <SyncedLyricsView key={song?.id ?? 'none'} songId={song?.id} lines={data.lines} nested />
        ) : data ? (
          <ScrollView
            key={song?.id ?? 'none'}
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
            contentContainerStyle={[styles.content, centered && styles.contentCentered]}
          >
            <PlainLyricsLines
              songId={song?.id}
              lines={data.lines}
              lineStyle={lineStyle}
              align={align}
              showJapaneseRomaji={showJapaneseRomaji}
            />
          </ScrollView>
        ) : (
          <View style={styles.coverStatus}>
            <Text style={styles.coverEmpty}>{t('No lyrics available for this song.')}</Text>
          </View>
        )}
      </View>
      <Pressable
        style={({ pressed }) => [styles.expand, pressed && { opacity: 0.7 }]}
        accessibilityRole="button"
        accessibilityLabel={t('Show cover')}
        hitSlop={8}
        onPress={onClose}
      >
        <Icon name="image-outline" size={16} color={colors.onInverse} />
      </Pressable>
    </View>
  );
}

/** Renders plain (unsynced) lines with duet alignment, backing size, translation, and Romaji. */
function PlainLyricsLines({
  songId,
  lines,
  lineStyle,
  align,
  showJapaneseRomaji,
}: {
  songId?: string;
  lines: LyricLine[];
  lineStyle: ReturnType<typeof useLyricsLineStyle>;
  align: LyricsAlign;
  showJapaneseRomaji: boolean;
}) {
  const hasDuet = useMemo(() => hasDuetVoices(lines), [lines]);
  const romajiByIndex = useJapaneseRomaji(songId, lines, showJapaneseRomaji);
  const needsPerLine =
    showJapaneseRomaji || hasDuet || lines.some((l) => l.isBacking || l.translation);

  if (!needsPerLine) {
    return <Text style={lineStyle}>{lines.map((l) => l.value).join('\n')}</Text>;
  }

  const flattened = StyleSheet.flatten(lineStyle) as TextStyle;
  const backingFontSize = flattened.fontSize ? Math.round(flattened.fontSize * 0.82) : undefined;
  const backingLineHeight = flattened.lineHeight
    ? Math.round(flattened.lineHeight * 0.82)
    : undefined;

  return (
    <>
      {lines.map((l, idx) => {
        const lineAlign: LyricsAlign =
          hasDuet && l.voice === 'v2' ? 'right' : hasDuet && l.voice === 'v1' ? 'left' : align;
        const romaji = showJapaneseRomaji && !l.translation ? romajiByIndex[idx] : undefined;
        const subText = l.translation || romaji;
        return (
          <View key={idx}>
            <Text
              style={[
                lineStyle,
                lineAlign === 'left' && lyricsStyles.leftAligned,
                lineAlign === 'center' && lyricsStyles.centered,
                lineAlign === 'right' && lyricsStyles.rightAligned,
                l.isBacking && {
                  opacity: 0.72,
                  ...(backingFontSize ? { fontSize: backingFontSize } : {}),
                  ...(backingLineHeight ? { lineHeight: backingLineHeight } : {}),
                },
              ]}
            >
              {l.value || ' '}
            </Text>
            {subText ? (
              <Text
                style={[
                  styles.translationLine,
                  lineAlign === 'center' && lyricsStyles.centered,
                  lineAlign === 'right' && lyricsStyles.rightAligned,
                  l.isBacking && styles.backingTranslation,
                ]}
              >
                {subText}
              </Text>
            ) : null}
          </View>
        );
      })}
    </>
  );
}

interface SyncedScrollProps {
  lines: LyricLine[];
  nested?: boolean;
  large?: boolean;
  anchor: number;
  centered: boolean;
  hasDuet: boolean;
  fadingEdge?: number;
  current: number;
  viewH: number;
  placed: number;
  picking: boolean;
  offsets: MutableRefObject<{ y: number; h: number }[]>;
  userScroll: MutableRefObject<boolean>;
  placedFor: MutableRefObject<number>;
  resumeTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  scrollYRef: MutableRefObject<number>;
  scrollVersion: number;
  onLayoutHeight: (h: number) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  lineGestures: ReturnType<typeof Gesture.Exclusive>;
  children: ReactNode;
}

/**
 * Android scroll host: plain native `ScrollView` with OverScroller 120Hz
 * `scrollTo({ y, animated: true })`. Eliminates Reanimated `useScrollViewOffset`
 * + `useAnimatedReaction` -> `scrollTo(..., false)` feedback loops and skips
 * `fadingEdgeLength` offscreen `saveLayer` overhead.
 */
function AndroidSyncedScroll({
  lines,
  nested,
  large,
  anchor,
  centered,
  hasDuet,
  current,
  viewH,
  placed,
  picking,
  offsets,
  userScroll,
  placedFor,
  resumeTimer,
  scrollYRef,
  scrollVersion,
  onLayoutHeight,
  onDragStart,
  onDragEnd,
  lineGestures,
  children,
}: SyncedScrollProps) {
  const scrollRef = useRef<ScrollView>(null);

  useEffect(() => {
    scrollYRef.current = 0;
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [lines, scrollYRef]);

  useEffect(() => {
    if (scrollVersion === 0) return;
    if (current < 0 || viewH === 0 || userScroll.current) return;
    const m = offsets.current[current];
    if (m === undefined) return;
    const dest = Math.max(0, m.y - viewH * anchor);
    placedFor.current = current;
    scrollRef.current?.scrollTo({ y: dest, animated: true });
  }, [current, viewH, anchor, placed, scrollVersion, offsets, userScroll, placedFor]);

  return (
    <GestureDetector gesture={lineGestures}>
      <ScrollView
        ref={scrollRef}
        nestedScrollEnabled={nested}
        scrollEventThrottle={32}
        onLayout={(e) => onLayoutHeight(e.nativeEvent.layout.height)}
        onScroll={(e) => {
          scrollYRef.current = e.nativeEvent.contentOffset.y;
        }}
        onScrollBeginDrag={() => {
          userScroll.current = true;
          if (resumeTimer.current) clearTimeout(resumeTimer.current);
          onDragStart();
        }}
        onScrollEndDrag={() => {
          if (picking) return;
          onDragEnd();
        }}
        onMomentumScrollEnd={() => {
          if (picking || !userScroll.current) return;
          onDragEnd();
        }}
        contentContainerStyle={[
          styles.content,
          (centered || hasDuet) && styles.contentCentered,
          large && viewH > 0 ? { paddingTop: viewH * anchor, paddingBottom: viewH * (1 - anchor) } : null,
        ]}
        showsVerticalScrollIndicator={false}
      >
        {children}
      </ScrollView>
    </GestureDetector>
  );
}

/**
 * Non-Android scroll host: preserves the Reanimated UI-thread spring scroll
 * driver on iOS where it avoids rubber-band contention.
 */
function DefaultSyncedScroll({
  lines,
  nested,
  large,
  anchor,
  centered,
  hasDuet,
  fadingEdge,
  current,
  viewH,
  placed,
  picking,
  offsets,
  userScroll,
  placedFor,
  resumeTimer,
  scrollYRef,
  scrollVersion,
  onLayoutHeight,
  onDragStart,
  onDragEnd,
  lineGestures,
  children,
}: SyncedScrollProps) {
  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const liveY = useScrollViewOffset(scrollRef);
  const targetY = useSharedValue(0);
  const isDragging = useSharedValue(false);

  useAnimatedReaction(
    () => liveY.value,
    (y) => {
      scrollYRef.current = y;
    },
  );

  useEffect(() => {
    isDragging.value = false;
    cancelAnimation(targetY);
    targetY.value = 0;
    scrollYRef.current = 0;
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [lines, targetY, scrollRef, isDragging, scrollYRef]);

  useAnimatedReaction(
    () => targetY.value,
    (y, prev) => {
      if (!isDragging.value && prev !== null && y !== prev) {
        scrollTo(scrollRef, 0, y, false);
      }
    },
  );

  useEffect(() => {
    if (scrollVersion === 0) return;
    if (current < 0 || viewH === 0 || userScroll.current) return;
    const m = offsets.current[current];
    if (m === undefined) return;
    const dest = Math.max(0, m.y - viewH * anchor);
    isDragging.value = false;
    cancelAnimation(targetY);
    placedFor.current = current;
    targetY.value = liveY.value;
    targetY.value = withSpring(dest, {
      ...LYRICS_SCROLL_SPRING,
      reduceMotion: motion.reduceMotion.essential,
    });
  }, [current, viewH, anchor, targetY, liveY, placed, scrollVersion, offsets, userScroll, placedFor, isDragging]);

  return (
    <GestureDetector gesture={lineGestures}>
      <Animated.ScrollView
        ref={scrollRef}
        nestedScrollEnabled={nested}
        fadingEdgeLength={fadingEdge ? { start: fadingEdge, end: 0 } : undefined}
        onLayout={(e) => onLayoutHeight(e.nativeEvent.layout.height)}
        onScrollBeginDrag={() => {
          isDragging.value = true;
          userScroll.current = true;
          cancelAnimation(targetY);
          if (resumeTimer.current) clearTimeout(resumeTimer.current);
          onDragStart();
        }}
        onScrollEndDrag={() => {
          if (picking) return;
          onDragEnd();
        }}
        onMomentumScrollEnd={() => {
          if (picking || !userScroll.current) return;
          onDragEnd();
        }}
        contentContainerStyle={[
          styles.content,
          (centered || hasDuet) && styles.contentCentered,
          large && viewH > 0 ? { paddingTop: viewH * anchor, paddingBottom: viewH * (1 - anchor) } : null,
        ]}
        showsVerticalScrollIndicator={false}
      >
        {children}
      </Animated.ScrollView>
    </GestureDetector>
  );
}

/**
 * Reusable karaoke list (card and full screen): the current line lights up
 * and grows a little, the rest are dimmed. Auto-scroll keeps the
 * focus above; manual scroll pauses it for a few seconds. Tapping a line
 * seeks to that point in the song.
 */
export function SyncedLyricsView({
  songId,
  lines,
  large,
  nested,
  fadeColor,
  fadingEdge,
}: {
  songId?: string;
  lines: LyricLine[];
  /** Large typography (full screen). */
  large?: boolean;
  /** Inside another scroll (the player card). */
  nested?: boolean;
  /** Color to which the top/bottom edges fade (the background). */
  fadeColor?: string;
  /** Height the top edge itself fades out over, whatever is behind. Non-Android only. */
  fadingEdge?: number;
}) {
  const isAndroid = Platform.OS === 'android';
  // The line, not the position: the position moves twice a second and the
  // line every few, and only a new line has anything to redraw.
  const wordTimed = useMemo(
    () => lines.some((line) => line.words && line.words.length > 0),
    [lines],
  );
  const lead = wordTimed ? WORD_SWEEP_LEAD_MS : 250;
  const tickCurrent = usePlayerStore((s) => {
    const posMs = s.positionSec * 1000 + lead;
    let at = -1;
    for (let i = 0; i < lines.length && (lines[i].start ?? 0) <= posMs; i++) at = i;
    return at;
  });
  const seekTo = usePlayerStore((s) => s.seekTo);
  const t = useT();
  const gapClock = usePositionClock();
  const [liveCurrent, setLiveCurrent] = useState(-1);
  const [optimisticIndex, setOptimisticIndex] = useState<number | null>(null);
  const startsRef = useSharedValue<number[]>([]);
  const offsets = useRef<{ y: number; h: number }[]>([]);
  const userScroll = useRef(false);
  const scrollYRef = useRef(0);
  const resumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optimisticTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [viewH, setViewH] = useState(0);
  const [browsing, setBrowsing] = useState(false);
  const placedFor = useRef(-1);
  const [placed, setPlaced] = useState(0);
  const [scrollVersion, setScrollVersion] = useState(0);
  const currentRef = useRef(-1);

  useEffect(() => {
    startsRef.value = lines.map((line) => line.start ?? 0);
    offsets.current = [];
    placedFor.current = -1;
    userScroll.current = false;
    if (optimisticTimer.current) {
      clearTimeout(optimisticTimer.current);
      optimisticTimer.current = null;
    }
    setOptimisticIndex(null);
    setLiveCurrent(-1);
    setScrollVersion((v) => v + 1);
  }, [lines, startsRef]);

  useAnimatedReaction(
    () => {
      const posMs = gapClock.value + lead;
      const starts = startsRef.value;
      let at = -1;
      for (let i = 0; i < starts.length && starts[i] <= posMs; i++) at = i;
      return at;
    },
    (at, prev) => {
      if (at !== prev) scheduleOnRN(setLiveCurrent, at);
    },
  );

  const current =
    optimisticIndex !== null ? optimisticIndex : liveCurrent >= 0 ? liveCurrent : tickCurrent;
  currentRef.current = current;

  const anchor = large ? 0.42 : 0.3;
  const size = useSettings((s) => s.lyricsSize);
  const weight = useSettings((s) => s.lyricsWeight);
  const align = useSettings((s) => s.lyricsAlign);
  const centered = align === 'center';
  const blurInactiveLyrics = useSettings((s) => s.blurInactiveLyrics);
  const showJapaneseRomaji = useSettings((s) => s.showJapaneseRomaji);
  // Per-row GPU blur (`filter: [{ blur }]`) creates expensive offscreen RenderEffects
  // on Android and tanks frame pacing; keep live blur strictly off on Android.
  const blurEnabled = !isAndroid && blurInactiveLyrics && !browsing;

  const hasDuet = useMemo(() => hasDuetVoices(lines), [lines]);
  const romajiByIndex = useJapaneseRomaji(songId, lines, showJapaneseRomaji);

  const onMeasure = useCallback((index: number, y: number, h: number) => {
    const previous = offsets.current[index];
    offsets.current[index] = { y, h };
    const changed = previous === undefined || previous.y !== y || previous.h !== h;
    if (index === currentRef.current && (placedFor.current !== index || changed)) {
      setPlaced((n) => n + 1);
    }
  }, []);

  const scheduleAutoScrollResume = useCallback(() => {
    if (resumeTimer.current) clearTimeout(resumeTimer.current);
    resumeTimer.current = setTimeout(() => {
      userScroll.current = false;
      if (!isAndroid) setBrowsing(false);
      setPlaced((n) => n + 1);
    }, 3000);
  }, [isAndroid]);

  const onDragStart = useCallback(() => {
    if (!isAndroid) setBrowsing(true);
  }, [isAndroid]);

  const onLineTap = useCallback(
    (lineIndex: number, sec: number) => {
      if (resumeTimer.current) clearTimeout(resumeTimer.current);
      if (optimisticTimer.current) clearTimeout(optimisticTimer.current);
      userScroll.current = false;
      if (!isAndroid) setBrowsing(false);
      // Immediate optimistic highlight + scroll response without waiting for JS heartbeat.
      setOptimisticIndex(lineIndex);
      setLiveCurrent(lineIndex);
      optimisticTimer.current = setTimeout(() => {
        setOptimisticIndex(null);
      }, 800);
      seekTo(sec);
    },
    [seekTo, isAndroid],
  );

  const lineAt = useCallback(
    (yInView: number) => {
      const contentY = yInView + scrollYRef.current;
      for (let i = 0; i < lines.length; i++) {
        const m = offsets.current[i];
        if (m && contentY >= m.y && contentY < m.y + m.h) return i;
      }
      return -1;
    },
    [lines],
  );

  // ── Picking lines to share (#315) ──────────────────────────────────────────
  const pickable = !!large;
  const [picked, setPicked] = useState<ReadonlySet<number>>(NO_LINES);
  const picking = picked.size > 0;
  const stopPicking = useCallback(() => {
    setPicked(NO_LINES);
    userScroll.current = false;
    if (!isAndroid) setBrowsing(false);
  }, [isAndroid]);
  useEffect(() => stopPicking(), [lines, stopPicking]);
  const startPicking = useCallback(
    (yInView: number) => {
      const i = lineAt(yInView);
      if (i < 0 || !lines[i].value.trim()) return;
      haptic('medium');
      if (resumeTimer.current) clearTimeout(resumeTimer.current);
      userScroll.current = true;
      if (!isAndroid) setBrowsing(true);
      setPicked(new Set([i]));
    },
    [lineAt, lines, isAndroid],
  );
  const togglePicked = useCallback(
    (i: number) => {
      if (!lines[i].value.trim()) return;
      const next = new Set(picked);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      if (next.size === 0) stopPicking();
      else setPicked(next);
    },
    [lines, picked, stopPicking],
  );
  useEffect(() => {
    if (!picking) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      stopPicking();
      return true;
    });
    return () => sub.remove();
  }, [picking, stopPicking]);
  const sharePicked = useCallback(() => {
    const song = currentSong(usePlayerStore.getState());
    const message = lyricsShareText(lines, picked, song?.title, song?.artist);
    stopPicking();
    void Share.share({ message }).catch(() => {});
  }, [lines, picked, stopPicking]);

  const handleTap = useCallback(
    (yInView: number) => {
      const i = lineAt(yInView);
      if (i < 0) return;
      if (picking) togglePicked(i);
      else if (lines[i].start !== undefined) onLineTap(i, lines[i].start! / 1000);
    },
    [lineAt, lines, onLineTap, picking, togglePicked],
  );

  const tapGesture = Gesture.Tap()
    .maxDuration(300)
    .onEnd((e) => {
      scheduleOnRN(handleTap, e.y);
    });
  const holdGesture = Gesture.LongPress()
    .enabled(pickable)
    .minDuration(450)
    .onStart((e) => {
      scheduleOnRN(startPicking, e.y);
    });
  const lineGestures = Gesture.Exclusive(holdGesture, tapGesture);

  useEffect(
    () => () => {
      if (resumeTimer.current) clearTimeout(resumeTimer.current);
      if (optimisticTimer.current) clearTimeout(optimisticTimer.current);
    },
    [],
  );

  const fadeH = large ? 56 : 36;
  const ScrollHost = isAndroid ? AndroidSyncedScroll : DefaultSyncedScroll;

  return (
    <View style={styles.wrap}>
      <ScrollHost
        lines={lines}
        nested={nested}
        large={large}
        anchor={anchor}
        centered={centered}
        hasDuet={hasDuet}
        fadingEdge={isAndroid ? undefined : fadingEdge}
        current={current}
        viewH={viewH}
        placed={placed}
        picking={picking}
        offsets={offsets}
        userScroll={userScroll}
        placedFor={placedFor}
        resumeTimer={resumeTimer}
        scrollYRef={scrollYRef}
        scrollVersion={scrollVersion}
        onLayoutHeight={setViewH}
        onDragStart={onDragStart}
        onDragEnd={scheduleAutoScrollResume}
        lineGestures={lineGestures}
      >
        {hasIntroGap(lines) && (lines[0].start ?? 0) > 0 ? (
          <GapDots start={0} end={lines[0].start ?? 0} pos={gapClock} large={large} />
        ) : null}
        {lines.map((line, i) => {
          const gap = hasGapAfter(lines, i) ? gapBounds(lines, i) : null;
          const rowAlign: LyricsAlign =
            hasDuet && line.voice === 'v2'
              ? 'right'
              : hasDuet && line.voice === 'v1'
                ? 'left'
                : align;
          return (
            // Fragment, not a View: LyricRow's own onLayout must report `y`
            // relative to the scroll content. A wrapper would reset every row
            // to y≈0 and both auto-scroll and tap-to-seek would aim at the top.
            <Fragment key={i}>
              <LyricRow
                index={i}
                text={line.value.trim() || '♪'}
                translation={line.translation}
                romaji={romajiByIndex[i]}
                words={line.words}
                active={i === current}
                past={current >= 0 && i < current}
                blurRadius={isAndroid ? 0 : lyricBlurRadius(i, current, blurEnabled)}
                large={large}
                size={size}
                weight={weight}
                centered={rowAlign === 'center'}
                align={rowAlign}
                voice={line.voice}
                isBacking={line.isBacking}
                onMeasure={onMeasure}
                selected={picked.has(i)}
              />
              {gap ? <GapDots start={gap.start} end={gap.end} pos={gapClock} large={large} /> : null}
            </Fragment>
          );
        })}
      </ScrollHost>
      {fadeColor ? (
        <>
          <LinearGradient
            pointerEvents="none"
            colors={[fadeColor, `${fadeColor}00`]}
            style={[styles.fade, { top: 0, height: fadeH }]}
          />
          <LinearGradient
            pointerEvents="none"
            colors={[`${fadeColor}00`, fadeColor]}
            style={[styles.fade, { bottom: 0, height: fadeH }]}
          />
        </>
      ) : null}
      {/* After the fades, so the bottom one does not wash over it. */}
      {picking ? (
        <View style={styles.shareBar}>
          <Text style={styles.shareCount}>{t('{n} selected', { n: picked.size })}</Text>
          <Pressable
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('Cancel')}
            onPress={stopPicking}
          >
            <Icon name="close" size={24} color={colors.textSecondary} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            style={({ pressed }) => [styles.shareButton, pressed && { opacity: 0.7 }]}
            onPress={sharePicked}
          >
            <Text style={styles.shareButtonText}>{t('Share')}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

interface LyricRowProps {
  index: number;
  text: string;
  translation?: string;
  romaji?: string;
  words?: LyricWord[];
  active: boolean;
  /** Lines before the current one: same colour as active, slightly dimmer. */
  past: boolean;
  /** Depth blur on non-Android platforms; always 0 on Android. */
  blurRadius: number;
  large?: boolean;
  size: LyricsSize;
  weight: LyricsWeight;
  centered: boolean;
  align?: LyricsAlign;
  voice?: LyricVoice;
  isBacking?: boolean;
  onMeasure: (index: number, y: number, h: number) => void;
  /** Picked to be shared (#315). */
  selected?: boolean;
}

function areLyricRowPropsEqual(prev: LyricRowProps, next: LyricRowProps): boolean {
  return (
    prev.index === next.index &&
    prev.text === next.text &&
    prev.translation === next.translation &&
    prev.romaji === next.romaji &&
    prev.words === next.words &&
    prev.active === next.active &&
    prev.past === next.past &&
    prev.blurRadius === next.blurRadius &&
    prev.large === next.large &&
    prev.size === next.size &&
    prev.weight === next.weight &&
    prev.centered === next.centered &&
    prev.align === next.align &&
    prev.voice === next.voice &&
    prev.isBacking === next.isBacking &&
    prev.selected === next.selected &&
    prev.onMeasure === next.onMeasure
  );
}

/** A lyric line with animated focus (strictly memoized so jumps re-render only 2 rows). */
function LyricRowInner({
  index,
  text,
  translation,
  romaji,
  words,
  active,
  past,
  blurRadius,
  large,
  size,
  weight,
  centered,
  align,
  isBacking = false,
  onMeasure,
  selected = false,
}: LyricRowProps) {
  const effectiveAlign: LyricsAlign = align ?? (centered ? 'center' : 'left');
  useTheme();
  const appFont = useSettings((s) => s.appFont);
  const customFontFamily = useSettings((s) => s.customFontFamily);
  const customFont = appFont === 'custom' && !!customFontFamily;
  const fontFamily =
    appFont === 'custom'
      ? (customFontFamily && Font.isLoaded(customFontFamily) ? customFontFamily : undefined)
      : APP_FONT_FAMILY[appFont];

  const targetOpacity = isBacking
    ? active
      ? 0.85
      : past
        ? 0.28
        : 0.36
    : active
      ? 1
      : past
        ? 0.36
        : 0.46;

  const focus = useSharedValue(active ? 1 : 0);
  const dim = useSharedValue(targetOpacity);
  const blur = useSharedValue(blurRadius);

  useEffect(() => {
    if (Platform.OS === 'android') return;
    focus.value = withTiming(active ? 1 : 0, {
      duration: motion.duration.scroll,
      easing: motion.easing.move,
      reduceMotion: motion.reduceMotion.essential,
    });
  }, [active, focus]);

  useEffect(() => {
    dim.value = withTiming(targetOpacity, {
      duration: Platform.OS === 'android' ? 190 : motion.duration.scroll,
      easing: motion.easing.move,
      reduceMotion: motion.reduceMotion.essential,
    });
  }, [targetOpacity, dim]);

  useEffect(() => {
    if (Platform.OS === 'android') return;
    blur.value = withTiming(blurRadius, {
      duration: motion.duration.depth,
      easing: motion.easing.depth,
      reduceMotion: motion.reduceMotion.essential,
    });
  }, [blur, blurRadius]);

  const anim = useAnimatedStyle(() => {
    if (Platform.OS === 'android') {
      return {
        opacity: dim.value,
      };
    }
    const radius = blur.value;
    return {
      opacity: dim.value,
      // iOS skips magnification so masked karaoke glyphs stay crisp.
      transform: Platform.OS === 'ios' ? [] : [{ scale: 1 + focus.value * LYRICS_ACTIVE_SCALE_DELTA }],
      filter: radius > 0.01 ? [{ blur: radius }] : undefined,
    };
  });

  const baseLineStyle = lyricsLineStyle(large, size, weight, effectiveAlign, customFont);
  const flattened = StyleSheet.flatten(baseLineStyle) as TextStyle;
  const effectiveFontSize =
    isBacking && flattened.fontSize ? Math.round(flattened.fontSize * 0.82) : flattened.fontSize;
  const effectiveLineHeight =
    isBacking && flattened.lineHeight
      ? Math.round(flattened.lineHeight * 0.82)
      : flattened.lineHeight;
  const lineStyle = isBacking
    ? [baseLineStyle, { fontSize: effectiveFontSize, lineHeight: effectiveLineHeight }]
    : baseLineStyle;

  const wordTextStyle: TextStyle = {
    ...(fontFamily ? { fontFamily } : {}),
    fontSize: effectiveFontSize,
    ...(flattened.fontStyle ? { fontStyle: flattened.fontStyle } : {}),
    ...(flattened.fontWeight ? { fontWeight: flattened.fontWeight } : {}),
    ...(flattened.letterSpacing ? { letterSpacing: flattened.letterSpacing } : {}),
    lineHeight: effectiveLineHeight,
  };
  const paddingVertical = typeof flattened.paddingVertical === 'number'
    ? flattened.paddingVertical
    : 0;
  const subText = translation || romaji;

  return (
    <View
      onLayout={(e) => onMeasure(index, e.nativeEvent.layout.y, e.nativeEvent.layout.height)}
      style={selected ? [styles.picked, { backgroundColor: `${colors.accent}33` }] : undefined}
    >
      <Animated.View
        style={[
          effectiveAlign === 'center'
            ? styles.centerOrigin
            : effectiveAlign === 'right'
              ? styles.rightOrigin
              : styles.leftOrigin,
          anim,
        ]}
      >
        {words && words.length > 0 ? (
          <KaraokeWords
            words={words}
            active={active}
            centered={effectiveAlign === 'center'}
            align={effectiveAlign}
            textStyle={wordTextStyle}
            activeColor={colors.text}
            inactiveColor={`${colors.text}6B`}
            paddingVertical={paddingVertical}
          />
        ) : (
          <Text style={lineStyle}>{text}</Text>
        )}
        {subText ? (
          <Text
            style={[
              styles.translationLine,
              large && styles.translationLineLarge,
              effectiveAlign === 'center' && lyricsStyles.centered,
              effectiveAlign === 'right' && lyricsStyles.rightAligned,
              isBacking && styles.backingTranslation,
            ]}
          >
            {subText}
          </Text>
        ) : null}
      </Animated.View>
    </View>
  );
}
const LyricRow = memo(LyricRowInner, areLyricRowPropsEqual);
LyricRow.displayName = 'LyricRow';

/** One dot of an instrumental gap leader, lit as the silence travels. */
const GapDot = memo(function GapDot({
  start,
  end,
  dot,
  pos,
  large,
}: {
  start: number;
  end: number;
  dot: number;
  pos: SharedValue<number>;
  large?: boolean;
}) {
  const theme = useTheme();
  const lit = theme.text;
  const style = useAnimatedStyle(() => {
    const through = clamp01((pos.value - start) / Math.max(end - start, 1));
    const litAt = clamp01(through * 3 - dot);
    // Each dot hops as the silence reaches its third of the gap, over a
    // gentle continuous bob tied to the song clock (frozen on pause, like
    // everything else karaoke).
    const hop = Math.sin(Math.PI * clamp01(through * 3 - dot));
    const bob = Math.sin(pos.value / 350 + dot * 2.094);
    return {
      opacity: 0.25 + 0.75 * litAt,
      transform: [{ translateY: -(hop * 4) + bob * 1.5 }, { scale: 0.76 + 0.24 * litAt }],
      backgroundColor: lit,
    };
  }, [start, end, dot, lit]);
  return <Animated.View style={[styles.gapDot, large && styles.gapDotLarge, style]} />;
});
GapDot.displayName = 'GapDot';

/** How early the dots zoom in before the silence, how late they leave after. */
const GAP_LEAD_MS = 400;
const GAP_TAIL_MS = 600;
/** The zoom itself: fast both ways. */
const GAP_ZOOM_MS = 220;

/**
 * Instrumental silence worth showing: three dots that zoom in just before
 * the silence, ride it out hopping one after another, and zoom away once the
 * singing resumes. The row collapses when closed so the lines below glide
 * instead of jumping over a hole. Full size on the lyrics screen, smaller on
 * cards, relative to the text.
 */
function GapDots({ start, end, pos, large }: { start: number; end: number; pos: SharedValue<number>; large?: boolean }) {
  const height = useSharedValue(0);
  const open = useSharedValue(0);
  const essential = motion.reduceMotion.essential;
  useAnimatedReaction(
    () => (pos.value >= start - GAP_LEAD_MS && pos.value < end + GAP_TAIL_MS ? 1 : 0),
    (show, prev) => {
      if (show !== prev) {
        open.value = withTiming(show, {
          duration: GAP_ZOOM_MS,
          easing: motion.easing.move,
          reduceMotion: essential,
        });
      }
    },
  );
  const zoom = useAnimatedStyle(() => ({
    height: height.value * open.value,
    opacity: open.value,
    transform: [{ scale: 0.7 + 0.3 * open.value }],
  }));
  return (
    <Animated.View style={[styles.gapClip, zoom]}>
      <View
        onLayout={(e) => {
          height.value = e.nativeEvent.layout.height;
        }}
        style={[styles.gapRow, large && styles.gapRowLarge]}
      >
        {[0, 1, 2].map((d) => (
          <GapDot key={d} start={start} end={end} dot={d} pos={pos} large={large} />
        ))}
      </View>
    </Animated.View>
  );
}

/** Bounds of the silence after line `i`, for its dot leader. */
function gapBounds(lines: LyricLine[], i: number): { start: number; end: number } {
  const nextStart = lines[i + 1]?.start ?? 0;
  return { start: lineEndMs(lines[i], nextStart) ?? nextStart, end: nextStart };
}

/** Typography shared by the card and the full screen. */
export const lyricsStyles = themed((colors) => ({
  line: {
    color: colors.text,
    paddingVertical: spacing.xs,
  },
  lineLarge: { paddingVertical: spacing.sm },
  leftAligned: { textAlign: 'left' },
  centered: { textAlign: 'center' },
  rightAligned: { textAlign: 'right' },
}));

/**
 * The line style with the reader's size, weight and alignment on every lyrics
 * surface. Compact cards scale the chosen full-screen size proportionally.
 */
export function useLyricsLineStyle(large?: boolean) {
  const size = useSettings((s) => s.lyricsSize);
  const weight = useSettings((s) => s.lyricsWeight);
  const align = useSettings((s) => s.lyricsAlign);
  // A user-picked font file holds a single face: on iOS naming both it and a
  // weight makes CoreText miss the file and fall back to the system font, so
  // the custom font would never apply to lyrics. With one, the weight goes.
  const appFont = useSettings((s) => s.appFont);
  const customFontFamily = useSettings((s) => s.customFontFamily);
  const customFont = appFont === 'custom' && !!customFontFamily;
  return lyricsLineStyle(large, size, weight, align, customFont);
}

function lyricsLineStyle(
  large: boolean | undefined,
  size: LyricsSize,
  weight: LyricsWeight,
  align: LyricsAlign,
  customFont: boolean,
) {
  // The setting is expressed in full-screen points. Compact surfaces retain
  // the old 20:28 ratio, so the default is visually unchanged while every
  // other size still follows the listener's choice.
  const points = LYRICS_SIZE_POINTS[size];
  const textSize = large
    ? points
    : Math.max(16, Math.round((points * 20) / LYRICS_SIZE_POINTS.normal));
  const lineHeight = Math.round(textSize * (large ? 10 / 7 : 1.5));
  return [
    lyricsStyles.line,
    large && lyricsStyles.lineLarge,
    // No weight key at all with a custom font file (see above): even an
    // `undefined` would read as set here.
    { fontSize: textSize, lineHeight, ...(customFont ? {} : { fontWeight: weight }) },
    align === 'left' && lyricsStyles.leftAligned,
    align === 'center' && lyricsStyles.centered,
    align === 'right' && lyricsStyles.rightAligned,
  ];
}

const CARD_BODY_H = 280;

const styles = themed((colors) => ({
  card: {
    borderRadius: radius.lg,
    marginTop: spacing.lg,
    // The player no longer has global horizontal padding (because of the
    // slider): the card supplies its own margin.
    marginHorizontal: spacing.lg,
    padding: spacing.lg,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  cardActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  cardIconBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: 'rgba(0, 0, 0, 0.25)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  singleLyric: {
    fontSize: fontSize.md,
    fontWeight: '600',
    lineHeight: 22,
    marginBottom: spacing.sm,
    textShadowColor: 'rgba(0, 0, 0, 0.7)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 4,
  },
  title: { color: colors.text, fontSize: fontSize.md, fontWeight: '700' },
  body: { height: CARD_BODY_H, overflow: 'hidden' },
  // Lyrics in place of the cover: box exactly the size of the cover.
  coverBox: { overflow: 'hidden', padding: spacing.lg },
  coverBody: { flex: 1, overflow: 'hidden' },
  coverStatus: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  coverEmpty: { color: colors.textSecondary, fontSize: fontSize.md, textAlign: 'center' },
  wrap: { flex: 1 },
  // Right margin so the active line (which grows 8% from the left) doesn't get
  // clipped against the edge.
  content: { paddingBottom: spacing.xl, paddingRight: '10%' },
  leftOrigin: { transformOrigin: 'left center' },
  centerOrigin: { transformOrigin: 'center center' },
  rightOrigin: { transformOrigin: 'right center' },
  translationLine: {
    color: colors.textSecondary,
    fontSize: fontSize.sm,
    lineHeight: 20,
    marginTop: 2,
    paddingBottom: spacing.xs,
    opacity: 0.85,
  },
  backingTranslation: {
    fontSize: fontSize.xs,
    lineHeight: 16,
    opacity: 0.7,
  },
  translationLineLarge: {
    fontSize: fontSize.md,
    lineHeight: 24,
    paddingBottom: spacing.sm,
  },
  // Centred, the 8% growth spills to both sides, so the margin is split.
  contentCentered: { paddingRight: '5%', paddingLeft: '5%' },
  // Instrumental gap leaders: full size on the lyrics screen, smaller on
  // cards, relative to the text. The row collapses when the dots zoom away.
  gapClip: { overflow: 'hidden' },
  gapRow: { flexDirection: 'row', gap: spacing.sm, paddingVertical: spacing.md, paddingLeft: spacing.xs },
  gapRowLarge: { gap: spacing.md, paddingVertical: spacing.lg },
  gapDot: { width: 8, height: 8, borderRadius: 4 },
  gapDotLarge: { width: 14, height: 14, borderRadius: 7 },
  fade: { position: 'absolute', left: 0, right: 0 },
  picked: { borderRadius: radius.md },
  // Floats over the bottom of the lines while some are picked: the lines stay
  // where they are, so picking more does not move them under the finger.
  shareBar: {
    position: 'absolute',
    left: spacing.lg,
    right: spacing.lg,
    bottom: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.sm,
    paddingLeft: spacing.lg,
    paddingRight: spacing.sm,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
  },
  shareCount: { flex: 1, color: colors.text, fontSize: fontSize.md, fontWeight: '500' },
  shareButton: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.accent,
  },
  shareButtonText: { color: colors.onAccent, fontSize: fontSize.md, fontWeight: '600' },
  expand: {
    position: 'absolute',
    right: spacing.md,
    bottom: spacing.md,
    width: 32,
    height: 32,
    borderRadius: radius.pill,
    backgroundColor: colors.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
}));
