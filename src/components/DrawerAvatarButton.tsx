/**
 * Circular profile avatar button placed at the top-left of Home, Search, and
 * Library to open the left slide-out navigation drawer.
 */
import { Pressable } from 'react-native';

import { ProfileAvatar } from '@/components/ProfileAvatar';
import { useT } from '@/i18n';
import { haptic } from '@/lib/haptics';
import { useAuthStore } from '@/store/auth';
import { avatarKey } from '@/store/avatars';
import { useDrawer } from '@/store/drawer';
import { useTheme } from '@/theme';

export function DrawerAvatarButton({ size = 34 }: { size?: number }) {
  useTheme();
  const t = useT();
  const auth = useAuthStore((s) => s.auth);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('Profile')}
      hitSlop={8}
      style={({ pressed }) => (pressed ? { opacity: 0.72 } : undefined)}
      onPress={() => {
        haptic('light');
        useDrawer.getState().openDrawer();
      }}
    >
      <ProfileAvatar
        photoKey={avatarKey(auth)}
        name={auth?.username}
        serverType={auth?.serverType}
        size={size}
        auth={auth}
      />
    </Pressable>
  );
}
