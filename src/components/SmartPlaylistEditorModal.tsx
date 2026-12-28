/**
 * Mobile-friendly visual rule builder modal for creating/editing Smart Playlists.
 * Live-evaluates matching track count against the current unified song pool.
 */
import { useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { Song } from '@/api/subsonic';
import Icon from '@/components/Icon';
import { useT } from '@/i18n';
import { haptic } from '@/lib/haptics';
import { serverProfileKey } from '@/lib/profileIdentity';
import { serverName } from '@/lib/serverLogo';
import {
  ALL_SMART_FIELDS,
  ALL_SMART_SORTS,
  evaluateSmartPlaylist,
  operatorsForField,
  type SmartPlaylist,
  type SmartRule,
  type SmartRuleField,
  type SmartRuleOp,
  type SmartSortBy,
} from '@/lib/smartPlaylistEngine';
import { useAuthStore } from '@/store/auth';
import { colors, fontSize, radius, spacing, themed, useTheme } from '@/theme';

type TranslateFn = (key: string) => string;

function fieldLabel(field: SmartRuleField, t: TranslateFn): string {
  switch (field) {
    case 'genre': return t('Genre');
    case 'artist': return t('Artist');
    case 'album': return t('Album');
    case 'codec': return t('Codec');
    case 'bitDepth': return t('Bit depth');
    case 'sampleRate': return t('Sample rate');
    case 'rating': return t('Rating');
    case 'favorited': return t('Favorites');
    case 'year': return t('Year');
    case 'playCount': return t('Play count');
    case 'notPlayedDays': return t('Not played (days)');
    case 'addedWithinDays': return t('Added within (days)');
    case 'serverKey': return t('Server');
  }
}

function opLabel(op: SmartRuleOp, t: TranslateFn): string {
  switch (op) {
    case 'contains': return t('contains');
    case 'equals': return t('equals');
    case 'gte': return '≥';
    case 'lte': return '≤';
    case 'between': return t('between');
    case 'isTrue': return t('Yes');
    case 'isFalse': return t('No');
  }
}

function sortLabel(sort: SmartSortBy, t: TranslateFn): string {
  switch (sort) {
    case 'added': return t('Recently added');
    case 'played': return t('Recently played');
    case 'playCount': return t('Play count');
    case 'rating': return t('Rating');
    case 'sampleRate': return t('Sample rate');
    case 'bitDepth': return t('Bit depth');
    case 'year': return t('Year');
    case 'title': return t('Title');
    case 'artist': return t('Artist');
    case 'album': return t('Album');
    case 'random': return t('Shuffle');
  }
}

function isNumericField(field: SmartRuleField): boolean {
  return (
    field === 'bitDepth' ||
    field === 'sampleRate' ||
    field === 'rating' ||
    field === 'year' ||
    field === 'playCount' ||
    field === 'notPlayedDays' ||
    field === 'addedWithinDays'
  );
}

function newRule(field: SmartRuleField = 'bitDepth'): SmartRule {
  const ops = operatorsForField(field);
  return {
    id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    field,
    op: ops[0],
    value: field === 'bitDepth' ? 24 : field === 'sampleRate' ? 48000 : field === 'favorited' ? true : '',
  };
}

export function SmartPlaylistEditorModal({
  visible,
  initial,
  songPool,
  onClose,
  onSave,
}: {
  visible: boolean;
  initial?: SmartPlaylist | null;
  songPool: Song[];
  onClose: () => void;
  onSave: (draft: Omit<SmartPlaylist, 'id' | 'createdAt' | 'updatedAt'>) => void;
}) {
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      {visible ? (
        <SmartPlaylistEditorForm
          key={initial?.id ?? 'new'}
          initial={initial}
          songPool={songPool}
          onClose={onClose}
          onSave={onSave}
        />
      ) : null}
    </Modal>
  );
}

function SmartPlaylistEditorForm({
  initial,
  songPool,
  onClose,
  onSave,
}: {
  initial?: SmartPlaylist | null;
  songPool: Song[];
  onClose: () => void;
  onSave: (draft: Omit<SmartPlaylist, 'id' | 'createdAt' | 'updatedAt'>) => void;
}) {
  useTheme();
  const t = useT();
  const insets = useSafeAreaInsets();
  const activeServers = useAuthStore.getState().getActiveServerAuths();
  const primaryServerKey = activeServers[0] ? serverProfileKey(activeServers[0]) : undefined;

  const [name, setName] = useState(initial ? initial.name : '');
  const [matchMode, setMatchMode] = useState<'all' | 'any'>(initial ? initial.matchMode : 'all');
  const [rules, setRules] = useState<SmartRule[]>(() =>
    initial
      ? initial.rules.length > 0
        ? initial.rules.map((r) => ({ ...r }))
        : []
      : [newRule('bitDepth')],
  );
  const [sortBy, setSortBy] = useState<SmartSortBy>(initial ? initial.sortBy : 'added');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(initial ? initial.sortDir : 'desc');
  const [limitText, setLimitText] = useState(
    initial ? (initial.limit ? String(initial.limit) : '') : '100',
  );

  const initialId = initial?.id ?? 'preview';
  const initialAutoCache = initial?.autoCache ?? false;
  const initialMaxCacheMb = initial?.maxCacheMb ?? 1024;

  const draft = useMemo<SmartPlaylist>(() => {
    const parsedLimit = parseInt(limitText, 10);
    return {
      id: initialId,
      name: name.trim() || t('Smart playlist'),
      matchMode,
      rules,
      sortBy,
      sortDir,
      limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined,
      autoCache: initialAutoCache,
      maxCacheMb: initialMaxCacheMb,
      createdAt: 0,
      updatedAt: 0,
    };
  }, [initialId, initialAutoCache, initialMaxCacheMb, name, matchMode, rules, sortBy, sortDir, limitText, t]);

  const matchCount = useMemo(
    () => evaluateSmartPlaylist(draft, songPool, { primaryServerKey }).length,
    [draft, songPool, primaryServerKey],
  );

  const updateRule = (id: string, patch: Partial<SmartRule>) => {
    setRules((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const nextField = patch.field ?? r.field;
        const validOps = operatorsForField(nextField);
        const nextOp = patch.op && validOps.includes(patch.op)
          ? patch.op
          : validOps.includes(r.op)
            ? r.op
            : validOps[0];
        return { ...r, ...patch, field: nextField, op: nextOp };
      }),
    );
  };

  const handleSave = () => {
    haptic('light');
    onSave({
      name: draft.name,
      matchMode: draft.matchMode,
      rules: draft.rules,
      sortBy: draft.sortBy,
      sortDir: draft.sortDir,
      limit: draft.limit,
      autoCache: draft.autoCache,
      maxCacheMb: draft.maxCacheMb,
    });
    onClose();
  };

  return (
      <View style={[styles.root, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={styles.topBar}>
          <Pressable hitSlop={10} onPress={onClose}>
            <Text style={styles.cancelText}>{t('Cancel')}</Text>
          </Pressable>
          <Text style={styles.title} numberOfLines={1}>
            {initial ? t('Edit smart playlist') : t('New smart playlist')}
          </Text>
          <Pressable hitSlop={10} onPress={handleSave}>
            <Text style={styles.saveText}>{t('Save')}</Text>
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          <View style={styles.previewBadge}>
            <Icon name="sparkles" size={16} color={colors.accent} />
            <Text style={styles.previewText}>
              {t('{count} matching songs', { count: matchCount })}
            </Text>
          </View>

          <Text style={styles.label}>{t('Playlist name')}</Text>
          <TextInput
            style={styles.input}
            placeholder={t('Smart playlist')}
            placeholderTextColor={colors.textMuted}
            value={name}
            onChangeText={setName}
          />

          <Text style={styles.label}>{t('Match mode')}</Text>
          <View style={styles.chipRow}>
            <Pressable
              style={[styles.chip, matchMode === 'all' && styles.chipActive]}
              onPress={() => setMatchMode('all')}
            >
              <Text style={[styles.chipText, matchMode === 'all' && styles.chipTextActive]}>
                {t('All rules')}
              </Text>
            </Pressable>
            <Pressable
              style={[styles.chip, matchMode === 'any' && styles.chipActive]}
              onPress={() => setMatchMode('any')}
            >
              <Text style={[styles.chipText, matchMode === 'any' && styles.chipTextActive]}>
                {t('Any rule')}
              </Text>
            </Pressable>
          </View>

          <View style={styles.sectionHeader}>
            <Text style={styles.label}>{t('Rules')}</Text>
            <Pressable
              style={styles.addBtn}
              onPress={() => setRules((prev) => [...prev, newRule('genre')])}
            >
              <Icon name="add" size={16} color={colors.accent} />
              <Text style={styles.addBtnText}>{t('Add rule')}</Text>
            </Pressable>
          </View>

          {rules.map((rule) => {
            const ops = operatorsForField(rule.field);
            const numeric = isNumericField(rule.field);
            return (
              <View key={rule.id} style={styles.ruleCard}>
                <View style={styles.ruleTop}>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRowInline}>
                    {ALL_SMART_FIELDS.map((f) => (
                      <Pressable
                        key={f}
                        style={[styles.smallChip, rule.field === f && styles.chipActive]}
                        onPress={() => updateRule(rule.id, { field: f })}
                      >
                        <Text style={[styles.smallChipText, rule.field === f && styles.chipTextActive]}>
                          {fieldLabel(f, t)}
                        </Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                  <Pressable
                    hitSlop={8}
                    onPress={() => setRules((prev) => prev.filter((item) => item.id !== rule.id))}
                  >
                    <Icon name="trash-outline" size={18} color={colors.textMuted} />
                  </Pressable>
                </View>

                <View style={styles.chipRow}>
                  {ops.map((op) => (
                    <Pressable
                      key={op}
                      style={[styles.smallChip, rule.op === op && styles.chipActive]}
                      onPress={() => updateRule(rule.id, { op })}
                    >
                      <Text style={[styles.smallChipText, rule.op === op && styles.chipTextActive]}>
                        {opLabel(op, t)}
                      </Text>
                    </Pressable>
                  ))}
                </View>

                {rule.field === 'favorited' ? null : rule.field === 'serverKey' ? (
                  <View style={styles.chipRow}>
                    {activeServers.map((srv) => {
                      const key = serverProfileKey(srv);
                      const selected = String(rule.value ?? '') === key;
                      return (
                        <Pressable
                          key={key}
                          style={[styles.smallChip, selected && styles.chipActive]}
                          onPress={() => updateRule(rule.id, { value: key })}
                        >
                          <Text style={[styles.smallChipText, selected && styles.chipTextActive]}>
                            {`${serverName(srv.serverType)} · ${srv.username}`}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : rule.op === 'between' ? (
                  <View style={styles.rangeRow}>
                    <TextInput
                      style={[styles.input, styles.rangeInput]}
                      keyboardType="numeric"
                      placeholder="1990"
                      placeholderTextColor={colors.textMuted}
                      value={rule.value != null ? String(rule.value) : ''}
                      onChangeText={(txt) => updateRule(rule.id, { value: txt ? Number(txt) : '' })}
                    />
                    <Text style={styles.rangeDash}>–</Text>
                    <TextInput
                      style={[styles.input, styles.rangeInput]}
                      keyboardType="numeric"
                      placeholder="2026"
                      placeholderTextColor={colors.textMuted}
                      value={rule.valueTo != null ? String(rule.valueTo) : ''}
                      onChangeText={(txt) => updateRule(rule.id, { valueTo: txt ? Number(txt) : undefined })}
                    />
                  </View>
                ) : (
                  <TextInput
                    style={styles.input}
                    keyboardType={numeric ? 'numeric' : 'default'}
                    placeholder={
                      rule.field === 'codec'
                        ? 'FLAC, DSD, ALAC, MP3...'
                        : rule.field === 'sampleRate'
                          ? '48000 / 96000'
                          : rule.field === 'bitDepth'
                            ? '24'
                            : t('Value')
                    }
                    placeholderTextColor={colors.textMuted}
                    value={rule.value != null ? String(rule.value) : ''}
                    onChangeText={(txt) =>
                      updateRule(rule.id, {
                        value: numeric ? (txt === '' ? '' : Number(txt)) : txt,
                      })
                    }
                  />
                )}
              </View>
            );
          })}

          <Text style={styles.label}>{t('Sort by')}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRowInline}>
            {ALL_SMART_SORTS.map((s) => (
              <Pressable
                key={s}
                style={[styles.chip, sortBy === s && styles.chipActive]}
                onPress={() => setSortBy(s)}
              >
                <Text style={[styles.chipText, sortBy === s && styles.chipTextActive]}>
                  {sortLabel(s, t)}
                </Text>
              </Pressable>
            ))}
          </ScrollView>

          {sortBy !== 'random' ? (
            <View style={[styles.chipRow, { marginTop: spacing.sm }]}>
              <Pressable
                style={[styles.smallChip, sortDir === 'desc' && styles.chipActive]}
                onPress={() => setSortDir('desc')}
              >
                <Text style={[styles.smallChipText, sortDir === 'desc' && styles.chipTextActive]}>
                  {t('Descending')}
                </Text>
              </Pressable>
              <Pressable
                style={[styles.smallChip, sortDir === 'asc' && styles.chipActive]}
                onPress={() => setSortDir('asc')}
              >
                <Text style={[styles.smallChipText, sortDir === 'asc' && styles.chipTextActive]}>
                  {t('Ascending')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          <Text style={styles.label}>{t('Song limit')}</Text>
          <TextInput
            style={styles.input}
            keyboardType="numeric"
            placeholder={t('Unlimited')}
            placeholderTextColor={colors.textMuted}
            value={limitText}
            onChangeText={setLimitText}
          />
        </ScrollView>
      </View>
  );
}

const styles = themed((colors) => ({
  root: { flex: 1, backgroundColor: colors.page },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  title: { flex: 1, textAlign: 'center', color: colors.text, fontSize: fontSize.md, fontWeight: '700', marginHorizontal: spacing.sm },
  cancelText: { color: colors.textSecondary, fontSize: fontSize.md },
  saveText: { color: colors.accent, fontSize: fontSize.md, fontWeight: '700' },
  body: { padding: spacing.lg, gap: spacing.sm, paddingBottom: 60 },
  previewBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.pill,
    backgroundColor: colors.accent + '22',
    marginBottom: spacing.xs,
  },
  previewText: { color: colors.accent, fontSize: fontSize.sm, fontWeight: '700' },
  label: { color: colors.textSecondary, fontSize: fontSize.xs, fontWeight: '600', marginTop: spacing.md, textTransform: 'uppercase' },
  input: {
    backgroundColor: colors.surface,
    color: colors.text,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    fontSize: fontSize.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: spacing.md },
  addBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 4, paddingHorizontal: 8 },
  addBtnText: { color: colors.accent, fontSize: fontSize.sm, fontWeight: '600' },
  ruleCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  ruleTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs + 2 },
  chipRowInline: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs + 2 },
  chip: { paddingVertical: 7, paddingHorizontal: 12, borderRadius: radius.pill, backgroundColor: colors.cardHighlight },
  smallChip: { paddingVertical: 5, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: colors.cardHighlight },
  chipActive: { backgroundColor: colors.accent },
  chipText: { color: colors.textSecondary, fontSize: fontSize.sm, fontWeight: '500' },
  smallChipText: { color: colors.textSecondary, fontSize: fontSize.xs, fontWeight: '600' },
  chipTextActive: { color: colors.onAccent },
  rangeRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  rangeInput: { flex: 1 },
  rangeDash: { color: colors.textSecondary, fontSize: fontSize.md },
}));
