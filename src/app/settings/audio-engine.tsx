/**
 * Settings › Audio Engine & USB DAC:
 *   - Output mode selector (Auto, USB Exclusive UAPP, Android Direct / Bit-Perfect, AAudio, OpenSL ES, AudioTrack)
 *   - USB DAC detection, connect/disconnect, auto-switch, hardware volume (dB)
 *   - Bit-Perfect mode switch (100% DSP bypass)
 *   - 64-bit Parametric EQ editor + AutoEQ / EqualizerAPO text preset import
 *   - Channel balance (L/R) & Safe Volume on new DAC
 *   - Signal Path & Diagnostics (pipeline stages, UAC descriptor tree + Copy log, 440 Hz test tone)
 */
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { router, useIsFocused } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  FlatList,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import Icon from '@/components/Icon';
import {
  SelectList,
  SettingRow,
  SettingsGroup,
  SettingsPage,
  SettingsScroll,
  settingsStyles,
  SliderRow,
  SwitchList,
} from '@/components/SettingsUI';
import { useT } from '@/i18n';
import { isDigitalVolumeBlockingBitPerfect } from '@/lib/audiophileVolume';
import {
  AUTOEQ_APP_URL,
  fetchPresetText,
  loadAutoEqCatalog,
  readCustomSourceUrl,
  searchCatalog,
  SQUIGLINK_URL,
  writeCustomSourceUrl,
  type CatalogEntry,
} from '@/lib/autoeqCatalog';
import { getPlaybackLogs, mergeSanitizedLogs, subscribePlaybackLogs } from '@/lib/playbackLog';
import {
  useAudiophile,
  type CrossfeedPreset,
  type OutputMode,
  type PeqFilterType,
} from '@/store/audiophile';
import { useSettings } from '@/store/settings';
import { useToast } from '@/store/toast';
import { fontSize, radius, spacing, themed, useTheme } from '@/theme';

const OUTPUT_MODES: { value: OutputMode; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'usb_exclusive', label: 'USB Exclusive (UAPP)' },
  { value: 'android_direct', label: 'Android Direct / Bit-Perfect' },
  { value: 'aaudio', label: 'AAudio' },
  { value: 'opensl_es', label: 'OpenSL ES' },
  { value: 'audio_track', label: 'AudioTrack' },
];

const SAFE_VOLUMES: { value: number; label: string }[] = [
  { value: -30, label: '-30 dB' },
  { value: -24, label: '-24 dB' },
  { value: -20, label: '-20 dB' },
  { value: -15, label: '-15 dB' },
];

const TARGET_RATES: { value: number; label: string }[] = [
  { value: 0, label: 'Native' },
  { value: 44100, label: '44.1 kHz' },
  { value: 48000, label: '48 kHz' },
  { value: 96000, label: '96 kHz' },
  { value: 192000, label: '192 kHz' },
];

const VOLUME_STEPS: { value: number; label: string }[] = [
  { value: 0.5, label: '0.5 dB' },
  { value: 1.0, label: '1.0 dB' },
  { value: 2.0, label: '2.0 dB' },
];

const CROSSFEED_PRESETS: { value: CrossfeedPreset; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'default', label: 'Default' },
  { value: 'chu_moy', label: 'Chu Moy' },
  { value: 'jan_meier', label: 'Jan Meier' },
  { value: 'custom', label: 'Custom' },
];

const SKIP_SILENCE_MS: { value: number; label: string }[] = [
  { value: 150, label: '150 ms' },
  { value: 300, label: '300 ms' },
  { value: 500, label: '500 ms' },
  { value: 1000, label: '1000 ms' },
];

const FILTER_TYPES: PeqFilterType[] = ['PK', 'LSC', 'HSC', 'LP', 'HP'];

function formatDb(v: number): string {
  return `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`;
}

function formatBalance(v: number): string {
  if (Math.abs(v) < 0.01) return 'Center';
  const pct = Math.round(Math.abs(v) * 100);
  return v < 0 ? `L ${pct}%` : `R ${pct}%`;
}

function formatFreq(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(hz % 1000 === 0 ? 0 : 1)} kHz` : `${Math.round(hz)} Hz`;
}

export default function AudioEngineSettings() {
  useTheme();
  const t = useT();
  const toast = useToast((s) => s.show);
  const insets = useSafeAreaInsets();

  const nativeAvailable = useAudiophile((s) => s.nativeAvailable);
  const replayGain = useSettings((s) => s.replayGain);
  const outputMode = useAudiophile((s) => s.outputMode);
  const autoSwitchUsbDac = useAudiophile((s) => s.autoSwitchUsbDac);
  const bitPerfect = useAudiophile((s) => s.bitPerfect);
  const peqEnabled = useAudiophile((s) => s.peqEnabled);
  const peqPreampDb = useAudiophile((s) => s.peqPreampDb);
  const peqFilters = useAudiophile((s) => s.peqFilters);
  const channelBalance = useAudiophile((s) => s.channelBalance);
  const targetSampleRate = useAudiophile((s) => s.targetSampleRate);
  const safeVolumeOnNewDac = useAudiophile((s) => s.safeVolumeOnNewDac);
  const safeVolumeDb = useAudiophile((s) => s.safeVolumeDb);
  const autoDeviceEqEnabled = useAudiophile((s) => s.autoDeviceEqEnabled);
  const devicePresets = useAudiophile((s) => s.devicePresets);
  const activeDeviceLabel = useAudiophile((s) => s.activeDeviceLabel);
  const volumeButtonControlEnabled = useAudiophile((s) => s.volumeButtonControlEnabled);
  const volumeStepDb = useAudiophile((s) => s.volumeStepDb);
  const volumeControlMode = useAudiophile((s) => s.volumeControlMode);
  const askUsbVolumeOnConnect = useAudiophile((s) => s.askUsbVolumeOnConnect);
  const crossfeedPreset = useAudiophile((s) => s.crossfeedPreset);
  const crossfeedCutoffHz = useAudiophile((s) => s.crossfeedCutoffHz);
  const crossfeedFeedDb = useAudiophile((s) => s.crossfeedFeedDb);
  const convolverEnabled = useAudiophile((s) => s.convolverEnabled);
  const convolverIrPath = useAudiophile((s) => s.convolverIrPath);
  const convolverIrName = useAudiophile((s) => s.convolverIrName);
  const skipSilenceEnabled = useAudiophile((s) => s.skipSilenceEnabled);
  const skipSilenceThresholdDb = useAudiophile((s) => s.skipSilenceThresholdDb);
  const skipSilenceMinMs = useAudiophile((s) => s.skipSilenceMinMs);
  const crossfadeSec = useAudiophile((s) => s.crossfadeSec);
  const playbackSpeed = useAudiophile((s) => s.playbackSpeed);
  const detectedDacs = useAudiophile((s) => s.detectedDacs);
  const connectedDac = useAudiophile((s) => s.connectedDac);
  const hardwareVolumeDb = useAudiophile((s) => s.hardwareVolumeDb);
  const sliderResetSeq = useAudiophile((s) => s.sliderResetSeq);
  const testToneEnabled = useAudiophile((s) => s.testToneEnabled);
  const signalPath = useAudiophile((s) => s.signalPath);
  const diagnostics = useAudiophile((s) => s.diagnostics);
  const lastError = useAudiophile((s) => s.lastError);

  const setOutputMode = useAudiophile((s) => s.setOutputMode);
  const setAutoSwitchUsbDac = useAudiophile((s) => s.setAutoSwitchUsbDac);
  const setBitPerfect = useAudiophile((s) => s.setBitPerfect);
  const setPeqEnabled = useAudiophile((s) => s.setPeqEnabled);
  const setPeqPreampDb = useAudiophile((s) => s.setPeqPreampDb);
  const updatePeqBand = useAudiophile((s) => s.updatePeqBand);
  const addPeqBand = useAudiophile((s) => s.addPeqBand);
  const removePeqBand = useAudiophile((s) => s.removePeqBand);
  const resetPeqBands = useAudiophile((s) => s.resetPeqBands);
  const importAutoEq = useAudiophile((s) => s.importAutoEq);
  const setChannelBalance = useAudiophile((s) => s.setChannelBalance);
  const setTargetSampleRate = useAudiophile((s) => s.setTargetSampleRate);
  const setSafeVolumeOnNewDac = useAudiophile((s) => s.setSafeVolumeOnNewDac);
  const requestSliderVolumeDb = useAudiophile((s) => s.requestSliderVolumeDb);
  const setAutoDeviceEqEnabled = useAudiophile((s) => s.setAutoDeviceEqEnabled);
  const saveCurrentPresetForDevice = useAudiophile((s) => s.saveCurrentPresetForDevice);
  const deleteDevicePreset = useAudiophile((s) => s.deleteDevicePreset);
  const setVolumeButtonControl = useAudiophile((s) => s.setVolumeButtonControl);
  const setVolumeControlMode = useAudiophile((s) => s.setVolumeControlMode);
  const setAskUsbVolumeOnConnect = useAudiophile((s) => s.setAskUsbVolumeOnConnect);
  const setCrossfeed = useAudiophile((s) => s.setCrossfeed);
  const setConvolver = useAudiophile((s) => s.setConvolver);
  const setSkipSilence = useAudiophile((s) => s.setSkipSilence);
  const setCrossfadeSec = useAudiophile((s) => s.setCrossfadeSec);
  const setPlaybackSpeed = useAudiophile((s) => s.setPlaybackSpeed);
  const detectDacs = useAudiophile((s) => s.detectDacs);
  const connectDac = useAudiophile((s) => s.connectDac);
  const disconnectDac = useAudiophile((s) => s.disconnectDac);
  const toggleTestTone = useAudiophile((s) => s.toggleTestTone);
  const refreshTelemetry = useAudiophile((s) => s.refreshTelemetry);
  const copyDiagnosticsLog = useAudiophile((s) => s.copyDiagnosticsLog);
  const restoreDefaults = useAudiophile((s) => s.restoreDefaults);
  const applyPrefsSnapshot = useAudiophile((s) => s.applyPrefsSnapshot);

  const isFocused = useIsFocused();
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');
  const [importOpen, setImportOpen] = useState(false);
  const [presetText, setPresetText] = useState('');
  const [browseOpen, setBrowseOpen] = useState(false);
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogOffline, setCatalogOffline] = useState(false);
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [customUrl, setCustomUrl] = useState('');
  const [eqReadyToSave, setEqReadyToSave] = useState(false);
  const [jsLogs, setJsLogs] = useState<string[]>(() => getPlaybackLogs());

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      setAppActive(state === 'active');
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    const unsub = subscribePlaybackLogs(() => setJsLogs(getPlaybackLogs()));
    return () => {
      unsub();
    };
  }, []);

  useEffect(() => {
    if (!isFocused || !appActive) return;
    refreshTelemetry();
    const timer = setInterval(refreshTelemetry, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [isFocused, appActive, refreshTelemetry]);

  const recentLogs = mergeSanitizedLogs(jsLogs, diagnostics.recentLogs ?? []);

  const visibleHeadphones = useMemo(() => searchCatalog(catalog, query), [catalog, query]);

  useEffect(() => {
    if (!browseOpen) return;
    let cancel = false;
    void (async () => {
      const saved = await readCustomSourceUrl();
      if (cancel) return;
      setCustomUrl(saved);
      const snap = await loadAutoEqCatalog();
      if (cancel) return;
      setCatalog(snap.entries);
      setCatalogOffline(!!snap.error && snap.remoteCount === 0);
      setCatalogLoading(false);
    })();
    return () => {
      cancel = true;
    };
  }, [browseOpen]);

  const applyPresetText = async (text: string) => {
    const res = await importAutoEq(text);
    if (res.ok) {
      setImportOpen(false);
      setBrowseOpen(false);
      setPresetText('');
      setEqReadyToSave(true);
      toast(t('Imported {n} PEQ filters', { n: res.count }));
      return true;
    }
    toast(res.error ?? t('Invalid AutoEQ preset'));
    return false;
  };

  const handleImport = async () => {
    await applyPresetText(presetText);
  };

  const handlePickPresetFile = async () => {
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['text/plain', 'text/*', '*/*'],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      const text = await FileSystem.readAsStringAsync(picked.assets[0].uri);
      await applyPresetText(text);
    } catch {
      toast(t('Could not read that file'));
    }
  };

  const handlePickHeadphone = async (entry: CatalogEntry) => {
    setBusyId(entry.id);
    try {
      const text = await fetchPresetText(entry);
      await applyPresetText(text);
    } catch {
      toast(t('Could not download this preset'));
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveCustomSource = async () => {
    const next = customUrl.trim();
    if (next && !/^https?:\/\//i.test(next)) {
      toast(t('Unrecognized EQ source'));
      return;
    }
    await writeCustomSourceUrl(next);
    setCatalogLoading(true);
    const snap = await loadAutoEqCatalog({ force: true });
    setCatalog(snap.entries);
    setCatalogOffline(!!snap.error && snap.remoteCount === 0);
    setCatalogLoading(false);
    if (next && snap.error && snap.customCount === 0) toast(t('Unrecognized EQ source'));
    else toast(t('Custom source saved'));
  };

  const saveForConnectedDevice = () => {
    saveCurrentPresetForDevice();
    toast(t('Saved EQ preset for {device}', { device: activeDeviceLabel }));
    setEqReadyToSave(false);
  };

  const handlePickIr = async () => {
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['audio/wav', 'audio/x-wav', '*/*'],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]) return;
      const asset = picked.assets[0];
      const dest = `${FileSystem.documentDirectory ?? ''}convolver-ir.wav`;
      await FileSystem.copyAsync({ from: asset.uri, to: dest });
      setConvolver(true, dest, asset.name || 'impulse.wav');
      toast(t('Loaded IR: {name}', { name: asset.name || 'impulse.wav' }));
    } catch {
      toast(t('Failed to load impulse response file'));
    }
  };

  const usbModeAllowed = outputMode === 'usb_exclusive' || outputMode === 'auto';
  const fixedVolume = volumeControlMode === 'fixed_100';
  const digitalVolBreaksBp = isDigitalVolumeBlockingBitPerfect({
    bitPerfect,
    connectedDac,
    volumeControlMode,
    hasHardwareVolume: signalPath.hasHardwareVolume,
    hardwareVolumeDb,
    digitalVolumeDb: signalPath.digitalVolumeDb,
    isPlaying: signalPath.isPlaying,
    bitPerfectBlockers: signalPath.bitPerfectBlockers,
  });
  const bitPerfectLockDesc = bitPerfect ? t('Locked while Bit-Perfect mode is on') : undefined;
  const usbModeLockDesc = !usbModeAllowed ? t('Only applies to USB Exclusive / Auto') : undefined;
  const fixedVolumeDesc = fixedVolume ? t('Locked at 0.0 dB (Fixed 100%)') : undefined;

  return (
    <SettingsPage title={t('Audio Engine & USB DAC')}>
      <SettingsScroll>
        {!nativeAvailable ? (
          <View style={styles.noticeBox}>
            <Text style={styles.noticeText}>
              {t('Rust audio core binary is not loaded on this build. Settings are saved and will activate automatically on Android arm64-v8a builds.')}
            </Text>
          </View>
        ) : null}

        <SettingsGroup>
          <SettingRow
            icon="hardware-chip-outline"
            label={t('USB Exclusive Mode')}
            description={t('UAC1/UAC2 status, buffers, dither, signal monitor')}
            onPress={() => router.push('/settings/usb-exclusive')}
          />
        </SettingsGroup>

        <Text style={settingsStyles.sectionTitle}>{t('Output mode')}</Text>
        <SettingsGroup>
          <SelectList
            label={t('Audio output')}
            options={OUTPUT_MODES.map((m) => ({
              value: m.value,
              label:
                m.value === 'android_direct'
                  ? t('Android 14+ Bit-Perfect (USB HAL)')
                  : m.value === 'usb_exclusive'
                    ? t('USB Exclusive (usbdevfs)')
                    : m.value === 'auto'
                      ? t('Auto')
                      : m.label,
            }))}
            value={outputMode}
            onChange={setOutputMode}
          />
          <SwitchList
            options={[
              {
                label: t('Auto-switch to USB DAC'),
                description: usbModeLockDesc,
                value: autoSwitchUsbDac,
                disabled: !usbModeAllowed,
                onChange: setAutoSwitchUsbDac,
              },
              {
                label: t('Bit-Perfect mode'),
                value: bitPerfect,
                onChange: setBitPerfect,
              },
            ]}
          />
        </SettingsGroup>
        {digitalVolBreaksBp ? (
          <View style={styles.warningBox}>
            <Icon name="warning-outline" size={16} color="#F59E0B" />
            <Text style={styles.warningText}>
              {t('Digital volume attenuation temporarily disables Bit-Perfect mode. Switch to DAC Hardware or Fixed 100% for pure bit-perfect output.')}
            </Text>
          </View>
        ) : null}
        {bitPerfect && replayGain !== 'off' ? (
          <Text style={settingsStyles.sectionDescription}>
            {t('ReplayGain is currently bypassed by Bit-Perfect mode.')}
          </Text>
        ) : null}
        <Text style={settingsStyles.sectionDescription}>
          {t('USB Exclusive (usbdevfs) is the primary mode for all Android versions and Native DSD. Android 14+ Bit-Perfect (USB HAL) is an alternative fallback for DACs that reject usbdevfs.')}
        </Text>

        <Text style={settingsStyles.sectionTitle}>{t('USB DAC')}</Text>
        <SettingsGroup>
          <SettingRow
            icon="headset-outline"
            label={connectedDac ? connectedDac.productName : t('No USB DAC connected')}
            description={
              connectedDac
                ? `${connectedDac.vidPid} · ${connectedDac.uacVersion ?? 'UAC'}`
                : t('{n} audio devices detected', { n: detectedDacs.length })
            }
            onPress={() => {
              const found = detectDacs();
              toast(t('{n} audio devices detected', { n: found.length }));
            }}
          />
          <SettingRow
            icon={connectedDac ? 'close-circle-outline' : 'checkmark-circle-outline'}
            label={connectedDac ? t('Disconnect USB DAC') : t('Connect USB DAC')}
            onPress={() => {
              if (connectedDac) {
                void disconnectDac();
              } else {
                void connectDac(detectedDacs[0]?.vidPid ?? null).then((res) => {
                  if (res) toast(t('Connected to {name}', { name: res.productName }));
                  else toast(t('No USB DAC found or permission denied'));
                });
              }
            }}
          />
          <SliderRow
            sliderKey={sliderResetSeq}
            label={
              volumeControlMode === 'digital' ||
              ((volumeControlMode === 'auto' || volumeControlMode === 'dac_hardware') &&
                !signalPath.hasHardwareVolume &&
                (!connectedDac?.hasVolumeControl ||
                  (signalPath.formatNegotiationStatus === 'established' &&
                    signalPath.outputMode.startsWith('USB EXCLUSIVE'))))
                ? t('Digital volume')
                : t('Hardware volume')
            }
            description={fixedVolumeDesc}
            value={hardwareVolumeDb}
            min={-96}
            max={0}
            step={0.5}
            formatValue={formatDb}
            disabled={!connectedDac || fixedVolume}
            onChange={requestSliderVolumeDb}
          />
          <SwitchList
            options={[
              {
                label: t('Safe volume on new DAC'),
                value: safeVolumeOnNewDac,
                onChange: (on) => setSafeVolumeOnNewDac(on),
              },
            ]}
          />
          <SelectList
            label={t('Initial safe level')}
            options={SAFE_VOLUMES}
            value={safeVolumeDb}
            disabled={!safeVolumeOnNewDac}
            onChange={(db) => setSafeVolumeOnNewDac(safeVolumeOnNewDac, db)}
          />
          <SwitchList
            options={[
              {
                label: t('Volume buttons control DAC gain'),
                description: usbModeLockDesc ?? fixedVolumeDesc,
                value: volumeButtonControlEnabled,
                disabled: !usbModeAllowed || fixedVolume,
                onChange: (on) => setVolumeButtonControl(on),
              },
            ]}
          />
          <SelectList
            label={t('Volume button step')}
            options={VOLUME_STEPS}
            value={volumeStepDb}
            disabled={!usbModeAllowed || !volumeButtonControlEnabled || fixedVolume}
            onChange={(step) => setVolumeButtonControl(volumeButtonControlEnabled, step)}
          />
          <SelectList
            label={t('USB DAC volume mode')}
            options={[
              { value: 'auto', label: t('Auto') },
              { value: 'dac_hardware', label: t('Hardware volume') },
              { value: 'digital', label: t('Software / Digital volume') },
              { value: 'fixed_100', label: t('Fixed 0 dB / Bit-Perfect') },
            ]}
            value={volumeControlMode}
            onChange={setVolumeControlMode}
          />
          <SwitchList
            options={[
              {
                label: t('Ask volume mode on USB DAC connect'),
                description: usbModeLockDesc,
                value: askUsbVolumeOnConnect,
                disabled: !usbModeAllowed,
                onChange: setAskUsbVolumeOnConnect,
              },
            ]}
          />
        </SettingsGroup>

        <Text style={settingsStyles.sectionTitle}>{t('64-bit DSP & Parametric EQ')}</Text>
        <SettingsGroup>
          <SwitchList
            options={[
              {
                label: t('Parametric EQ'),
                description: bitPerfectLockDesc,
                value: peqEnabled,
                disabled: bitPerfect,
                onChange: setPeqEnabled,
              },
            ]}
          />
          <SelectList
            label={t('Target sample rate')}
            description={bitPerfectLockDesc}
            options={TARGET_RATES}
            value={targetSampleRate}
            disabled={bitPerfect}
            onChange={setTargetSampleRate}
          />
          <SliderRow
            label={t('Channel balance')}
            description={bitPerfectLockDesc}
            value={channelBalance}
            min={-1}
            max={1}
            step={0.02}
            formatValue={formatBalance}
            disabled={bitPerfect}
            onChange={setChannelBalance}
          />
          {Math.abs(channelBalance) > 0.01 ? (
            <SettingRow
              icon="radio-outline"
              label={t('Center balance')}
              onPress={() => setChannelBalance(0)}
            />
          ) : null}
          <SliderRow
            label={t('PEQ preamp')}
            value={peqPreampDb}
            min={-24}
            max={12}
            step={0.5}
            formatValue={formatDb}
            disabled={bitPerfect || !peqEnabled}
            onChange={setPeqPreampDb}
          />
          <SettingRow
            icon="headset-outline"
            label={t('Browse AutoEQ headphones')}
            description={t('Sony, Moondrop, Sennheiser, Truthear and the full AutoEq index')}
            onPress={() => {
              setCatalogLoading(true);
              setBrowseOpen(true);
            }}
          />
          <SettingRow
            icon="duplicate"
            label={t('Import AutoEQ preset')}
            description={t('Paste EqualizerAPO or AutoEQ text')}
            onPress={() => setImportOpen(true)}
          />
          {eqReadyToSave ? (
            <SettingRow
              icon="save-outline"
              label={t('Save for connected device')}
              description={activeDeviceLabel}
              onPress={saveForConnectedDevice}
            />
          ) : null}
        </SettingsGroup>

        {peqEnabled && !bitPerfect ? (
          <>
            <Text style={settingsStyles.sectionTitle}>{t('PEQ bands')}</Text>
            <SettingsGroup>
              {peqFilters.map((band, i) => (
                <View key={`${i}-${band.freq}`} style={styles.bandCard}>
                  <View style={styles.bandHeader}>
                    <Pressable
                      onPress={() => updatePeqBand(i, { enabled: !band.enabled })}
                      style={[styles.pill, band.enabled && styles.pillActive]}
                    >
                      <Text style={styles.pillText}>{band.enabled ? 'ON' : 'OFF'}</Text>
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        const idx = FILTER_TYPES.indexOf(band.type);
                        const nextType = FILTER_TYPES[(idx + 1) % FILTER_TYPES.length];
                        updatePeqBand(i, { type: nextType });
                      }}
                      style={styles.pill}
                    >
                      <Text style={styles.pillText}>{band.type}</Text>
                    </Pressable>
                    <Text style={styles.bandSummary}>
                      {formatFreq(band.freq)} · {formatDb(band.gain)} · Q {band.q.toFixed(2)}
                    </Text>
                    <Pressable onPress={() => removePeqBand(i)} hitSlop={8}>
                      <Icon name="trash-outline" size={18} color="#9CA3AF" />
                    </Pressable>
                  </View>
                  <SliderRow
                    label={t('Gain')}
                    value={band.gain}
                    min={-15}
                    max={15}
                    step={0.5}
                    formatValue={formatDb}
                    disabled={!band.enabled}
                    onChange={(g) => updatePeqBand(i, { gain: g })}
                  />
                  <SliderRow
                    label={t('Frequency')}
                    value={band.freq}
                    min={20}
                    max={20000}
                    step={10}
                    formatValue={formatFreq}
                    disabled={!band.enabled}
                    onChange={(f) => updatePeqBand(i, { freq: f })}
                  />
                </View>
              ))}
              <SettingRow
                icon="add-circle-outline"
                label={t('Add PEQ band')}
                onPress={addPeqBand}
              />
              <SettingRow
                icon="trash-outline"
                label={t('Reset PEQ bands')}
                onPress={resetPeqBands}
              />
            </SettingsGroup>
          </>
        ) : null}

        <Text style={settingsStyles.sectionTitle}>{t('Per-device AutoEQ')}</Text>
        <SettingsGroup>
          <SwitchList
            options={[
              {
                label: t('Auto-switch EQ by output device'),
                description: bitPerfectLockDesc,
                value: autoDeviceEqEnabled,
                disabled: bitPerfect,
                onChange: setAutoDeviceEqEnabled,
              },
            ]}
          />
          <SettingRow
            icon="save-outline"
            label={t('Save current EQ for {device}', { device: activeDeviceLabel })}
            description={t('{n} saved device profiles', { n: devicePresets.length })}
            onPress={() => {
              saveCurrentPresetForDevice();
              toast(t('Saved EQ preset for {device}', { device: activeDeviceLabel }));
            }}
          />
          {devicePresets.map((preset) => (
            <SettingRow
              key={preset.deviceKey}
              icon="options-outline"
              label={preset.label}
              description={`${preset.deviceKey} · ${preset.filters.length} bands`}
              right={t('Remove')}
              onPress={() => {
                deleteDevicePreset(preset.deviceKey);
                toast(t('Removed preset for {device}', { device: preset.label }));
              }}
            />
          ))}
        </SettingsGroup>

        <Text style={settingsStyles.sectionTitle}>{t('BS2B Crossfeed & FIR Convolver')}</Text>
        <SettingsGroup>
          <SelectList
            label={t('BS2B Crossfeed preset')}
            description={bitPerfectLockDesc}
            options={CROSSFEED_PRESETS}
            value={crossfeedPreset}
            disabled={bitPerfect}
            onChange={(p) => setCrossfeed(p)}
          />
          {crossfeedPreset === 'custom' && !bitPerfect ? (
            <>
              <SliderRow
                label={t('Crossfeed cutoff')}
                value={crossfeedCutoffHz}
                min={300}
                max={2000}
                step={25}
                formatValue={formatFreq}
                onChange={(fc) => setCrossfeed('custom', fc, crossfeedFeedDb)}
              />
              <SliderRow
                label={t('Crossfeed level')}
                value={crossfeedFeedDb}
                min={1}
                max={15}
                step={0.5}
                formatValue={formatDb}
                onChange={(fd) => setCrossfeed('custom', crossfeedCutoffHz, fd)}
              />
            </>
          ) : null}
          <SwitchList
            options={[
              {
                label: t('FIR Convolver'),
                description: bitPerfectLockDesc,
                value: convolverEnabled,
                disabled: bitPerfect,
                onChange: (on) => setConvolver(on),
              },
            ]}
          />
          <SettingRow
            icon="document-outline"
            label={convolverIrName ? t('IR file: {name}', { name: convolverIrName }) : t('Load WAV impulse response')}
            description={t('Mono or stereo .wav (FFT overlap-add)')}
            disabled={bitPerfect}
            onPress={() => void handlePickIr()}
          />
          {convolverIrPath ? (
            <SettingRow
              icon="trash-outline"
              label={t('Clear impulse response')}
              onPress={() => {
                setConvolver(false, '', '');
                toast(t('Impulse response cleared'));
              }}
            />
          ) : null}
        </SettingsGroup>

        <Text style={settingsStyles.sectionTitle}>{t('Playback DSP')}</Text>
        <SettingsGroup>
          <SwitchList
            options={[
              {
                label: t('Skip silence'),
                description: bitPerfectLockDesc,
                value: skipSilenceEnabled,
                disabled: bitPerfect,
                onChange: (on) => setSkipSilence(on),
              },
            ]}
          />
          <SliderRow
            label={t('Silence threshold')}
            value={skipSilenceThresholdDb}
            min={-70}
            max={-20}
            step={1}
            formatValue={formatDb}
            disabled={bitPerfect || !skipSilenceEnabled}
            onChange={(th) => setSkipSilence(skipSilenceEnabled, th, skipSilenceMinMs)}
          />
          <SelectList
            label={t('Minimum silence duration')}
            options={SKIP_SILENCE_MS}
            value={skipSilenceMinMs}
            disabled={bitPerfect || !skipSilenceEnabled}
            onChange={(ms) => setSkipSilence(skipSilenceEnabled, skipSilenceThresholdDb, ms)}
          />
          <SliderRow
            label={t('Crossfade duration')}
            value={crossfadeSec}
            min={0}
            max={12}
            step={0.5}
            formatValue={(v) => (v <= 0 ? 'Off' : `${v.toFixed(1)} s`)}
            disabled={bitPerfect}
            onChange={setCrossfadeSec}
          />
          <SliderRow
            label={t('Engine playback speed')}
            value={playbackSpeed}
            min={0.5}
            max={2.0}
            step={0.05}
            formatValue={(v) => `${v.toFixed(2)}x`}
            disabled={bitPerfect}
            onChange={setPlaybackSpeed}
          />
        </SettingsGroup>
        <Text style={settingsStyles.sectionDescription}>
          {t('Crossfeed, Convolver, Skip Silence, Crossfade, and Speed are automatically bypassed 100% when Bit-Perfect mode is on.')}
        </Text>

        <Text style={settingsStyles.sectionTitle}>{t('Signal path & diagnostics')}</Text>
        <SettingsGroup>
          <View style={styles.pathContainer}>
            <Text style={styles.pathRow}>
              {`Source → ${signalPath.sourceFormat} (${signalPath.sourceSampleRate} Hz / ${signalPath.sourceBitDepth}-bit)`}
            </Text>
            <Text style={styles.pathRow}>{`Decoder → ${signalPath.decoder}`}</Text>
            <Text style={[styles.pathRow, signalPath.bitPerfect && styles.pathBitPerfect]}>
              {`DSP → ${signalPath.dspStatus}`}
            </Text>
            <Text style={styles.pathRow}>{`Output → ${signalPath.outputMode}`}</Text>
            <Text style={styles.pathRow}>
              {`Hardware → ${signalPath.outputBackend} · ${signalPath.outputSampleRate} Hz / ${signalPath.outputBitDepth}-bit`}
            </Text>
            <Text style={styles.pathMeta}>
              {`Feedback: ${signalPath.feedbackHz.toFixed(2)} Hz · URB errors: ${signalPath.urbErrors} · Underruns: ${signalPath.underruns}`}
            </Text>
            {lastError || diagnostics.lastError ? (
              <Text style={styles.errorText}>{lastError || diagnostics.lastError}</Text>
            ) : null}
          </View>
          <SettingRow
            icon={testToneEnabled ? 'volume-high-outline' : 'play-outline'}
            label={testToneEnabled ? t('Stop 440 Hz test tone') : t('Play 440 Hz test tone')}
            description={t('Checks DAC hardware output at -12 dBFS')}
            onPress={() => toggleTestTone(!testToneEnabled)}
          />
          <SettingRow
            icon="duplicate"
            label={t('Copy diagnostics log')}
            description={t('Includes signal path and UAC descriptor tree')}
            onPress={() => {
              copyDiagnosticsLog();
              toast(t('Diagnostics log copied'));
            }}
          />
          <SettingRow
            icon="refresh"
            label={t('Restore audio engine defaults')}
            description={t(
              'Resets output mode, Bit-Perfect, EQ, DSP, USB buffers, and audio focus to defaults.',
            )}
            onPress={() => {
              const snapshot = restoreDefaults();
              useToast.getState().show(t('Audio engine defaults restored'), {
                label: t('Undo'),
                run: () => {
                  applyPrefsSnapshot(snapshot);
                  toast(t('Previous audio settings restored'));
                },
              });
            }}
          />
        </SettingsGroup>

        <Text style={settingsStyles.sectionTitle}>{t('Recent playback & connection logs')}</Text>
        <View style={styles.logBox}>
          <ScrollView horizontal>
            <Text style={styles.logText} selectable>
              {recentLogs.length > 0 ? recentLogs.join('\n') : t('No playback events logged yet.')}
            </Text>
          </ScrollView>
        </View>

        <Text style={settingsStyles.sectionTitle}>{t('UAC descriptor tree')}</Text>
        <View style={styles.logBox}>
          <ScrollView horizontal>
            <Text style={styles.logText} selectable>
              {diagnostics.descriptorTree}
            </Text>
          </ScrollView>
        </View>
      </SettingsScroll>

      <Modal visible={importOpen} transparent animationType="fade" onRequestClose={() => setImportOpen(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{t('Import AutoEQ preset')}</Text>
            <TextInput
              style={styles.presetInput}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={'Preamp: -6.2 dB\nFilter 1: ON LSC Fc 105 Hz Gain 3.8 dB Q 0.70'}
              placeholderTextColor="#6B7280"
              value={presetText}
              onChangeText={setPresetText}
            />
            <View style={styles.modalActions}>
              <Pressable onPress={() => setImportOpen(false)} style={styles.modalBtn}>
                <Text style={styles.modalBtnText}>{t('Cancel')}</Text>
              </Pressable>
              <Pressable onPress={() => void handleImport()} style={[styles.modalBtn, styles.modalBtnPrimary]}>
                <Text style={styles.modalBtnText}>{t('Import')}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={browseOpen}
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setBrowseOpen(false)}
      >
        <View
          style={[
            styles.browser,
            { paddingTop: insets.top + spacing.md, paddingBottom: insets.bottom + spacing.md },
          ]}
        >
          <View style={styles.browserHeader}>
            <Text style={styles.modalTitle}>{t('Browse AutoEQ headphones')}</Text>
            <Pressable onPress={() => setBrowseOpen(false)} hitSlop={8}>
              <Icon name="close" size={22} color="#9CA3AF" />
            </Pressable>
          </View>
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={t('Search by brand or model')}
            placeholderTextColor="#6B7280"
            clearButtonMode="while-editing"
          />
          <Pressable style={styles.quickBtn} onPress={() => void handlePickPresetFile()}>
            <Text style={styles.quickTitle}>{t('Import .txt file')}</Text>
            <Text style={styles.quickHint}>{t('Squiglink or EqualizerAPO preset')}</Text>
          </Pressable>
          <View style={styles.quickRow}>
            <Pressable style={styles.quickHalf} onPress={() => void Linking.openURL(SQUIGLINK_URL)}>
              <Text style={styles.quickTitle}>{t('Open Squiglink')}</Text>
            </Pressable>
            <Pressable style={styles.quickHalf} onPress={() => void Linking.openURL(AUTOEQ_APP_URL)}>
              <Text style={styles.quickTitle}>{t('Open AutoEQ.app')}</Text>
            </Pressable>
          </View>
          <TextInput
            style={styles.searchInput}
            value={customUrl}
            onChangeText={setCustomUrl}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={t('Custom EQ source URL')}
            placeholderTextColor="#6B7280"
          />
          <Text style={styles.quickHint}>{t('INDEX.md or a community JSON preset')}</Text>
          <Pressable style={styles.quickBtn} onPress={() => void handleSaveCustomSource()}>
            <Text style={styles.quickTitle}>{t('Save source')}</Text>
          </Pressable>
          {catalogLoading ? (
            <ActivityIndicator color="#9CA3AF" style={styles.catalogSpinner} />
          ) : catalogOffline ? (
            <Text style={styles.quickHint}>
              {t('Headphone index unavailable. Bundled presets still work.')}
            </Text>
          ) : !query.trim() ? (
            <Text style={styles.quickHint}>{t('Type to search the full AutoEq index')}</Text>
          ) : null}
          <FlatList
            data={visibleHeadphones}
            keyExtractor={(item) => `${item.origin}:${item.id}`}
            keyboardShouldPersistTaps="handled"
            style={styles.browserList}
            contentContainerStyle={styles.browserListContent}
            ListEmptyComponent={
              catalogLoading ? null : <Text style={styles.quickHint}>{t('No headphones match')}</Text>
            }
            renderItem={({ item }) => (
              <Pressable
                style={styles.headphoneRow}
                disabled={!!busyId}
                onPress={() => void handlePickHeadphone(item)}
              >
                <View style={styles.flex}>
                  <Text style={styles.headphoneName} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={styles.quickHint} numberOfLines={1}>
                    {item.source}
                  </Text>
                </View>
                {busyId === item.id ? (
                  <ActivityIndicator color="#9CA3AF" />
                ) : (
                  <Icon name="chevron-forward" size={18} color="#6B7280" />
                )}
              </Pressable>
            )}
          />
        </View>
      </Modal>
    </SettingsPage>
  );
}

const styles = themed((colors) => ({
  noticeBox: {
    backgroundColor: colors.cardHighlight,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  noticeText: {
    color: colors.textMuted,
    fontSize: fontSize.sm,
    lineHeight: 18,
  },
  bandCard: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderBottomWidth: 0.5,
    borderBottomColor: colors.highlight,
  },
  bandHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.xs,
  },
  pill: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: radius.sm,
    backgroundColor: colors.cardHighlight,
  },
  pillActive: {
    backgroundColor: colors.accent,
  },
  pillText: {
    color: colors.text,
    fontSize: fontSize.xs,
    fontWeight: '600',
  },
  bandSummary: {
    flex: 1,
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '500',
  },
  pathContainer: {
    padding: spacing.md,
    gap: spacing.xs,
    borderBottomWidth: 0.5,
    borderBottomColor: colors.highlight,
  },
  pathRow: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontVariant: ['tabular-nums'],
  },
  pathBitPerfect: {
    color: colors.accent,
    fontWeight: '600',
  },
  pathMeta: {
    color: colors.textMuted,
    fontSize: fontSize.xs,
    marginTop: spacing.xs,
    fontVariant: ['tabular-nums'],
  },
  errorText: {
    color: '#EF4444',
    fontSize: fontSize.xs,
    marginTop: spacing.xs,
  },
  warningBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: 'rgba(245, 158, 11, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.35)',
  },
  warningText: {
    flex: 1,
    color: '#F59E0B',
    fontSize: fontSize.xs,
    lineHeight: 17,
  },
  logBox: {
    backgroundColor: colors.card,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.xl,
  },
  logText: {
    color: colors.textMuted,
    fontSize: 11,
    lineHeight: 16,
    fontFamily: 'monospace',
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
    gap: spacing.md,
  },
  modalTitle: {
    color: colors.text,
    fontSize: fontSize.lg,
    fontWeight: '600',
  },
  presetInput: {
    minHeight: 150,
    backgroundColor: colors.cardHighlight,
    borderRadius: radius.md,
    padding: spacing.md,
    color: colors.text,
    fontSize: fontSize.xs,
    textAlignVertical: 'top',
    fontFamily: 'monospace',
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: spacing.sm,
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
  browser: {
    flex: 1,
    backgroundColor: colors.background,
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  browserHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  searchInput: {
    backgroundColor: colors.cardHighlight,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: Platform.OS === 'ios' ? spacing.md : spacing.sm,
    color: colors.text,
    fontSize: fontSize.sm,
  },
  quickBtn: {
    backgroundColor: colors.card,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  quickRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  quickHalf: {
    flex: 1,
    backgroundColor: colors.card,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    alignItems: 'center',
  },
  quickTitle: {
    color: colors.text,
    fontSize: fontSize.sm,
    fontWeight: '600',
  },
  quickHint: {
    color: colors.textMuted,
    fontSize: fontSize.xs,
    marginTop: 2,
  },
  catalogSpinner: { marginVertical: spacing.sm },
  browserList: { flex: 1 },
  browserListContent: { paddingBottom: spacing.xl },
  headphoneRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: 0.5,
    borderBottomColor: colors.highlight,
  },
  flex: { flex: 1, minWidth: 0 },
  headphoneName: {
    color: colors.text,
    fontSize: fontSize.md,
    fontWeight: '500',
  },
}));
