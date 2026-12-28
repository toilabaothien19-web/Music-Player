/**
 * Settings › Direct LAN & CUE / SACD:
 *   - Manage SMB2/3, WebDAV, and FTP LAN shares (passwords stored in SecureStore)
 *   - Browse folders and stream lossless files directly into the Rust audio ring buffer
 *   - Open local `.cue` sheets (UTF-8 / Shift-JIS) as virtual gapless tracks
 *   - Inspect `.iso` SACD images for SACDMTOC & DST compression status
 */
import * as DocumentPicker from 'expo-document-picker';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, Text, TextInput, View } from 'react-native';

import type { Song } from '@/api/backend';
import {
  SelectList,
  SettingRow,
  SettingsGroup,
  SettingsPage,
  SettingsScroll,
  settingsStyles,
} from '@/components/SettingsUI';
import { useT } from '@/i18n';
import { encodeBasicAuthHeader, setLanHeaders } from '@/lib/lanHeaders';
import { audiophileNative } from '@/store/audiophile';
import { useLanSources, type LanProtocol, type LanSource } from '@/store/lanSources';
import { usePlayerStore } from '@/store/player';
import { useToast } from '@/store/toast';
import { fontSize, radius, spacing, themed, useTheme } from '@/theme';

const PROTO_OPTIONS: { value: LanProtocol; label: string }[] = [
  { value: 'smb', label: 'SMB (v2/v3)' },
  { value: 'webdav', label: 'WebDAV (HTTP/HTTPS)' },
  { value: 'ftp', label: 'FTP' },
];

interface BrowserEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
}

function defaultPort(proto: LanProtocol): number {
  if (proto === 'smb') return 445;
  if (proto === 'ftp') return 21;
  return 8080;
}

function formatBytes(n: number): string {
  if (!n) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export default function LanSourcesSettings() {
  useTheme();
  const t = useT();
  const toast = useToast((s) => s.show);

  const sources = useLanSources((s) => s.sources);
  const hydrate = useLanSources((s) => s.hydrate);
  const addSource = useLanSources((s) => s.addSource);
  const removeSource = useLanSources((s) => s.removeSource);
  const getPassword = useLanSources((s) => s.getPassword);
  const playQueue = usePlayerStore((s) => s.playQueue);

  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<LanProtocol>('smb');
  const [hostOrUrl, setHostOrUrl] = useState('');
  const [portText, setPortText] = useState('445');
  const [share, setShare] = useState('');
  const [domain, setDomain] = useState('');
  const [rootPath, setRootPath] = useState('/');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  const [activeSource, setActiveSource] = useState<LanSource | null>(null);
  const [currentPath, setCurrentPath] = useState('/');
  const [entries, setEntries] = useState<BrowserEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  const browse = async (src: LanSource, path: string) => {
    if (!audiophileNative) {
      toast(t('LAN browsing requires the Android native audio core'));
      return;
    }
    setLoading(true);
    setStatusMessage('');
    setActiveSource(src);
    setCurrentPath(path);
    try {
      const pw = await getPassword(src.id);
      const res = await audiophileNative.lanList({
        protocol: src.protocol,
        hostOrUrl: src.hostOrUrl,
        port: src.port,
        share: src.share ?? '',
        path,
        username: src.username,
        password: pw,
        domain: src.domain ?? '',
      });
      if (res.error) {
        setEntries([]);
        setStatusMessage(res.error);
        toast(res.error);
      } else {
        setEntries(res.entries ?? []);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setEntries([]);
      setStatusMessage(msg);
      toast(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleSaveSource = async () => {
    if (!hostOrUrl.trim()) {
      toast(t('Host or URL is required'));
      return;
    }
    const port = Number.parseInt(portText, 10) || defaultPort(protocol);
    await addSource(
      {
        name: name.trim() || hostOrUrl.trim(),
        protocol,
        hostOrUrl: hostOrUrl.trim(),
        port,
        share: share.trim() || undefined,
        domain: domain.trim() || undefined,
        rootPath: rootPath.trim() || '/',
        username: username.trim(),
      },
      password,
    );
    setAddOpen(false);
    setName('');
    setHostOrUrl('');
    setShare('');
    setDomain('');
    setUsername('');
    setPassword('');
    toast(t('LAN server saved'));
  };

  const playLanEntry = async (src: LanSource, entry: BrowserEntry) => {
    if (!audiophileNative) return;
    const pw = await getPassword(src.id);
    let playUri = '';
    let headers: Record<string, string> = {};

    if (src.protocol === 'smb') {
      const prepared = await audiophileNative.smbPrepareStream({
        host: src.hostOrUrl,
        port: src.port,
        share: src.share ?? '',
        filePath: entry.path,
        username: src.username,
        password: pw,
        domain: src.domain ?? '',
      });
      if (prepared.error || !prepared.url) {
        toast(prepared.error ?? t('Failed to open SMB stream'));
        return;
      }
      playUri = prepared.url;
      headers = prepared.headers ?? {};
    } else if (src.protocol === 'webdav') {
      const base = src.hostOrUrl.replace(/\/+$/, '');
      if (/^https?:\/\//i.test(entry.path)) {
        playUri = entry.path;
      } else {
        const hostRoot = base.match(/^(https?:\/\/[^/]+)/i)?.[1] ?? base;
        playUri = entry.path.startsWith('/') ? `${hostRoot}${entry.path}` : `${base}/${entry.path}`;
      }
      if (src.username || pw) {
        headers = { Authorization: encodeBasicAuthHeader(src.username, pw) };
      }
    } else {
      const normPath = entry.path.startsWith('/') ? entry.path : `/${entry.path}`;
      playUri = `ftp://${src.hostOrUrl}:${src.port}${normPath}`;
      if (src.username || pw) {
        headers = { 'X-Lan-User': src.username, 'X-Lan-Pass': pw };
      }
    }

    setLanHeaders(playUri, headers);
    const song: Song = {
      id: `lan:${src.id}:${entry.path}`,
      title: entry.name.replace(/\.[^.]+$/, ''),
      artist: src.name,
      album: currentPath,
      duration: 0,
      localUri: playUri,
    };
    playQueue([song], 0);
    toast(t('Streaming from {name}', { name: src.name }));
  };

  const handleOpenCue = async () => {
    if (!audiophileNative) {
      toast(t('CUE playback requires the Android native audio core'));
      return;
    }
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['*/*'],
        copyToCacheDirectory: false,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      const uri = picked.assets[0].uri;
      const sheet = await audiophileNative.parseCueFile(uri);
      if (sheet.error || !sheet.tracks?.length) {
        toast(sheet.error ?? t('Invalid CUE sheet'));
        return;
      }
      const queue: Song[] = sheet.tracks.map((tr) => ({
        id: `cue:${tr.uri}`,
        title: tr.title,
        artist: tr.performer || sheet.albumPerformer || '',
        album: sheet.albumTitle || '',
        duration: tr.endMs ? Math.max(0, Math.round((tr.endMs - tr.startMs) / 1000)) : 0,
        track: tr.number,
        localUri: tr.uri,
      }));
      playQueue(queue, 0);
      toast(
        t('Loaded {n} CUE tracks ({enc})', {
          n: queue.length,
          enc: sheet.encoding ?? 'UTF-8',
        }),
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : t('Failed to open CUE sheet'));
    }
  };

  const handleInspectSacd = async () => {
    if (!audiophileNative) {
      toast(t('SACD inspection requires the Android native audio core'));
      return;
    }
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['*/*'],
        copyToCacheDirectory: false,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      const info = await audiophileNative.inspectSacdIso(picked.assets[0].uri);
      setStatusMessage(info.statusMessage);
      toast(info.statusMessage);
    } catch (e) {
      toast(e instanceof Error ? e.message : t('Failed to inspect SACD ISO'));
    }
  };

  const goParent = () => {
    if (!activeSource) return;
    const parts = currentPath.replace(/\/+$/, '').split('/').filter(Boolean);
    parts.pop();
    const next = parts.length > 0 ? `/${parts.join('/')}` : '/';
    void browse(activeSource, next);
  };

  return (
    <SettingsPage title={t('LAN & CUE / SACD')}>
      <SettingsScroll>
        <Text style={settingsStyles.sectionTitle}>{t('Local CUE & SACD')}</Text>
        <SettingsGroup>
          <SettingRow
            icon="albums-outline"
            label={t('Open CUE sheet')}
            description={t('UTF-8 and Shift-JIS virtual track playback')}
            onPress={() => void handleOpenCue()}
          />
          <SettingRow
            icon="disc-outline"
            label={t('Inspect SACD ISO')}
            description={t('Check SACDMTOC header and DST compression')}
            onPress={() => void handleInspectSacd()}
          />
        </SettingsGroup>

        <Text style={settingsStyles.sectionTitle}>{t('LAN servers (SMB / WebDAV / FTP)')}</Text>
        <SettingsGroup>
          {sources.map((src) => (
            <SettingRow
              key={src.id}
              icon="server-outline"
              label={src.name}
              description={`${src.protocol.toUpperCase()} · ${src.hostOrUrl}:${src.port}${src.share ? `/${src.share}` : ''}`}
              right={t('Browse')}
              onPress={() => void browse(src, src.rootPath)}
            />
          ))}
          <SettingRow
            icon="add-circle-outline"
            label={t('Add LAN server')}
            description={t('Passwords are encrypted in Android Keystore')}
            onPress={() => setAddOpen(true)}
          />
        </SettingsGroup>

        {activeSource ? (
          <>
            <Text style={settingsStyles.sectionTitle}>
              {`${activeSource.name} · ${currentPath}`}
            </Text>
            <SettingsGroup>
              <SettingRow
                icon="arrow-up-outline"
                label={t('Parent folder')}
                onPress={goParent}
              />
              <SettingRow
                icon="trash-outline"
                label={t('Remove this LAN server')}
                onPress={() => {
                  void removeSource(activeSource.id);
                  setActiveSource(null);
                  setEntries([]);
                }}
              />
              {loading ? (
                <View style={styles.loadingBox}>
                  <ActivityIndicator />
                </View>
              ) : (
                entries.map((entry) => (
                  <SettingRow
                    key={entry.path}
                    icon={entry.isDir ? 'folder-outline' : 'musical-note-outline'}
                    label={entry.name}
                    description={entry.isDir ? t('Folder') : formatBytes(entry.sizeBytes)}
                    onPress={() => {
                      if (entry.isDir) {
                        void browse(activeSource, entry.path);
                      } else {
                        void playLanEntry(activeSource, entry);
                      }
                    }}
                  />
                ))
              )}
            </SettingsGroup>
          </>
        ) : null}

        {statusMessage ? (
          <View style={styles.statusBox}>
            <Text style={styles.statusText}>{statusMessage}</Text>
          </View>
        ) : null}
      </SettingsScroll>

      <Modal visible={addOpen} transparent animationType="fade" onRequestClose={() => setAddOpen(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{t('Add LAN server')}</Text>
            <SelectList
              label={t('Protocol')}
              options={PROTO_OPTIONS}
              value={protocol}
              onChange={(p) => {
                setProtocol(p);
                setPortText(String(defaultPort(p)));
              }}
            />
            <TextInput
              style={styles.input}
              placeholder={t('Display name')}
              placeholderTextColor="#6B7280"
              value={name}
              onChangeText={setName}
            />
            <TextInput
              style={styles.input}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={
                protocol === 'webdav'
                  ? 'http://192.168.1.10:8080/dav'
                  : '192.168.1.10'
              }
              placeholderTextColor="#6B7280"
              value={hostOrUrl}
              onChangeText={setHostOrUrl}
            />
            <View style={styles.row}>
              <TextInput
                style={[styles.input, styles.half]}
                keyboardType="number-pad"
                placeholder={t('Port')}
                placeholderTextColor="#6B7280"
                value={portText}
                onChangeText={setPortText}
              />
              {protocol === 'smb' ? (
                <TextInput
                  style={[styles.input, styles.half]}
                  autoCapitalize="none"
                  placeholder={t('SMB share name')}
                  placeholderTextColor="#6B7280"
                  value={share}
                  onChangeText={setShare}
                />
              ) : (
                <TextInput
                  style={[styles.input, styles.half]}
                  autoCapitalize="none"
                  placeholder="/"
                  placeholderTextColor="#6B7280"
                  value={rootPath}
                  onChangeText={setRootPath}
                />
              )}
            </View>
            <TextInput
              style={styles.input}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={t('Username (optional)')}
              placeholderTextColor="#6B7280"
              value={username}
              onChangeText={setUsername}
            />
            <TextInput
              style={styles.input}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={t('Password (optional)')}
              placeholderTextColor="#6B7280"
              value={password}
              onChangeText={setPassword}
            />
            <View style={styles.modalActions}>
              <Pressable onPress={() => setAddOpen(false)} style={styles.modalBtn}>
                <Text style={styles.modalBtnText}>{t('Cancel')}</Text>
              </Pressable>
              <Pressable
                onPress={() => void handleSaveSource()}
                style={[styles.modalBtn, styles.modalBtnPrimary]}
              >
                <Text style={styles.modalBtnText}>{t('Save')}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </SettingsPage>
  );
}

const styles = themed((colors) => ({
  loadingBox: {
    padding: spacing.lg,
    alignItems: 'center',
  },
  statusBox: {
    backgroundColor: colors.cardHighlight,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  statusText: {
    color: colors.textMuted,
    fontSize: fontSize.sm,
    lineHeight: 18,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.65)',
    justifyContent: 'center',
    padding: spacing.lg,
  },
  modalCard: {
    backgroundColor: colors.card,
    borderRadius: radius.lg,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  modalTitle: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: '600',
    marginBottom: spacing.xs,
  },
  input: {
    backgroundColor: colors.cardHighlight,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    color: colors.text,
    fontSize: fontSize.sm,
  },
  row: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  half: {
    flex: 1,
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  modalBtn: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.cardHighlight,
  },
  modalBtnPrimary: {
    backgroundColor: colors.accent,
  },
  modalBtnText: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '600',
  },
}));
