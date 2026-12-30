/**
 * Full-screen lyrics page (expanded from the player card), Spotify-style:
 * background from the cover's dominant color, karaoke with tap-line-to-seek
 * and basic controls (progress and play/pause) at the bottom.
 */
import Icon from '@/components/Icon';
import MaskedView from '@react-native-masked-view/masked-view';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { useRouter } from 'expo-router';
import { memo, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { COVER, songCoverUrl } from '@/api/data';
import { SyncedLyricsView, useLyricsLineStyle } from '@/components/LyricsCard';
import { SeekBar } from '@/components/SeekBar';
import { useCoverWash, useDominantColor } from '@/hooks/useDominantColor';
import { useJapaneseRomaji } from '@/hooks/useJapaneseRomaji';
import { useLyrics } from '@/hooks/useLyrics';
import { useT } from '@/i18n';
import { hasDuetVoices } from '@/lib/lyricWords';
import { usePlaying } from '@/store/jam';
import { currentSong, usePlayerStore } from '@/store/player';
import {
  useSettings,
  type LyricsAlign,
  type LyricsSize,
  type ScreenBackground,
} from '@/store/settings';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';
import { centredPadding, useScreenSize } from '@/hooks/useScreenSize';

const LyricsBackdrop = memo(function LyricsBackdrop({
  background,
  dominant,
  coverUri,
  wash,
}: {
  background: ScreenBackground;
  dominant: string;
  coverUri: string | undefined;
  wash: string;
}) {
  if (background === 'gradient') {
    return (
      <LinearGradient
        colors={[dominant, '#141619', '#0B0C0E']}
        locations={[0, 0.55, 1]}
        style={StyleSheet.absoluteFill}
      />
    );
  }
  if (background === 'cover' && coverUri) {
    return (
      <>
        <Image
          source={{ uri: coverUri }}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          blurRadius={Platform.OS === 'android' ? 26 : 60}
          cachePolicy="memory-disk"
          transition={Platform.OS === 'android' ? 0 : 600}
        />
        <View style={[styles.coverScrim, { backgroundColor: wash }]} />
      </>
    );
  }
  return null;
});

export default function LyricsScreen() {
  // Repaints on a change of appearance or accent: a stack keeps this screen
  // mounted while you are on another one, out of reach of anything else.
  useTheme();
  const router = useRouter();
  const t = useT();
  const { width } = useScreenSize();
  const song = usePlayerStore(currentSong);
  const isPlaying = usePlaying();
  const durationSec = usePlayerStore((s) => s.durationSec);
  const toggle = usePlayerStore((s) => s.toggle);
  const previous = usePlayerStore((s) => s.previous);
  const next = usePlayerStore((s) => s.next);
  const { data, isLoading } = useLyrics(song ?? undefined);
  const plainLineStyle = useLyricsLineStyle(true);
  // Same iOS rule as the lyrics rows: a custom font file and an explicit
  // weight do not mix, so the title drops its weight with one set.
  const appFont = useSettings((s) => s.appFont);
  const customFontFamily = useSettings((s) => s.customFontFamily);
  const customFont = appFont === 'custom' && !!customFontFamily;
  const background = useSettings((s) => s.lyricsBackground);
  const lyricsSize = useSettings((s) => s.lyricsSize);
  const lyricsAlign = useSettings((s) => s.lyricsAlign);
  const setLyricsSize = useSettings((s) => s.setLyricsSize);
  const setLyricsAlign = useSettings((s) => s.setLyricsAlign);
  const setLyricsBackground = useSettings((s) => s.setLyricsBackground);
  const showJapaneseRomaji = useSettings((s) => s.showJapaneseRomaji);
  const setShowJapaneseRomaji = useSettings((s) => s.setShowJapaneseRomaji);
  const [styleOpen, setStyleOpen] = useState(false);

  // Small thumbnail URL for the blurred backdrop so GPU/memory cost stays minimal.
  const thumbCover = song ? songCoverUrl(song, COVER.thumb) : undefined;
  const colorCover =
    background === 'color' || background === 'gradient' ? thumbCover : undefined;
  const wash = useCoverWash(background === 'cover' ? thumbCover : undefined);
  const dominant = useDominantColor(colorCover);
  const bg = background === 'color' ? dominant : colors.background;
  const isDynamicBg = background === 'cover' || background === 'gradient';
  const fadeColor = isDynamicBg ? undefined : bg;
  // Never pass fadingEdgeLength on Android: it triggers a full-screen offscreen saveLayer per frame.
  const masked = isDynamicBg && Platform.OS !== 'android';
  const duration = durationSec || song?.duration || 0;
  const insets = useSafeAreaInsets();
  const topPad = insets.top > 0 ? insets.top : 12;

  const plainRomaji = useJapaneseRomaji(
    song?.id,
    data && !data.synced ? data.lines : undefined,
    showJapaneseRomaji && !!data && !data.synced,
  );

  const sizeOptions: { value: LyricsSize; label: string }[] = [
    { value: 'small', label: t('Small') },
    { value: 'normal', label: t('Normal') },
    { value: 'large', label: t('Large') },
  ];
  const alignOptions: { value: LyricsAlign; label: string }[] = [
    { value: 'left', label: t('Left') },
    { value: 'center', label: t('Centered') },
    { value: 'right', label: t('Right') },
  ];
  const bgOptions: { value: ScreenBackground; label: string }[] = [
    { value: 'gradient', label: t('Dynamic gradient') },
    { value: 'cover', label: t('Blurred cover') },
    { value: 'color', label: t('Cover color') },
    { value: 'none', label: t('Plain') },
  ];

  const hasPlainDuet = !!data && !data.synced && hasDuetVoices(data.lines);
  const needsPerLinePlain =
    !!data &&
    !data.synced &&
    (showJapaneseRomaji || hasPlainDuet || data.lines.some((l) => l.isBacking || l.translation));

  const lyricsContent = (
    <View style={[styles.bodyContent, { paddingHorizontal: centredPadding(width, spacing.xl) }]}>
      {isLoading ? (
        <ActivityIndicator style={{ marginTop: spacing.xxl }} color={colors.text} />
      ) : data?.synced ? (
        <SyncedLyricsView
          key={song?.id ?? 'none'}
          songId={song?.id}
          lines={data.lines}
          large
          fadeColor={fadeColor}
        />
      ) : data ? (
        <ScrollView
          key={song?.id ?? 'none'}
          contentContainerStyle={styles.plainContent}
          showsVerticalScrollIndicator={false}
        >
          {needsPerLinePlain ? (
            data.lines.map((l, idx) => {
              const lineAlign: LyricsAlign =
                hasPlainDuet && l.voice === 'v2'
                  ? 'right'
                  : hasPlainDuet && l.voice === 'v1'
                    ? 'left'
                    : lyricsAlign;
              const romaji = showJapaneseRomaji && !l.translation ? plainRomaji[idx] : undefined;
              const subText = l.translation || romaji;
              return (
                <View key={idx}>
                  <Text
                    style={[
                      plainLineStyle,
                      lineAlign === 'left' && styles.alignLeft,
                      lineAlign === 'center' && styles.romajiCentered,
                      lineAlign === 'right' && styles.romajiRight,
                      l.isBacking && styles.backingPlain,
                    ]}
                    selectable
                  >
                    {l.value || ' '}
                  </Text>
                  {subText ? (
                    <Text
                      style={[
                        styles.romajiLine,
                        lineAlign === 'center' && styles.romajiCentered,
                        lineAlign === 'right' && styles.romajiRight,
                        l.isBacking && styles.backingSub,
                      ]}
                    >
                      {subText}
                    </Text>
                  ) : null}
                </View>
              );
            })
          ) : (
            <Text style={plainLineStyle} selectable>
              {data.lines.map((l) => l.value).join('\n')}
            </Text>
          )}
        </ScrollView>
      ) : (
        <Text style={[styles.empty, isDynamicBg && [styles.onCover, styles.emptyOnCover]]}>{t('No lyrics available for this song.')}</Text>
      )}
    </View>
  );

  return (
    <View style={[styles.root, { backgroundColor: bg }]}>
      <LyricsBackdrop
        background={background}
        dominant={dominant}
        coverUri={thumbCover}
        wash={wash}
      />
      <View style={[styles.safe, { paddingTop: topPad, paddingBottom: insets.bottom }]}>
      <View style={styles.header}>
        <Pressable hitSlop={12} accessibilityRole="button" accessibilityLabel={t('Close')} onPress={() => router.back()}>
          <Icon name="close" size={26} color={colors.text} />
        </Pressable>
        <View style={styles.titleBox}>
          <Text style={[styles.title, customFont && styles.titleCustomFont]} numberOfLines={1}>
            {song?.title ?? t('Lyrics')}
          </Text>
          {song?.artist ? (
            <Text style={[styles.artist, isDynamicBg && styles.onCover]} numberOfLines={1}>
              {song.artist}
            </Text>
          ) : null}
        </View>
        <Pressable
          hitSlop={8}
          accessibilityRole="button"
          accessibilityState={{ selected: showJapaneseRomaji }}
          accessibilityLabel={t('Show Japanese Romaji')}
          onPress={() => setShowJapaneseRomaji(!showJapaneseRomaji)}
          style={[styles.romajiToggle, showJapaneseRomaji && styles.romajiToggleActive]}
        >
          <Text style={styles.romajiToggleText}>あ/A</Text>
        </Pressable>
        <Pressable
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel={t('Lyrics style')}
          onPress={() => setStyleOpen((v) => !v)}
        >
          <Icon name="options-outline" size={24} color={colors.text} />
        </Pressable>
      </View>

      {styleOpen ? (
        <View style={styles.styleBar}>
          <View style={styles.styleRow}>
            {sizeOptions.map((opt) => (
              <Pressable
                key={opt.value}
                onPress={() => setLyricsSize(opt.value)}
                style={[styles.stylePill, lyricsSize === opt.value && styles.stylePillActive]}
              >
                <Text style={styles.stylePillText}>{opt.label}</Text>
              </Pressable>
            ))}
          </View>
          <View style={styles.styleRow}>
            {alignOptions.map((opt) => (
              <Pressable
                key={opt.value}
                onPress={() => setLyricsAlign(opt.value)}
                style={[styles.stylePill, lyricsAlign === opt.value && styles.stylePillActive]}
              >
                <Text style={styles.stylePillText}>{opt.label}</Text>
              </Pressable>
            ))}
            <Pressable
              onPress={() => setShowJapaneseRomaji(!showJapaneseRomaji)}
              style={[styles.stylePill, showJapaneseRomaji && styles.stylePillActive]}
            >
              <Text style={styles.stylePillText}>{t('Romaji')}</Text>
            </Pressable>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.styleRow}>
            {bgOptions.map((opt) => (
              <Pressable
                key={opt.value}
                onPress={() => setLyricsBackground(opt.value)}
                style={[styles.stylePill, background === opt.value && styles.stylePillActive]}
              >
                <Text style={styles.stylePillText}>{opt.label}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}

      {masked ? (
        <MaskedView
          style={styles.body}
          maskElement={(
            <View style={styles.lyricsMask}>
              <LinearGradient
                colors={['transparent', '#000']}
                style={styles.lyricsMaskFade}
              />
              <View style={styles.lyricsMaskSolid} />
            </View>
          )}
        >
          {lyricsContent}
        </MaskedView>
      ) : (
        <View style={styles.body}>{lyricsContent}</View>
      )}

      <View style={styles.controls}>
        <SeekBar duration={duration} />
        <View style={styles.buttons}>
          <Pressable
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={t('Previous')}
            onPress={previous}
          >
            <Icon name="play-skip-back" size={32} color={colors.text} />
          </Pressable>
          <Pressable
            style={styles.playButton}
            accessibilityRole="button"
            accessibilityLabel={isPlaying ? t('Pause') : t('Play')}
            onPress={toggle}
          >
            <Icon
              name={isPlaying ? 'pause' : 'play'}
              size={30}
              color={colors.onInverse}
            />
          </Pressable>
          <Pressable
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={t('Next')}
            onPress={next}
          >
            <Icon name="play-skip-forward" size={32} color={colors.text} />
          </Pressable>
        </View>
      </View>
      </View>
    </View>
  );
}

/** Height of the fade at the top of the lyrics over the cover. */
const MASK_FADE = 72;

const styles = themed((colors) => ({
  root: { flex: 1, backgroundColor: colors.background },
  safe: { flex: 1 },
  coverScrim: { ...StyleSheet.absoluteFill, backgroundColor: colors.coverWash },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.md,
  },
  titleBox: { flex: 1, alignItems: 'center' },
  title: { color: colors.text, fontSize: fontSize.md, fontWeight: '500' },
  titleCustomFont: { color: colors.text, fontSize: fontSize.md },
  artist: { color: colors.textSecondary, fontSize: fontSize.xs },
  romajiToggle: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.12)',
  },
  romajiToggleActive: {
    backgroundColor: colors.accent,
  },
  romajiToggleText: {
    color: colors.text,
    fontSize: fontSize.xs,
    fontWeight: '700',
  },
  romajiLine: {
    color: colors.textSecondary,
    fontSize: fontSize.md,
    lineHeight: 24,
    marginTop: -2,
    paddingBottom: spacing.sm,
    opacity: 0.85,
  },
  romajiCentered: { textAlign: 'center' },
  romajiRight: { textAlign: 'right' },
  alignLeft: { textAlign: 'left' },
  backingPlain: { opacity: 0.72, fontSize: fontSize.lg },
  backingSub: { fontSize: fontSize.sm, opacity: 0.65 },
  styleBar: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.lg,
    backgroundColor: 'rgba(18,20,24,0.72)',
    gap: spacing.xs,
  },
  styleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  stylePill: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.pill,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  stylePillActive: {
    backgroundColor: colors.accent,
  },
  stylePillText: {
    color: colors.text,
    fontSize: fontSize.xs,
    fontWeight: '600',
  },
  body: { flex: 1 },
  bodyContent: { flex: 1 },
  lyricsMask: { flex: 1 },
  lyricsMaskFade: { height: MASK_FADE },
  lyricsMaskSolid: { flex: 1, backgroundColor: '#000' },
  plainContent: { paddingVertical: spacing.lg, paddingBottom: spacing.xxl },
  onCover: { color: colors.text, opacity: 0.8 },
  emptyOnCover: { marginTop: MASK_FADE + spacing.md },
  empty: {
    color: colors.textSecondary,
    fontSize: fontSize.md,
    textAlign: 'center',
    marginTop: spacing.xxl,
    paddingHorizontal: spacing.xl,
  },
  controls: { paddingHorizontal: spacing.xl, paddingBottom: spacing.md },
  buttons: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xxl,
    marginTop: spacing.sm,
  },
  playButton: {
    width: 60,
    height: 60,
    borderRadius: radius.pill,
    backgroundColor: colors.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
}));
