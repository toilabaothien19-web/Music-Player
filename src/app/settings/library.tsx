/** Settings › Library: scanning and server libraries, or the local profile's music. */
import Icon from '@/components/Icon';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { localInfo, rescanLocal } from '@/api/data';
import { startScan } from '@/api/backend';
import { SettingsScroll, Field, SettingRow, SettingsGroup, SettingsPage, SwitchList, settingsStyles } from '@/components/SettingsUI';
import { SheetModal } from '@/components/SheetModal';
import { useServerSongs } from '@/hooks/useServerSongs';
import { useT, type TFunction } from '@/i18n';
import { clearTemporaryData } from '@/lib/clearCache';
import { formatCount, formatDateTime } from '@/lib/format';
import { classifyScanError, type ClassifiedScanError } from '@/lib/librarySync';
import { ensureAudioPermission, folderNameFromUri, pickFolder } from '@/lib/localLibrary';
import { appendPlaybackLog } from '@/lib/playbackLog';
import { queryClient } from '@/lib/query';
import { getItem, setItem } from '@/lib/storage';
import { useAuthStore } from '@/store/auth';
import { profileKeyOf, useLibraries } from '@/store/libraries';
import { useSettings } from '@/store/settings';
import { useToast } from '@/store/toast';
import { colors, fontSize, radius, spacing, themed, useTheme, tracking } from '@/theme';

function localizedScanError(t: TFunction, cls: ClassifiedScanError): string {
  switch (cls.kind) {
    case 'offline':
      return t('Server is offline');
    case 'no_permission':
      return t('Server denied scan (HTTP 403: admin permission required)');
    case 'auth':
      return t('Authentication error (check server credentials)');
    case 'unsupported':
      return t('Server does not support remote library scan');
    case 'timeout':
      return t('Scan request timed out');
    case 'network':
      return t('Could not reach server');
    case 'http':
      return cls.code && cls.code >= 500
        ? t('Server error while starting scan (HTTP 5xx)')
        : t('Scan request failed');
  }
}

export default function LibrarySettings() {
  // Repaints on a change of appearance or accent: a stack keeps this screen
  // mounted while you are on another one, out of reach of anything else.
  useTheme();
  const router = useRouter();
  const t = useT();
  const lang = useSettings((s) => s.language);
  const auth = useAuthStore((s) => s.auth);
  const offline = useAuthStore((s) => s.offline);
  const isLocalProfile = offline && !auth;
  const source = useAuthStore((s) => s.offlineSource);
  const setSource = useAuthStore((s) => s.setOfflineSource);
  const setFolders = useAuthStore((s) => s.setOfflineFolders);
  const toast = useToast((s) => s.show);
  // Server libraries (Navidrome multi-library): one switch per folder.
  const foldersMap = useLibraries((s) => s.folders);
  const disabledMap = useLibraries((s) => s.disabled);
  const setEnabled = useLibraries((s) => s.setEnabled);
  const profileKey = profileKeyOf(auth);
  const folders = profileKey ? foldersMap[profileKey] ?? [] : [];
  const disabled = new Set(profileKey ? disabledMap[profileKey] ?? [] : []);
  const enabledCount = folders.filter((f) => !disabled.has(f.id)).length;
  const syncStorageKey = profileKey ? `resonus.lastLibrarySync:${profileKey}` : null;

  const [syncing, setSyncing] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const [triggeringScan, setTriggeringScan] = useState(false);
  const [scanErrorText, setScanErrorText] = useState<string | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const openSource = useRef<() => void>(() => {});

  useEffect(() => {
    if (auth && !offline) void useLibraries.getState().load(auth);
  }, [auth, offline]);

  useEffect(() => {
    if (!syncStorageKey) {
      setLastSyncAt(null);
      return;
    }
    let alive = true;
    void getItem(syncStorageKey)
      .then((raw) => {
        if (!alive || !raw) return;
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) setLastSyncAt(parsed);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [syncStorageKey]);

  function toggleLibrary(id: string, enabled: boolean) {
    if (!auth) return;
    // Never turn all off: at least one visible library.
    if (!enabled && enabledCount <= 1) {
      toast(t('Keep at least one library on'));
      return;
    }
    setEnabled(auth, id, enabled);
  }

  async function chooseFolder() {
    const uri = await pickFolder();
    if (!uri) return;
    await setSource({ mode: 'folder', uris: [uri] });
    toast(t('Source updated'));
  }

  async function chooseDevice() {
    const ok = await ensureAudioPermission();
    if (!ok) {
      toast(t('We need permission to read your device music.'));
      return;
    }
    await setSource({ mode: 'device' });
    toast(t('Source updated'));
  }

  const folderUris = source?.mode === 'folder' ? source.uris : [];

  async function addFolder() {
    const uri = await pickFolder();
    if (!uri) return;
    if (folderUris.includes(uri)) {
      toast(t('That folder is already there'));
      return;
    }
    await setFolders([...folderUris, uri]);
    toast(t('Rescanning your music…'));
  }

  async function removeFolder(uri: string) {
    // The same rule as the server's libraries: a local profile with no folder
    // is a profile with no music, and the way out of that is choosing another
    // source, not emptying this list.
    if (folderUris.length <= 1) {
      toast(t('Keep at least one folder'));
      return;
    }
    await setFolders(folderUris.filter((u) => u !== uri));
    toast(t('Rescanning your music…'));
  }

  async function rescanNow() {
    if (rescanning) return;
    if (source?.mode === 'device') {
      const granted = await ensureAudioPermission();
      if (!granted) {
        appendPlaybackLog('[local-scan] Audio permission denied (READ_MEDIA_AUDIO)');
        toast(t('We need permission to read your device music.'));
        return;
      }
    }
    setRescanning(true);
    toast(t('Rescanning your music…'));
    appendPlaybackLog('[local-scan] Starting local library rescan');
    try {
      await rescanLocal();
      await queryClient.invalidateQueries();
      appendPlaybackLog('[local-scan] Local library updated');
      toast(t('Library updated'));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      appendPlaybackLog(`[local-scan] Rescan failed: ${msg}`);
      toast(t("Couldn't rescan"));
    } finally {
      setRescanning(false);
    }
  }

  const { data: info } = useQuery({
    queryKey: ['localInfo'],
    queryFn: () => localInfo(),
    enabled: isLocalProfile,
  });

  const {
    scan,
    songs,
    error: scanQueryError,
    displayState,
    refetch: refetchScan,
  } = useServerSongs(!isLocalProfile);

  const queryErrorText = (() => {
    if (displayState !== 'error' || !scanQueryError) return null;
    const cls = classifyScanError(scanQueryError);
    const reason = localizedScanError(t, cls);
    return cls.detail && cls.detail !== reason ? `${reason}: ${cls.detail}` : reason;
  })();

  const shownScanError = scanErrorText ?? queryErrorText;

  const scanStatusValue = (() => {
    const itemsSuffix =
      songs != null && songs > 0 ? ` · ${t('{n} items', { n: formatCount(songs, lang) })}` : '';
    switch (displayState) {
      case 'loading':
        return t('Checking…');
      case 'scanning':
        return t('Scanning…');
      case 'offline':
        return t('Offline');
      case 'no_permission':
        return `${t('No admin permission')}${itemsSuffix}`;
      case 'unsupported':
        return t('Unsupported');
      case 'error':
        return t('Unavailable');
      case 'idle':
        return `${t('Idle')}${itemsSuffix}`;
    }
  })();

  async function syncLibraryNow() {
    if (!auth || syncing || offline) return;
    setSyncing(true);
    appendPlaybackLog('[library-sync] Starting library cache refresh');
    try {
      await queryClient.invalidateQueries();
      await useLibraries.getState().load(auth);
      await refetchScan();
      const now = Date.now();
      setLastSyncAt(now);
      if (syncStorageKey) {
        await setItem(syncStorageKey, String(now));
      }
      appendPlaybackLog('[library-sync] Library cache refreshed');
      toast(t('Library synced'));
    } catch (e) {
      const cls = classifyScanError(e);
      const reason = localizedScanError(t, cls);
      appendPlaybackLog(
        `[library-sync] [${cls.kind}]${cls.code ? ` (code ${cls.code})` : ''} ${cls.detail}`,
      );
      toast(reason, {
        label: t('Details'),
        run: () => router.push('/settings/audio-engine'),
      });
    } finally {
      setSyncing(false);
    }
  }

  async function scanNow() {
    if (!auth || triggeringScan || offline) return;
    setTriggeringScan(true);
    setScanErrorText(null);
    appendPlaybackLog('[library-scan] Triggering server library scan');
    try {
      await startScan(auth);
      appendPlaybackLog('[library-scan] Server scan started');
      toast(t('Scan started'));
      setTimeout(() => void refetchScan(), 1500);
    } catch (e) {
      const cls = classifyScanError(e);
      const reason = localizedScanError(t, cls);
      const fullDetail = cls.detail && cls.detail !== reason ? `${reason}: ${cls.detail}` : reason;
      appendPlaybackLog(
        `[library-scan] [${cls.kind}]${cls.code ? ` (code ${cls.code})` : ''} ${cls.detail}`,
      );
      setScanErrorText(fullDetail);
      toast(reason, {
        label: t('Details'),
        run: () => router.push('/settings/audio-engine'),
      });
    } finally {
      setTriggeringScan(false);
    }
  }

  async function clearCache() {
    await clearTemporaryData();
    toast(t('Temporary data cleared'));
  }

  return (
    <SettingsPage title={isLocalProfile ? t('Local music') : t('Library')}>
      <SettingsScroll>
        {isLocalProfile ? (
          <>
            <Field
              label={t('Source')}
              value={source?.mode === 'folder' ? t('Folder') : t('Device')}
            />
            {info ? (
              <>
                <Field label={t('Songs')} value={formatCount(info.songs, lang)} />
                {info.checkedAt ? (
                  <Field label={t('Last scan')} value={formatDateTime(info.checkedAt, lang)} />
                ) : null}
              </>
            ) : null}
            {source?.mode === 'folder' ? (
              <>
                <Text style={settingsStyles.sectionTitle}>{t('Music folders')}</Text>
                {folderUris.map((uri) => (
                  <View key={uri} style={[settingsStyles.cardBox, settingsStyles.row]}>
                    <Icon name="folder-outline" size={20} color={colors.text} />
                    <View style={settingsStyles.rowLabelBox}>
                      <Text style={settingsStyles.rowLabel} numberOfLines={1}>
                        {folderNameFromUri(uri)}
                      </Text>
                    </View>
                    <Pressable
                      hitSlop={12}
                      accessibilityRole="button"
                      accessibilityLabel={t('Remove')}
                      onPress={() => removeFolder(uri)}
                    >
                      <Icon name="close" size={20} color={colors.textMuted} />
                    </Pressable>
                  </View>
                ))}
                <SettingRow icon="add" label={t('Add another folder')} onPress={addFolder} />
              </>
            ) : null}
            <SettingRow
              icon="refresh"
              label={rescanning ? t('Rescanning your music…') : t('Rescan')}
              onPress={rescanNow}
            />
            <SettingRow icon="swap-horizontal" label={t('Change source')} onPress={() => openSource.current()} />
            {/* A server account has this in Downloads & offline, which the local
                profile does not get. */}
            <Text style={settingsStyles.sectionTitle}>{t('Storage')}</Text>
            <SettingRow icon="trash-outline" label={t('Clear temporary data')} onPress={clearCache} />
          </>
        ) : (
          <>
            {/* Section 1: App cache refresh — works for all accounts (no admin needed). */}
            <Text style={[settingsStyles.sectionTitle, { marginTop: 0 }]}>{t('Library sync')}</Text>
            <SettingsGroup>
              <Field
                label={t('Sync status')}
                value={
                  syncing
                    ? t('Syncing…')
                    : offline
                      ? t('Offline')
                      : lastSyncAt
                        ? formatDateTime(lastSyncAt, lang)
                        : t('Never synced')
                }
              />
              <SettingRow
                icon="refresh"
                label={syncing ? t('Syncing library…') : t('Sync library')}
                description={t('Refresh albums, artists, songs, and playlists from server')}
                disabled={syncing || offline}
                onPress={syncLibraryNow}
              />
            </SettingsGroup>

            {/* Section 2: Backend media folder scan — may require admin privileges. */}
            <Text style={settingsStyles.sectionTitle}>{t('Server scan')}</Text>
            <SettingsGroup>
              <Field label={t('Scan status')} value={scanStatusValue} />
              {scan?.lastScan && !scan.scanning && Number.isFinite(Date.parse(scan.lastScan)) ? (
                <Field label={t('Last scan')} value={formatDateTime(Date.parse(scan.lastScan), lang)} />
              ) : null}
              {shownScanError ? (
                <Text style={sheetStyles.errorNote} numberOfLines={3}>
                  {shownScanError}
                </Text>
              ) : null}
              <SettingRow
                icon="server-outline"
                label={triggeringScan ? t('Starting server scan…') : t('Trigger server scan')}
                description={t('Ask the server to re-index its media folders (may require admin)')}
                disabled={triggeringScan || offline}
                onPress={scanNow}
              />
            </SettingsGroup>

            {folders.length >= 2 ? (
              <>
                <Text style={settingsStyles.sectionTitle}>{t('Libraries')}</Text>
                <Text style={settingsStyles.sectionDescription}>
                  {t('Choose which libraries appear across the app.')}
                </Text>
                <SwitchList
                  options={folders.map((f) => ({
                    label: f.name,
                    value: !disabled.has(f.id),
                    onChange: (v) => toggleLibrary(f.id, v),
                  }))}
                />
              </>
            ) : null}
          </>
        )}
      </SettingsScroll>

      <SheetModal openRef={openSource}>
        {(close) => (
          <View style={sheetStyles.options}>
            <Text style={sheetStyles.title}>{t('Where should we get your music?')}</Text>

            <Pressable style={sheetStyles.option} onPress={() => close(() => void chooseFolder())}>
              <Icon name="folder-outline" size={26} color={colors.accent} />
              <View style={{ flex: 1 }}>
                <Text style={sheetStyles.optionTitle}>{t('Choose a folder (recommended)')}</Text>
                <Text style={sheetStyles.optionSub}>{t('Only the music in the folder you choose.')}</Text>
              </View>
            </Pressable>

            <Pressable style={sheetStyles.option} onPress={() => close(() => void chooseDevice())}>
              <Icon name="phone-portrait-outline" size={26} color={colors.accent} />
              <View style={{ flex: 1 }}>
                <Text style={sheetStyles.optionTitle}>{t('Scan the whole phone')}</Text>
                <Text style={sheetStyles.optionSub}>{t('All the music on your device.')}</Text>
              </View>
            </Pressable>
          </View>
        )}
      </SheetModal>
    </SettingsPage>
  );
}

const sheetStyles = themed((colors) => ({
  options: { gap: spacing.md },
  title: {
    color: colors.text,
    fontSize: fontSize.lg,
    letterSpacing: tracking.heading,
    fontWeight: '500',
    marginBottom: spacing.xs,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
    backgroundColor: colors.surfaceHighlight,
    borderRadius: radius.md,
    padding: spacing.lg,
  },
  optionTitle: { color: colors.text, fontSize: fontSize.md, fontWeight: '500' },
  optionSub: { color: colors.textSecondary, fontSize: fontSize.sm, marginTop: 2 },
  errorNote: {
    color: colors.danger,
    fontSize: fontSize.xs,
    lineHeight: 16,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
  },
}));
