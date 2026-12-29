/**
 * One profile, every music source: servers saved on this device plus the
 * phone's own files. Turning a server on mixes it into browse, search and the
 * unified library. Primary is the one Jam and new server playlists write to.
 */
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Pressable, Switch, Text, View } from 'react-native';

import Icon from '@/components/Icon';
import { ProfileAvatar } from '@/components/ProfileAvatar';
import {
  SettingRow,
  SettingsGroup,
  SettingsPage,
  SettingsScroll,
  settingsStyles,
} from '@/components/SettingsUI';
import { useT, type TFunction } from '@/i18n';
import { requestAddProfile } from '@/lib/loginIntent';
import { isActiveProfile, serverKeyListed, serverProfileKey } from '@/lib/profileIdentity';
import { accountLabel } from '@/lib/serverLogo';
import {
  type OfflineProfile,
  type ServerProfile,
  useAuthStore,
} from '@/store/auth';
import { avatarKey } from '@/store/avatars';
import { type ServerSyncStatus, useLibraryMirror } from '@/store/libraryMirror';
import { useToast } from '@/store/toast';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

function kindLabel(type: string | undefined): string {
  switch (type) {
    case 'jellyfin':
      return 'Jellyfin';
    case 'navidrome':
      return 'Navidrome';
    case 'opensubsonic':
      return 'OpenSubsonic';
    case 'ampache':
      return 'Ampache';
    default:
      return 'Subsonic';
  }
}

function syncLine(status: ServerSyncStatus | undefined, t: TFunction): string {
  if (!status || status.state === 'idle') return t('Not synced yet');
  if (status.state === 'syncing') return t('Syncing…');
  if (status.state === 'ok') return t('Synced');
  return t('Offline');
}

export default function MusicSourcesScreen() {
  useTheme();
  const t = useT();
  const router = useRouter();
  const toast = useToast((s) => s.show);
  const profiles = useAuthStore((s) => s.profiles);
  const auth = useAuthStore((s) => s.auth);
  const offline = useAuthStore((s) => s.offline);
  const offlineSource = useAuthStore((s) => s.offlineSource);
  const activeServerKeys = useAuthStore((s) => s.activeServerKeys);
  const includeLocal = useAuthStore((s) => s.includeLocalSource);
  const toggleActiveServer = useAuthStore((s) => s.toggleActiveServer);
  const setIncludeLocalSource = useAuthStore((s) => s.setIncludeLocalSource);
  const switchProfile = useAuthStore((s) => s.switchProfile);
  const logout = useAuthStore((s) => s.logout);
  const serverStatus = useLibraryMirror((s) => s.serverStatus);
  const syncAll = useLibraryMirror((s) => s.syncAllActiveServers);
  const [syncing, setSyncing] = useState(false);

  const session = { auth, offline, offlineSource };
  const servers = profiles.filter((p): p is ServerProfile => p._type === 'server');
  const localProfile = profiles.find((p): p is OfflineProfile => p._type === 'offline');
  const localIsSession = !!localProfile && isActiveProfile(localProfile, session);
  const anySyncing = syncing || Object.values(serverStatus).some((s) => s.state === 'syncing');

  async function makePrimary(profile: ServerProfile) {
    const key = serverProfileKey(profile);
    const st = useAuthStore.getState();
    const primary = st.auth ? serverProfileKey(st.auth) : null;
    try {
      if (primary && primary !== key && !serverKeyListed(st.activeServerKeys, key)) {
        await st.toggleActiveServer(profile);
      }
      const mode = await switchProfile(profile);
      if (mode === 'offline') toast(t('Offline'));
    } catch {
      toast(t("Couldn't sign in; check the account"));
    }
  }

  async function toggleServer(profile: ServerProfile, next: boolean) {
    const key = serverProfileKey(profile);
    const primary = auth ? serverProfileKey(auth) : null;
    const on = primary === key || serverKeyListed(activeServerKeys, key);
    if (next === on) return;
    if (!next && primary === key) return;
    await toggleActiveServer(profile);
    if (next) void useLibraryMirror.getState().syncAllActiveServers();
  }

  return (
    <SettingsPage title={t('Music sources')}>
      <SettingsScroll>
        <Text style={styles.intro}>
          {t('Servers and this device, in one library. At least one stays on.')}
        </Text>

        <Text style={settingsStyles.sectionTitle}>{t('Music sources')}</Text>
        <SettingsGroup>
          {servers.map((p) => {
            const key = serverProfileKey(p);
            const primary = !!auth && isActiveProfile(p, session);
            const on = primary || serverKeyListed(activeServerKeys, key);
            const status = serverStatus[key];
            return (
              <View key={key} style={styles.row}>
                <ProfileAvatar
                  photoKey={avatarKey(p)}
                  name={p.username}
                  serverType={p.serverType}
                  size={40}
                  auth={p}
                />
                <View style={styles.flex}>
                  <Text style={styles.name} numberOfLines={1}>
                    {accountLabel(p)}
                  </Text>
                  <Text style={styles.kind} numberOfLines={1}>
                    {kindLabel(p.serverType)}
                    {primary ? ` · ${t('Primary')}` : on ? ` · ${t('Also active')}` : ''}
                  </Text>
                  <Text style={styles.status} numberOfLines={1}>
                    {syncLine(status, t)}
                  </Text>
                  {primary ? null : (
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={6}
                      onPress={() => void makePrimary(p)}
                      style={styles.primaryBtn}
                    >
                      <Text style={styles.primaryText}>{t('Make primary')}</Text>
                    </Pressable>
                  )}
                </View>
                <Switch
                  value={on}
                  disabled={primary}
                  onValueChange={(value) => void toggleServer(p, value)}
                  trackColor={{ true: colors.accent, false: colors.highlight }}
                />
              </View>
            );
          })}
          <View style={styles.row}>
            <View style={styles.localIcon}>
              <Icon name="phone-portrait-outline" size={20} color={colors.text} />
            </View>
            <View style={styles.flex}>
              <Text style={styles.name} numberOfLines={1}>
                {t('Local')}
              </Text>
              <Text style={styles.kind} numberOfLines={1}>
                {t('Music on your device')}
                {localIsSession ? ` · ${t('Primary')}` : ''}
              </Text>
              {localProfile && !localIsSession ? (
                <Pressable
                  accessibilityRole="button"
                  hitSlop={6}
                  onPress={() => {
                    void switchProfile(localProfile).then(
                      (mode) => {
                        if (mode === 'offline') toast(t('Offline'));
                      },
                      () => toast(t("Couldn't sign in; check the account")),
                    );
                  }}
                  style={styles.primaryBtn}
                >
                  <Text style={styles.primaryText}>{t('Make primary')}</Text>
                </Pressable>
              ) : null}
            </View>
            <Switch
              value={localIsSession || includeLocal !== false}
              disabled={localIsSession || !auth}
              onValueChange={(value) => void setIncludeLocalSource(value)}
              trackColor={{ true: colors.accent, false: colors.highlight }}
            />
          </View>
        </SettingsGroup>

        <SettingsGroup>
          <SettingRow
            icon="add"
            label={t('Add music source')}
            description={t('Jellyfin, Navidrome, Subsonic, and this device')}
            onPress={() => {
              const current = profiles.find((p) => isActiveProfile(p, session)) ?? null;
              requestAddProfile(current);
              void logout();
            }}
          />
          <SettingRow
            icon="refresh"
            label={t('Sync all')}
            description={anySyncing ? t('Syncing library…') : undefined}
            disabled={anySyncing || !auth || offline}
            onPress={() => {
              setSyncing(true);
              void syncAll().finally(() => setSyncing(false));
            }}
          />
          <SettingRow
            icon="server-outline"
            label={t('LAN & CUE / SACD')}
            description={t('SMB, WebDAV, FTP, CUE sheets, SACD ISO')}
            chevron
            onPress={() => router.push('/settings/lan-sources')}
          />
        </SettingsGroup>
        {anySyncing ? (
          <ActivityIndicator color={colors.accent} style={styles.spinner} />
        ) : null}
      </SettingsScroll>
    </SettingsPage>
  );
}

const styles = themed((colors) => ({
  intro: {
    color: colors.textSecondary,
    fontSize: fontSize.sm,
    lineHeight: 20,
    marginBottom: spacing.md,
    paddingHorizontal: spacing.xs,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    minHeight: 72,
  },
  flex: { flex: 1, minWidth: 0 },
  name: { color: colors.text, fontSize: fontSize.md, fontWeight: '500' },
  kind: { color: colors.textSecondary, fontSize: fontSize.sm, marginTop: 2 },
  status: { color: colors.textMuted, fontSize: fontSize.xs, marginTop: 2 },
  primaryBtn: { alignSelf: 'flex-start', marginTop: 6 },
  primaryText: { color: colors.accent, fontSize: fontSize.sm, fontWeight: '600' },
  localIcon: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    backgroundColor: colors.cardHighlight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spinner: { marginTop: spacing.md },
}));
