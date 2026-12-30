/**
 * Local Audio Tag Editor & `.lrc` Lyrics Manager powered by Rust `lofty`.
 * Safely reads/writes Title, Artist, Album, Year, Genre, front cover art, and
 * imports or downloads synced `.lrc` files saved next to the audio file.
 */
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import { useLocalSearchParams } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Text, TextInput, View } from 'react-native';

import {
  SettingRow,
  SettingsGroup,
  SettingsPage,
  SettingsScroll,
  settingsStyles,
} from '@/components/SettingsUI';
import { useT } from '@/i18n';
import { audiophileNative } from '@/store/audiophile';
import { useToast } from '@/store/toast';
import { fontSize, radius, spacing, themed, useTheme } from '@/theme';

export default function TagEditorScreen() {
  useTheme();
  const t = useT();
  const toast = useToast((s) => s.show);
  const queryClient = useQueryClient();
  const params = useLocalSearchParams<{
    songId?: string;
    path?: string;
    title?: string;
    artist?: string;
    album?: string;
  }>();

  const filePath = (params.path ?? '').replace(/^file:\/\//, '');
  const songId = params.songId ?? '';

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [title, setTitle] = useState(params.title ?? '');
  const [artist, setArtist] = useState(params.artist ?? '');
  const [album, setAlbum] = useState(params.album ?? '');
  const [year, setYear] = useState('');
  const [genre, setGenre] = useState('');
  const [coverBase64, setCoverBase64] = useState('');
  const [lrcStatus, setLrcStatus] = useState('');

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!audiophileNative || !filePath) {
        setLoading(false);
        return;
      }
      try {
        const tags = await audiophileNative.readAudioTags(filePath);
        if (!cancelled && !tags.error) {
          setTitle(tags.title || params.title || '');
          setArtist(tags.artist || params.artist || '');
          setAlbum(tags.album || params.album || '');
          setYear(tags.year ? String(tags.year) : '');
          setGenre(tags.genre || '');
          setCoverBase64(tags.coverBase64 || '');
        }
      } catch {
        // leave fallback params
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [filePath, params.album, params.artist, params.title]);

  const handleSave = async () => {
    if (!audiophileNative || !filePath) {
      toast(t('Tag editing requires the Android native audio core'));
      return;
    }
    setSaving(true);
    try {
      const yr = Number.parseInt(year.trim(), 10);
      const res = await audiophileNative.writeAudioTags(filePath, {
        title,
        artist,
        album,
        year: Number.isFinite(yr) && yr > 0 ? yr : null,
        genre,
        coverBase64: coverBase64 || undefined,
      });
      if (res.ok) {
        toast(t('Tags saved successfully'));
      } else {
        toast(res.error ?? t('Failed to save tags'));
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : t('Failed to save tags'));
    } finally {
      setSaving(false);
    }
  };

  const handlePickCover = async () => {
    try {
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.9,
        base64: true,
      });
      if (picked.canceled || !picked.assets?.[0]?.base64) return;
      setCoverBase64(picked.assets[0].base64);
      toast(t('Cover art updated (tap Save to apply)'));
    } catch {
      toast(t('Failed to pick cover image'));
    }
  };

  const handleImportLrc = async () => {
    if (!audiophileNative || !filePath) {
      toast(t('Saving local .lrc requires the Android native audio core'));
      return;
    }
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['text/*', '*/*'],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      const content = await FileSystem.readAsStringAsync(picked.assets[0].uri);
      const res = await audiophileNative.saveLocalLrc(filePath, content);
      if (res.ok) {
        setLrcStatus(res.path ?? '');
        if (songId) void queryClient.invalidateQueries({ queryKey: ['lyrics', songId] });
        toast(t('Saved local .lrc lyrics'));
      } else {
        toast(res.error ?? t('Failed to save .lrc file'));
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : t('Failed to save .lrc file'));
    }
  };

  const handleDownloadLrc = async () => {
    if (!audiophileNative || !filePath || !title.trim() || !artist.trim()) {
      toast(t('Title and artist are required to fetch lyrics'));
      return;
    }
    try {
      const q = new URLSearchParams({
        track_name: title.trim(),
        artist_name: artist.trim(),
      });
      if (album.trim()) q.set('album_name', album.trim());
      const resp = await fetch(`https://lrclib.net/api/get?${q.toString()}`, {
        headers: {
          'User-Agent': 'Resonus-Extended/1.0 (https://github.com/toilabaothien19-web/Music-Player)',
        },
      });
      if (!resp.ok) {
        toast(t('No matching lyrics found on LRCLIB'));
        return;
      }
      const data = (await resp.json()) as { syncedLyrics?: string; plainLyrics?: string };
      const text = data.syncedLyrics || data.plainLyrics || '';
      if (!text.trim()) {
        toast(t('No matching lyrics found on LRCLIB'));
        return;
      }
      const res = await audiophileNative.saveLocalLrc(filePath, text);
      if (res.ok) {
        setLrcStatus(res.path ?? '');
        if (songId) void queryClient.invalidateQueries({ queryKey: ['lyrics', songId] });
        toast(t('Downloaded and saved .lrc beside track'));
      } else {
        toast(res.error ?? t('Failed to save .lrc file'));
      }
    } catch {
      toast(t('Failed to fetch lyrics from LRCLIB'));
    }
  };

  return (
    <SettingsPage title={t('Edit tags & lyrics')}>
      <SettingsScroll>
        {loading ? (
          <View style={styles.loadingBox}>
            <ActivityIndicator />
          </View>
        ) : (
          <>
            {coverBase64 ? (
              <View style={styles.coverWrap}>
                <Image
                  source={{ uri: `data:image/jpeg;base64,${coverBase64}` }}
                  style={styles.cover}
                />
              </View>
            ) : null}

            <Text style={settingsStyles.sectionTitle}>{t('Metadata tags (lofty)')}</Text>
            <SettingsGroup>
              <View style={styles.field}>
                <Text style={styles.label}>{t('Title')}</Text>
                <TextInput style={styles.input} value={title} onChangeText={setTitle} />
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{t('Artist')}</Text>
                <TextInput style={styles.input} value={artist} onChangeText={setArtist} />
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{t('Album')}</Text>
                <TextInput style={styles.input} value={album} onChangeText={setAlbum} />
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{t('Year')}</Text>
                <TextInput
                  style={styles.input}
                  keyboardType="number-pad"
                  value={year}
                  onChangeText={setYear}
                />
              </View>
              <View style={styles.field}>
                <Text style={styles.label}>{t('Genre')}</Text>
                <TextInput style={styles.input} value={genre} onChangeText={setGenre} />
              </View>
              <SettingRow
                icon="image-outline"
                label={t('Change cover art')}
                onPress={() => void handlePickCover()}
              />
              <SettingRow
                icon="save-outline"
                label={saving ? t('Saving…') : t('Save tags')}
                disabled={saving}
                onPress={() => void handleSave()}
              />
            </SettingsGroup>

            <Text style={settingsStyles.sectionTitle}>{t('Local .lrc lyrics')}</Text>
            <SettingsGroup>
              <SettingRow
                icon="document-outline"
                label={t('Import .lrc file')}
                description={t('Saves next to the audio file')}
                onPress={() => void handleImportLrc()}
              />
              <SettingRow
                icon="cloud-download-outline"
                label={t('Download synced .lrc from LRCLIB')}
                description={t('Saves next to the audio file')}
                onPress={() => void handleDownloadLrc()}
              />
            </SettingsGroup>

            {lrcStatus ? (
              <Text style={styles.pathNote}>{lrcStatus}</Text>
            ) : null}
          </>
        )}
      </SettingsScroll>
    </SettingsPage>
  );
}

const styles = themed((colors) => ({
  loadingBox: {
    padding: spacing.xxl,
    alignItems: 'center',
  },
  coverWrap: {
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  cover: {
    width: 140,
    height: 140,
    borderRadius: radius.md,
    backgroundColor: colors.cardHighlight,
  },
  field: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: 0.5,
    borderBottomColor: colors.highlight,
    gap: 4,
  },
  label: {
    color: colors.textMuted,
    fontSize: fontSize.xs,
    fontWeight: '600',
  },
  input: {
    color: colors.text,
    fontSize: fontSize.sm,
    paddingVertical: 4,
  },
  pathNote: {
    color: colors.textMuted,
    fontSize: fontSize.xs,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.sm,
  },
}));
