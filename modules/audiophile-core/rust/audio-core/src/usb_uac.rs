//! UAC1 (1.00) and UAC2 (2.00) USB descriptor parser and asynchronous feedback rate math.
//!
//! Operates directly on raw USB configuration descriptor bytes returned by
//! `UsbDeviceConnection.getRawDescriptors()` on Android. Pure `std` implementation
//! so unit tests run both on host and in CI without external crates.

use std::fmt::Write as _;

pub const USB_DESC_DEVICE: u8 = 0x01;
pub const USB_DESC_CONFIG: u8 = 0x02;
pub const USB_DESC_INTERFACE: u8 = 0x04;
pub const USB_DESC_ENDPOINT: u8 = 0x05;
pub const USB_DESC_IAD: u8 = 0x0B;
pub const USB_DESC_CS_INTERFACE: u8 = 0x24;
pub const USB_DESC_CS_ENDPOINT: u8 = 0x25;

pub const USB_CLASS_AUDIO: u8 = 0x01;
pub const USB_SUBCLASS_AUDIOCONTROL: u8 = 0x01;
pub const USB_SUBCLASS_AUDIOSTREAMING: u8 = 0x02;

// AudioControl CS_INTERFACE subtypes
pub const AC_HEADER: u8 = 0x01;
pub const AC_INPUT_TERMINAL: u8 = 0x02;
pub const AC_OUTPUT_TERMINAL: u8 = 0x03;
pub const AC_MIXER_UNIT: u8 = 0x04;
pub const AC_SELECTOR_UNIT: u8 = 0x05;
pub const AC_FEATURE_UNIT: u8 = 0x06;
pub const AC_PROCESSING_UNIT_UAC1: u8 = 0x07;
pub const AC_EFFECT_UNIT_UAC2: u8 = 0x07;
pub const AC_EXTENSION_UNIT_UAC1: u8 = 0x08;
pub const AC_PROCESSING_UNIT_UAC2: u8 = 0x08;
pub const AC_EXTENSION_UNIT_UAC2: u8 = 0x09;
pub const AC_CLOCK_SOURCE: u8 = 0x0A;
pub const AC_CLOCK_SELECTOR: u8 = 0x0B;

// AudioStreaming CS_INTERFACE subtypes
pub const AS_GENERAL: u8 = 0x01;
pub const AS_FORMAT_TYPE: u8 = 0x02;

// UAC2 format bits / UAC1 format tags
pub const UAC1_FORMAT_PCM: u16 = 0x0001;
pub const UAC1_FORMAT_DSD: u16 = 0x0010;
pub const UAC2_FORMAT_PCM: u32 = 0x0000_0001;
pub const UAC2_FORMAT_RAW_DATA: u32 = 0x8000_0000;
pub const UAC2_FORMAT_DSD_NATIVE_BIT: u32 = 0x0000_0004;
pub const UAC2_FORMAT_DSD_DOP_BIT: u32 = 0x0000_0010;

// Endpoint attributes
pub const EP_TYPE_MASK: u8 = 0x03;
pub const EP_TYPE_ISOCH: u8 = 0x01;
pub const EP_SYNC_MASK: u8 = 0x0C;
pub const EP_SYNC_NONE: u8 = 0x00;
pub const EP_SYNC_ASYNC: u8 = 0x04;
pub const EP_SYNC_ADAPTIVE: u8 = 0x08;
pub const EP_SYNC_SYNC: u8 = 0x0C;
pub const EP_USAGE_MASK: u8 = 0x30;
pub const EP_USAGE_DATA: u8 = 0x00;
pub const EP_USAGE_FEEDBACK: u8 = 0x10;
pub const EP_USAGE_IMPLICIT_FEEDBACK: u8 = 0x20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UacVersion {
    Uac1,
    Uac2,
}

impl UacVersion {
    pub fn label(&self) -> &'static str {
        match self {
            UacVersion::Uac1 => "UAC1 (1.0)",
            UacVersion::Uac2 => "UAC2 (2.0)",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncType {
    None,
    Asynchronous,
    Adaptive,
    Synchronous,
}

impl SyncType {
    fn from_bm_attributes(attr: u8) -> Self {
        match attr & EP_SYNC_MASK {
            EP_SYNC_ASYNC => SyncType::Asynchronous,
            EP_SYNC_ADAPTIVE => SyncType::Adaptive,
            EP_SYNC_SYNC => SyncType::Synchronous,
            _ => SyncType::None,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            SyncType::None => "None",
            SyncType::Asynchronous => "Async",
            SyncType::Adaptive => "Adaptive",
            SyncType::Synchronous => "Sync",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClockSource {
    pub id: u8,
    pub attributes: u8,
    pub controls: u8,
    pub assoc_terminal: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClockSelector {
    pub id: u8,
    pub source_ids: Vec<u8>,
    pub controls: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntermediateUnit {
    pub id: u8,
    pub subtype: u8,
    pub source_ids: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputTerminal {
    pub id: u8,
    pub terminal_type: u16,
    pub assoc_terminal: u8,
    pub clock_source_id: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutputTerminal {
    pub id: u8,
    pub terminal_type: u16,
    pub source_id: u8,
    pub clock_source_id: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeatureUnit {
    pub id: u8,
    pub source_id: u8,
    pub has_mute: bool,
    pub has_volume: bool,
    pub master_has_volume: bool,
    pub channel_volume_mask: u32,
    pub master_has_mute: bool,
    pub channel_mute_mask: u32,
    pub channels: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IsoEndpoint {
    pub address: u8,
    pub is_in: bool,
    pub max_packet_size: u16,
    pub interval: u8,
    pub sync_type: SyncType,
    pub is_feedback: bool,
    pub is_implicit_feedback: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SampleRateRange {
    pub min: u32,
    pub max: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClockRateRange {
    pub min_hz: u32,
    pub max_hz: u32,
    pub res_hz: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioStreamingAltSetting {
    pub interface_num: u8,
    pub alt_setting: u8,
    pub terminal_link: u8,
    pub channels: u8,
    pub subslot_size: u8,
    pub bit_resolution: u8,
    pub format_type: u8,
    pub format_tag: u32,
    pub is_raw_dsd: bool,
    pub discrete_rates: Vec<u32>,
    pub rate_ranges: Vec<SampleRateRange>,
    pub out_endpoint: Option<IsoEndpoint>,
    pub feedback_endpoint: Option<IsoEndpoint>,
    pub implicit_feedback_interface: Option<(u8, u8)>,
    pub implicit_feedback_bpf: u16,
}

impl AudioStreamingAltSetting {
    pub fn supports_rate(&self, rate: u32) -> bool {
        if self.discrete_rates.is_empty() && self.rate_ranges.is_empty() {
            // UAC2 relies on Clock Source RANGE queries when rates are not enumerated in descriptors.
            return true;
        }
        if self.discrete_rates.contains(&rate) {
            return true;
        }
        self.rate_ranges.iter().any(|r| rate >= r.min && rate <= r.max)
    }

    pub fn effective_bits(&self) -> u8 {
        if self.bit_resolution > 0 {
            self.bit_resolution
        } else {
            self.subslot_size.saturating_mul(8)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsbAudioDescriptor {
    pub version: UacVersion,
    pub ac_interface: u8,
    pub clock_sources: Vec<ClockSource>,
    pub clock_selectors: Vec<ClockSelector>,
    pub input_terminals: Vec<InputTerminal>,
    pub output_terminals: Vec<OutputTerminal>,
    pub intermediate_units: Vec<IntermediateUnit>,
    pub feature_units: Vec<FeatureUnit>,
    pub alt_settings: Vec<AudioStreamingAltSetting>,
    pub hardware_supported_rates: Vec<u32>,
    pub clock_source_rates: Vec<(u8, Vec<u32>)>,
}

fn output_terminal_priority(terminal_type: u16) -> u8 {
    match terminal_type {
        0x0302 => 0,            // Headphones
        0x0301 => 1,            // Speaker
        0x0402 => 2,            // Headset
        0x0300..=0x03FF => 3,   // Other output terminals
        0x0600..=0x06FF => 4,   // External terminals (Line/SPDIF/etc.)
        _ => 5,
    }
}

impl UsbAudioDescriptor {
    /// Selects the best matching AudioStreaming alt-setting for a target sample rate and bit depth.
    /// Priority: Raw DSD (when `want_dsd`), exact/higher subslot PCM (`32 > 24 > 16`).
    pub fn select_alt_setting(
        &self,
        sample_rate: u32,
        bit_depth: u8,
        want_dsd: bool,
    ) -> Option<&AudioStreamingAltSetting> {
        let candidates: Vec<&AudioStreamingAltSetting> = self
            .alt_settings
            .iter()
            .filter(|alt| alt.out_endpoint.is_some() && alt.supports_rate(sample_rate))
            .collect();

        if candidates.is_empty() {
            return None;
        }

        if want_dsd {
            if let Some(dsd_alt) = candidates.iter().copied().find(|a| a.is_raw_dsd) {
                return Some(dsd_alt);
            }
        }

        // Prefer non-DSD PCM alt settings matching or exceeding desired bit depth.
        let mut pcm: Vec<&AudioStreamingAltSetting> = candidates
            .into_iter()
            .filter(|a| !a.is_raw_dsd)
            .collect();
        if pcm.is_empty() {
            return None;
        }

        pcm.sort_by_key(|a| {
            let bits = a.effective_bits();
            let enough_bits = if bits >= bit_depth { 0u8 } else { 1u8 };
            let exact_bits = if bits == bit_depth { 0u8 } else { 1u8 };
            let prefer_async = match a.out_endpoint.as_ref().map(|e| e.sync_type) {
                Some(SyncType::Asynchronous) => 0u8,
                _ => 1u8,
            };
            (enough_bits, exact_bits, std::cmp::Reverse(a.subslot_size), prefer_async)
        });

        pcm.into_iter().next()
    }

    pub fn primary_clock_source_id(&self) -> Option<u8> {
        self.clock_sources.first().map(|c| c.id)
    }

    pub fn clock_entity_for_terminal(&self, terminal_link: Option<u8>) -> Option<u8> {
        if let Some(tl) = terminal_link {
            if let Some(it) = self.input_terminals.iter().find(|it| it.id == tl) {
                if it.clock_source_id != 0 {
                    return Some(it.clock_source_id);
                }
            }
            for ot in &self.output_terminals {
                if ot.terminal_type == 0x0101 || ot.clock_source_id == 0 {
                    continue;
                }
                if self.unit_reaches_input_terminal(ot.source_id, tl) {
                    return Some(ot.clock_source_id);
                }
            }
        }
        for it in &self.input_terminals {
            if it.terminal_type == 0x0101 && it.clock_source_id != 0 {
                return Some(it.clock_source_id);
            }
        }
        self.primary_clock_source_id()
    }

    fn unit_reaches_input_terminal(&self, start_id: u8, target_it: u8) -> bool {
        let mut stack = vec![start_id];
        let mut visited = Vec::with_capacity(8);
        while let Some(cur_id) = stack.pop() {
            if cur_id == 0 || visited.contains(&cur_id) {
                continue;
            }
            if cur_id == target_it {
                return true;
            }
            visited.push(cur_id);
            if let Some(fu) = self.feature_units.iter().find(|f| f.id == cur_id) {
                stack.push(fu.source_id);
            } else if let Some(iu) = self.intermediate_units.iter().find(|u| u.id == cur_id) {
                for &src in &iu.source_ids {
                    stack.push(src);
                }
            }
        }
        false
    }

    fn expand_clock_entity(&self, entity_id: u8, visited: &mut Vec<u8>, out: &mut Vec<u8>) {
        if entity_id == 0 || visited.contains(&entity_id) {
            return;
        }
        visited.push(entity_id);
        if self.clock_sources.iter().any(|c| c.id == entity_id) {
            if !out.contains(&entity_id) {
                out.push(entity_id);
            }
            return;
        }
        if let Some(sel) = self.clock_selectors.iter().find(|s| s.id == entity_id) {
            for &pin_id in &sel.source_ids {
                self.expand_clock_entity(pin_id, visited, out);
            }
        }
    }

    pub fn clock_source_ids_for_terminal(&self, terminal_link: Option<u8>) -> Vec<u8> {
        let mut out = Vec::new();
        let mut visited = Vec::new();
        if let Some(root) = self.clock_entity_for_terminal(terminal_link) {
            self.expand_clock_entity(root, &mut visited, &mut out);
        }
        if out.is_empty() {
            for cs in &self.clock_sources {
                if !out.contains(&cs.id) {
                    out.push(cs.id);
                }
            }
        }
        out
    }

    pub fn clock_selector_pin_for_source(
        &self,
        terminal_link: Option<u8>,
        target_cs_id: u8,
    ) -> Option<(u8, u8)> {
        let find_in_selector = |sel: &ClockSelector| -> Option<(u8, u8)> {
            for (idx, &pin_id) in sel.source_ids.iter().enumerate() {
                if pin_id == target_cs_id {
                    return Some((sel.id, (idx + 1) as u8));
                }
                let mut visited = vec![sel.id];
                let mut expanded = Vec::new();
                self.expand_clock_entity(pin_id, &mut visited, &mut expanded);
                if expanded.contains(&target_cs_id) {
                    return Some((sel.id, (idx + 1) as u8));
                }
            }
            None
        };

        if let Some(root) = self.clock_entity_for_terminal(terminal_link) {
            if let Some(sel) = self.clock_selectors.iter().find(|s| s.id == root) {
                if let Some(found) = find_in_selector(sel) {
                    return Some(found);
                }
            }
        }
        for sel in &self.clock_selectors {
            if let Some(found) = find_in_selector(sel) {
                return Some(found);
            }
        }
        None
    }

    fn playback_feature_unit(
        &self,
        active_terminal_link: Option<u8>,
        require_volume: bool,
        require_mute: bool,
    ) -> Option<&FeatureUnit> {
        let matches_req = |fu: &FeatureUnit| {
            (!require_volume || fu.has_volume) && (!require_mute || fu.has_mute)
        };

        if !self.output_terminals.is_empty() || !self.input_terminals.is_empty() {
            let mut best: Option<((u8, u8, u8), &FeatureUnit)> = None;
            for ot in &self.output_terminals {
                if ot.terminal_type == 0x0101 {
                    // USB Streaming Output Terminal = capture/microphone path, never playback.
                    continue;
                }
                let ot_rank = output_terminal_priority(ot.terminal_type);
                let mut stack: Vec<(u8, Option<&FeatureUnit>, Vec<u8>)> =
                    vec![(ot.source_id, None, Vec::with_capacity(8))];

                while let Some((cur_id, chain_fu, mut path)) = stack.pop() {
                    if cur_id == 0 || path.contains(&cur_id) {
                        continue;
                    }
                    path.push(cur_id);
                    if let Some(it) = self.input_terminals.iter().find(|it| it.id == cur_id) {
                        // Reject any branch sourced from a microphone / capture input terminal (0x02xx).
                        if (it.terminal_type & 0xFF00) == 0x0200 {
                            continue;
                        }
                        let t_rank = if active_terminal_link.is_some_and(|tl| tl == it.id) {
                            0
                        } else if it.terminal_type == 0x0101 {
                            1
                        } else {
                            2
                        };
                        if let Some(fu) = chain_fu {
                            let key = (t_rank, ot_rank, ot.id);
                            if best.is_none_or(|(best_key, _)| key < best_key) {
                                best = Some((key, fu));
                            }
                        }
                        continue;
                    }
                    if let Some(fu) = self.feature_units.iter().find(|f| f.id == cur_id) {
                        let next_fu = chain_fu.or_else(|| if matches_req(fu) { Some(fu) } else { None });
                        stack.push((fu.source_id, next_fu, path));
                        continue;
                    }
                    if let Some(iu) = self.intermediate_units.iter().find(|u| u.id == cur_id) {
                        for &src_id in iu.source_ids.iter().rev() {
                            stack.push((src_id, chain_fu, path.clone()));
                        }
                    }
                }
            }
            return best.map(|(_, fu)| fu);
        }

        // Minimal synthetic descriptors without terminal descriptors.
        if let Some(tl) = active_terminal_link {
            if let Some(fu) = self
                .feature_units
                .iter()
                .find(|fu| fu.source_id == tl && matches_req(fu))
            {
                return Some(fu);
            }
        }
        self.feature_units.iter().find(|fu| matches_req(fu))
    }

    pub fn playback_volume_feature_unit(
        &self,
        active_terminal_link: Option<u8>,
    ) -> Option<&FeatureUnit> {
        self.playback_feature_unit(active_terminal_link, true, false)
    }

    pub fn playback_mute_feature_unit(
        &self,
        active_terminal_link: Option<u8>,
    ) -> Option<&FeatureUnit> {
        self.playback_feature_unit(active_terminal_link, false, true)
    }

    pub fn primary_volume_feature_unit(&self) -> Option<&FeatureUnit> {
        self.playback_volume_feature_unit(None)
    }

    pub fn has_volume_control(&self) -> bool {
        self.primary_volume_feature_unit().is_some()
    }

    /// Formats a human-readable UAC descriptor tree for the Diagnostics screen.
    pub fn format_descriptor_tree(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "USB Audio Device: {}", self.version.label());
        let _ = writeln!(out, "├─ AudioControl IF #{}", self.ac_interface);

        for cs in &self.clock_sources {
            let _ = writeln!(
                out,
                "│  ├─ ClockSource ID={} attr=0x{:02X} ctrl=0x{:02X} assocTerm={}",
                cs.id, cs.attributes, cs.controls, cs.assoc_terminal
            );
        }
        for sel in &self.clock_selectors {
            let pins: Vec<String> = sel.source_ids.iter().map(|id| id.to_string()).collect();
            let _ = writeln!(
                out,
                "│  ├─ ClockSelector ID={} pins=[{}] ctrl=0x{:02X}",
                sel.id,
                pins.join(", "),
                sel.controls
            );
        }
        if !self.hardware_supported_rates.is_empty() {
            let rates: Vec<String> = self
                .hardware_supported_rates
                .iter()
                .map(|r| r.to_string())
                .collect();
            let _ = writeln!(
                out,
                "│  ├─ Hardware Clock Rates (UAC2_CS_RANGE): [{}] Hz",
                rates.join(", ")
            );
        }

        for it in &self.input_terminals {
            let _ = writeln!(
                out,
                "│  ├─ InputTerminal ID={} type=0x{:04X} assoc={} clk={}",
                it.id, it.terminal_type, it.assoc_terminal, it.clock_source_id
            );
        }
        for ot in &self.output_terminals {
            let _ = writeln!(
                out,
                "│  ├─ OutputTerminal ID={} type=0x{:04X} src={} clk={}",
                ot.id, ot.terminal_type, ot.source_id, ot.clock_source_id
            );
        }
        for iu in &self.intermediate_units {
            let srcs: Vec<String> = iu.source_ids.iter().map(|id| id.to_string()).collect();
            let _ = writeln!(
                out,
                "│  ├─ Unit ID={} subtype=0x{:02X} srcs=[{}]",
                iu.id,
                iu.subtype,
                srcs.join(", ")
            );
        }
        for fu in &self.feature_units {
            let _ = writeln!(
                out,
                "│  ├─ FeatureUnit ID={} src={} ch={} mute={} vol={} master_vol={} ch_vol_mask=0x{:X}",
                fu.id,
                fu.source_id,
                fu.channels,
                fu.has_mute,
                fu.has_volume,
                fu.master_has_volume,
                fu.channel_volume_mask
            );
        }

        for (idx, alt) in self.alt_settings.iter().enumerate() {
            let branch = if idx + 1 == self.alt_settings.len() { "└─" } else { "├─" };
            let kind = if alt.is_raw_dsd { "Raw DSD" } else { "PCM" };
            let _ = writeln!(
                out,
                "{} AS IF #{} Alt {} [{}] {}ch {}-bit (subslot {}B) term={} tag=0x{:08X}",
                branch,
                alt.interface_num,
                alt.alt_setting,
                kind,
                alt.channels,
                alt.bit_resolution,
                alt.subslot_size,
                alt.terminal_link,
                alt.format_tag
            );
            let pad = if idx + 1 == self.alt_settings.len() { "   " } else { "│  " };
            if !alt.discrete_rates.is_empty() {
                let rates: Vec<String> = alt.discrete_rates.iter().map(|r| r.to_string()).collect();
                let _ = writeln!(out, "{}├─ Rates: [{}] Hz", pad, rates.join(", "));
            } else if !alt.rate_ranges.is_empty() {
                let ranges: Vec<String> = alt
                    .rate_ranges
                    .iter()
                    .map(|r| format!("{}-{}", r.min, r.max))
                    .collect();
                let _ = writeln!(out, "{}├─ Rate Ranges: [{}] Hz", pad, ranges.join(", "));
            } else {
                let _ = writeln!(out, "{}├─ Rates: (queried via Clock Source RANGE)", pad);
            }
            if let Some(ep) = &alt.out_endpoint {
                let _ = writeln!(
                    out,
                    "{}├─ OUT EP 0x{:02X} maxPkt={} bInterval={} sync={}",
                    pad,
                    ep.address,
                    ep.max_packet_size,
                    ep.interval,
                    ep.sync_type.label()
                );
            }
            if let Some(fb) = &alt.feedback_endpoint {
                let tag = if fb.is_implicit_feedback {
                    " [IMPLICIT]"
                } else {
                    ""
                };
                let if_note = match alt.implicit_feedback_interface {
                    Some((in_if, in_alt)) => format!(" (AS IF #{in_if} Alt {in_alt})"),
                    None => String::new(),
                };
                let _ = writeln!(
                    out,
                    "{}└─ FB  IN EP 0x{:02X} maxPkt={} bInterval={}{}{}",
                    pad, fb.address, fb.max_packet_size, fb.interval, tag, if_note
                );
            }
        }

        out
    }
}

/// Parses raw USB descriptors (starting from Device or Config descriptor) into a structured
/// UAC1/UAC2 descriptor model.
pub fn parse_usb_descriptors(raw: &[u8]) -> Result<UsbAudioDescriptor, String> {
    if raw.len() < 2 {
        return Err("USB rawDescriptors buffer is too short".to_string());
    }

    let mut version = UacVersion::Uac1;
    let mut ac_interface: Option<u8> = None;
    let mut clock_sources = Vec::new();
    let mut clock_selectors = Vec::new();
    let mut input_terminals = Vec::new();
    let mut output_terminals = Vec::new();
    let mut intermediate_units = Vec::new();
    let mut feature_units = Vec::new();
    let mut alt_settings: Vec<AudioStreamingAltSetting> = Vec::new();

    let mut cur_class: u8 = 0;
    let mut cur_subclass: u8 = 0;
    let mut cur_as_idx: Option<usize> = None;
    let mut config_seen: u32 = 0;

    let mut pos = 0usize;
    while pos + 2 <= raw.len() {
        let len = raw[pos] as usize;
        if len < 2 || pos + len > raw.len() {
            break;
        }
        let desc_type = raw[pos + 1];
        let d = &raw[pos..pos + len];

        if desc_type == USB_DESC_CONFIG {
            config_seen += 1;
            if config_seen > 1
                && (!alt_settings.is_empty()
                    || !clock_sources.is_empty()
                    || !clock_selectors.is_empty()
                    || !input_terminals.is_empty()
                    || !output_terminals.is_empty()
                    || !intermediate_units.is_empty()
                    || !feature_units.is_empty())
            {
                break;
            }
            pos += len;
            continue;
        }

        match desc_type {
            USB_DESC_INTERFACE if d.len() >= 9 => {
                let cur_if_num = d[2];
                let cur_alt_num = d[3];
                cur_class = d[5];
                cur_subclass = d[6];
                let cur_protocol = d[7];

                if cur_class == USB_CLASS_AUDIO && cur_protocol == 0x20 {
                    version = UacVersion::Uac2;
                }

                if cur_class == USB_CLASS_AUDIO && cur_subclass == USB_SUBCLASS_AUDIOCONTROL {
                    if ac_interface.is_none() {
                        ac_interface = Some(cur_if_num);
                    }
                    cur_as_idx = None;
                } else if cur_class == USB_CLASS_AUDIO
                    && cur_subclass == USB_SUBCLASS_AUDIOSTREAMING
                {
                    if cur_alt_num > 0 {
                        let idx = alt_settings.len();
                        alt_settings.push(AudioStreamingAltSetting {
                            interface_num: cur_if_num,
                            alt_setting: cur_alt_num,
                            terminal_link: 0,
                            channels: 2,
                            subslot_size: 2,
                            bit_resolution: 16,
                            format_type: 1,
                            format_tag: 0,
                            is_raw_dsd: false,
                            discrete_rates: Vec::new(),
                            rate_ranges: Vec::new(),
                            out_endpoint: None,
                            feedback_endpoint: None,
                            implicit_feedback_interface: None,
                            implicit_feedback_bpf: 0,
                        });
                        cur_as_idx = Some(idx);
                    } else {
                        cur_as_idx = None;
                    }
                } else {
                    cur_as_idx = None;
                }
            }
            USB_DESC_CS_INTERFACE if d.len() >= 3 && cur_class == USB_CLASS_AUDIO => {
                let subtype = d[2];
                if cur_subclass == USB_SUBCLASS_AUDIOCONTROL {
                    match subtype {
                        AC_HEADER if d.len() >= 5 => {
                            let bcd_adc = u16::from_le_bytes([d[3], d[4]]);
                            if bcd_adc >= 0x0200 {
                                version = UacVersion::Uac2;
                            }
                        }
                        AC_INPUT_TERMINAL if d.len() >= 7 => {
                            let clock_source_id = if version == UacVersion::Uac2 && d.len() >= 8 {
                                d[7]
                            } else {
                                0
                            };
                            input_terminals.push(InputTerminal {
                                id: d[3],
                                terminal_type: u16::from_le_bytes([d[4], d[5]]),
                                assoc_terminal: d[6],
                                clock_source_id,
                            });
                        }
                        AC_OUTPUT_TERMINAL if d.len() >= 8 => {
                            let clock_source_id = if version == UacVersion::Uac2 && d.len() >= 9 {
                                d[8]
                            } else {
                                0
                            };
                            output_terminals.push(OutputTerminal {
                                id: d[3],
                                terminal_type: u16::from_le_bytes([d[4], d[5]]),
                                source_id: d[7],
                                clock_source_id,
                            });
                        }
                        AC_CLOCK_SOURCE if d.len() >= 8 => {
                            clock_sources.push(ClockSource {
                                id: d[3],
                                attributes: d[4],
                                controls: d[5],
                                assoc_terminal: d[6],
                            });
                        }
                        AC_CLOCK_SELECTOR if d.len() >= 6 => {
                            let id = d[3];
                            let nr_pins = d[4] as usize;
                            let end = (5 + nr_pins).min(d.len());
                            let source_ids = d[5..end].to_vec();
                            let controls = d.get(5 + nr_pins).copied().unwrap_or(0);
                            clock_selectors.push(ClockSelector {
                                id,
                                source_ids,
                                controls,
                            });
                        }
                        AC_MIXER_UNIT | AC_SELECTOR_UNIT if d.len() >= 6 => {
                            let id = d[3];
                            let nr_pins = d[4] as usize;
                            let end = (5 + nr_pins).min(d.len());
                            intermediate_units.push(IntermediateUnit {
                                id,
                                subtype,
                                source_ids: d[5..end].to_vec(),
                            });
                        }
                        AC_EFFECT_UNIT_UAC2 if version == UacVersion::Uac2 && d.len() >= 7 => {
                            intermediate_units.push(IntermediateUnit {
                                id: d[3],
                                subtype,
                                source_ids: vec![d[6]],
                            });
                        }
                        AC_PROCESSING_UNIT_UAC1 if version == UacVersion::Uac1 && d.len() >= 8 => {
                            let nr_pins = d[6] as usize;
                            let end = (7 + nr_pins).min(d.len());
                            intermediate_units.push(IntermediateUnit {
                                id: d[3],
                                subtype,
                                source_ids: d[7..end].to_vec(),
                            });
                        }
                        AC_PROCESSING_UNIT_UAC2 | AC_EXTENSION_UNIT_UAC2 if d.len() >= 8 => {
                            let nr_pins = d[6] as usize;
                            let end = (7 + nr_pins).min(d.len());
                            intermediate_units.push(IntermediateUnit {
                                id: d[3],
                                subtype,
                                source_ids: d[7..end].to_vec(),
                            });
                        }
                        AC_FEATURE_UNIT if d.len() >= 7 => {
                            let id = d[3];
                            let source_id = d[4];
                            if version == UacVersion::Uac2 {
                                // UAC2: bmaControls are 4 bytes (u32) per entry starting at index 5
                                let ctrl_bytes = &d[5..d.len().saturating_sub(1)];
                                let num_entries = ctrl_bytes.len() / 4;
                                let mut master_has_mute = false;
                                let mut master_has_volume = false;
                                let mut channel_mute_mask = 0u32;
                                let mut channel_volume_mask = 0u32;
                                for i in 0..num_entries {
                                    let off = i * 4;
                                    let c = u32::from_le_bytes([
                                        ctrl_bytes[off],
                                        ctrl_bytes[off + 1],
                                        ctrl_bytes[off + 2],
                                        ctrl_bytes[off + 3],
                                    ]);
                                    let entry_mute = (c & 0x03) == 0x03;
                                    let entry_vol = ((c >> 2) & 0x03) == 0x03;
                                    if i == 0 {
                                        master_has_mute = entry_mute;
                                        master_has_volume = entry_vol;
                                    } else if i <= 32 {
                                        let bit = 1u32 << (i - 1);
                                        if entry_mute {
                                            channel_mute_mask |= bit;
                                        }
                                        if entry_vol {
                                            channel_volume_mask |= bit;
                                        }
                                    }
                                }
                                let channels = num_entries.saturating_sub(1) as u8;
                                feature_units.push(FeatureUnit {
                                    id,
                                    source_id,
                                    has_mute: master_has_mute || channel_mute_mask != 0,
                                    has_volume: master_has_volume || channel_volume_mask != 0,
                                    master_has_volume,
                                    channel_volume_mask,
                                    master_has_mute,
                                    channel_mute_mask,
                                    channels,
                                });
                            } else {
                                // UAC1: bControlSize at index 5, bmaControls starts at index 6
                                let ctrl_size = d[5] as usize;
                                if ctrl_size > 0 && d.len() > 7 {
                                    let ctrl_bytes = &d[6..d.len().saturating_sub(1)];
                                    let num_entries = ctrl_bytes.len() / ctrl_size;
                                    let mut master_has_mute = false;
                                    let mut master_has_volume = false;
                                    let mut channel_mute_mask = 0u32;
                                    let mut channel_volume_mask = 0u32;
                                    for i in 0..num_entries {
                                        let off = i * ctrl_size;
                                        let b = ctrl_bytes[off];
                                        let entry_mute = (b & 0x01) != 0;
                                        let entry_vol = (b & 0x02) != 0;
                                        if i == 0 {
                                            master_has_mute = entry_mute;
                                            master_has_volume = entry_vol;
                                        } else if i <= 32 {
                                            let bit = 1u32 << (i - 1);
                                            if entry_mute {
                                                channel_mute_mask |= bit;
                                            }
                                            if entry_vol {
                                                channel_volume_mask |= bit;
                                            }
                                        }
                                    }
                                    let channels = num_entries.saturating_sub(1) as u8;
                                    feature_units.push(FeatureUnit {
                                        id,
                                        source_id,
                                        has_mute: master_has_mute || channel_mute_mask != 0,
                                        has_volume: master_has_volume || channel_volume_mask != 0,
                                        master_has_volume,
                                        channel_volume_mask,
                                        master_has_mute,
                                        channel_mute_mask,
                                        channels,
                                    });
                                }
                            }
                        }
                        _ => {}
                    }
                } else if cur_subclass == USB_SUBCLASS_AUDIOSTREAMING {
                    if let Some(idx) = cur_as_idx {
                        let alt = &mut alt_settings[idx];
                        match subtype {
                            AS_GENERAL => {
                                if version == UacVersion::Uac2 && d.len() >= 16 {
                                    alt.terminal_link = d[3];
                                    alt.format_type = d[5];
                                    alt.format_tag = u32::from_le_bytes([d[6], d[7], d[8], d[9]]);
                                    alt.channels = d[10];
                                    if (alt.format_tag
                                        & (UAC2_FORMAT_RAW_DATA | UAC2_FORMAT_DSD_NATIVE_BIT))
                                        != 0
                                        && (alt.format_tag & UAC2_FORMAT_PCM) == 0
                                    {
                                        alt.is_raw_dsd = true;
                                    }
                                } else if d.len() >= 7 {
                                    alt.terminal_link = d[3];
                                    let tag = u16::from_le_bytes([d[5], d[6]]);
                                    alt.format_tag = tag as u32;
                                    if tag == UAC1_FORMAT_DSD {
                                        alt.is_raw_dsd = true;
                                    }
                                }
                            }
                            AS_FORMAT_TYPE => {
                                if version == UacVersion::Uac2 && d.len() >= 6 {
                                    alt.format_type = d[3];
                                    alt.subslot_size = d[4];
                                    alt.bit_resolution = d[5];
                                } else if d.len() >= 8 {
                                    alt.format_type = d[3];
                                    alt.channels = d[4];
                                    alt.subslot_size = d[5];
                                    alt.bit_resolution = d[6];
                                    let sam_freq_type = d[7];
                                    if sam_freq_type == 0 && d.len() >= 14 {
                                        let min = u32::from_le_bytes([d[8], d[9], d[10], 0]);
                                        let max = u32::from_le_bytes([d[11], d[12], d[13], 0]);
                                        alt.rate_ranges.push(SampleRateRange { min, max });
                                    } else {
                                        let count = sam_freq_type as usize;
                                        for i in 0..count {
                                            let off = 8 + i * 3;
                                            if off + 3 <= d.len() {
                                                let rate = u32::from_le_bytes([
                                                    d[off],
                                                    d[off + 1],
                                                    d[off + 2],
                                                    0,
                                                ]);
                                                alt.discrete_rates.push(rate);
                                            }
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            USB_DESC_ENDPOINT if d.len() >= 7 => {
                if let Some(idx) = cur_as_idx {
                    let alt = &mut alt_settings[idx];
                    let addr = d[2];
                    let bm_attr = d[3];
                    if (bm_attr & EP_TYPE_MASK) == EP_TYPE_ISOCH {
                        let is_in = (addr & 0x80) != 0;
                        // Mask HS microframe multiplier bits (bits 11..12) to get base max packet size
                        let raw_mps = u16::from_le_bytes([d[4], d[5]]);
                        let base_mps = raw_mps & 0x07FF;
                        let mult = ((raw_mps >> 11) & 0x03) + 1;
                        let max_packet_size = base_mps.saturating_mul(mult);
                        let interval = d[6];
                        let usage = bm_attr & EP_USAGE_MASK;
                        let is_implicit_feedback = is_in && usage == EP_USAGE_IMPLICIT_FEEDBACK;
                        let is_feedback = is_in
                            && (usage == EP_USAGE_FEEDBACK
                                || usage == EP_USAGE_IMPLICIT_FEEDBACK
                                || alt.out_endpoint.is_some());

                        let ep = IsoEndpoint {
                            address: addr,
                            is_in,
                            max_packet_size,
                            interval,
                            sync_type: SyncType::from_bm_attributes(bm_attr),
                            is_feedback,
                            is_implicit_feedback,
                        };

                        if !is_in && usage == EP_USAGE_DATA && alt.out_endpoint.is_none() {
                            alt.out_endpoint = Some(ep);
                        } else if is_feedback && alt.feedback_endpoint.is_none() {
                            if is_implicit_feedback {
                                alt.implicit_feedback_bpf =
                                    (alt.channels.max(1) as u16) * (alt.subslot_size.max(2) as u16);
                            }
                            alt.feedback_endpoint = Some(ep);
                        } else if is_in
                            && is_implicit_feedback
                            && alt.out_endpoint.is_none()
                            && alt.feedback_endpoint.is_none()
                        {
                            // Capture-only AudioStreaming IN alt setting explicitly marked as
                            // implicit feedback; keep so we can match it to a UAC2 OUT alt setting.
                            alt.feedback_endpoint = Some(IsoEndpoint {
                                is_feedback: true,
                                is_implicit_feedback: true,
                                ..ep
                            });
                            alt.implicit_feedback_bpf =
                                (alt.channels.max(1) as u16) * (alt.subslot_size.max(2) as u16);
                        }
                    }
                }
            }
            _ => {}
        }

        pos += len;
    }

    let ac_if = ac_interface
        .ok_or_else(|| "No USB AudioControl interface found in descriptors".to_string())?;

    let mut dedup_clocks: Vec<ClockSource> = Vec::with_capacity(clock_sources.len());
    for cs in clock_sources {
        if !dedup_clocks.iter().any(|existing| existing.id == cs.id) {
            dedup_clocks.push(cs);
        }
    }
    let mut dedup_selectors: Vec<ClockSelector> = Vec::with_capacity(clock_selectors.len());
    for sel in clock_selectors {
        if !dedup_selectors.iter().any(|existing| existing.id == sel.id) {
            dedup_selectors.push(sel);
        }
    }
    let mut dedup_inputs: Vec<InputTerminal> = Vec::with_capacity(input_terminals.len());
    for it in input_terminals {
        if !dedup_inputs.iter().any(|existing| existing.id == it.id) {
            dedup_inputs.push(it);
        }
    }
    let mut dedup_outputs: Vec<OutputTerminal> = Vec::with_capacity(output_terminals.len());
    for ot in output_terminals {
        if !dedup_outputs.iter().any(|existing| existing.id == ot.id) {
            dedup_outputs.push(ot);
        }
    }
    let mut dedup_units: Vec<IntermediateUnit> = Vec::with_capacity(intermediate_units.len());
    for iu in intermediate_units {
        if !dedup_units.iter().any(|existing| existing.id == iu.id) {
            dedup_units.push(iu);
        }
    }
    let mut dedup_fus: Vec<FeatureUnit> = Vec::with_capacity(feature_units.len());
    for fu in feature_units {
        if !dedup_fus.iter().any(|existing| existing.id == fu.id) {
            dedup_fus.push(fu);
        }
    }
    let mut dedup_alts: Vec<AudioStreamingAltSetting> = Vec::with_capacity(alt_settings.len());
    for alt in alt_settings {
        if !dedup_alts
            .iter()
            .any(|existing| existing.interface_num == alt.interface_num && existing.alt_setting == alt.alt_setting)
        {
            dedup_alts.push(alt);
        }
    }

    // Cross-interface Implicit Feedback pairing for UAC2 DACs that expose an
    // AudioStreaming IN interface instead of a dedicated explicit feedback EP.
    if version == UacVersion::Uac2 {
        let capture_candidates: Vec<(u8, u8, u8, u8, IsoEndpoint)> = dedup_alts
            .iter()
            .filter(|a| a.out_endpoint.is_none())
            .filter_map(|a| {
                a.feedback_endpoint.clone().map(|ep| {
                    (a.interface_num, a.alt_setting, a.channels, a.subslot_size, ep)
                })
            })
            .collect();

        for alt in &mut dedup_alts {
            let Some(out_ep) = alt.out_endpoint.as_ref() else {
                continue;
            };
            if out_ep.sync_type != SyncType::Asynchronous || alt.feedback_endpoint.is_some() {
                continue;
            }
            let matched = capture_candidates.iter().find(|(in_if, _, _, _, ep)| {
                *in_if != alt.interface_num && ep.is_implicit_feedback && ep.max_packet_size > 8
            });
            if let Some((in_if, in_alt, in_ch, in_sub, in_ep)) = matched {
                alt.feedback_endpoint = Some(IsoEndpoint {
                    is_feedback: true,
                    is_implicit_feedback: true,
                    ..in_ep.clone()
                });
                alt.implicit_feedback_interface = Some((*in_if, *in_alt));
                alt.implicit_feedback_bpf = (*in_ch).max(1) as u16 * (*in_sub).max(2) as u16;
            }
        }
    }

    Ok(UsbAudioDescriptor {
        version,
        ac_interface: ac_if,
        clock_sources: dedup_clocks,
        clock_selectors: dedup_selectors,
        input_terminals: dedup_inputs,
        output_terminals: dedup_outputs,
        intermediate_units: dedup_units,
        feature_units: dedup_fus,
        alt_settings: dedup_alts,
        hardware_supported_rates: Vec::new(),
        clock_source_rates: Vec::new(),
    })
}

/// Parses a UAC2 Clock Source `RANGE` (`UAC2_CS_RANGE = 0x02`) response payload into
/// sorted, deduplicated sample rates and the raw sub-ranges returned by the DAC.
///
/// Format (USB Audio 2.0 spec §5.2.3.1.3):
/// - Bytes 0..2: `wNumSubRanges` (u16 LE)
/// - Repeated `wNumSubRanges` times (12 bytes each): `(dMIN: u32, dMAX: u32, dRES: u32)` LE
pub fn parse_uac2_clock_range_response(buf: &[u8]) -> (Vec<u32>, Vec<ClockRateRange>) {
    if buf.len() < 2 {
        return (Vec::new(), Vec::new());
    }
    const STANDARD_RATES: &[u32] = &[
        44_100, 48_000, 88_200, 96_000, 176_400, 192_000, 352_800, 384_000, 705_600, 768_000,
    ];
    let count = u16::from_le_bytes([buf[0], buf[1]]) as usize;
    let mut ranges = Vec::new();
    let mut rates = Vec::new();
    for i in 0..count {
        let off = 2 + i * 12;
        if off + 12 > buf.len() {
            break;
        }
        let min_hz = u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]]);
        let max_hz = u32::from_le_bytes([buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]]);
        let res_hz = u32::from_le_bytes([buf[off + 8], buf[off + 9], buf[off + 10], buf[off + 11]]);
        if min_hz == 0 || max_hz < min_hz {
            continue;
        }
        ranges.push(ClockRateRange {
            min_hz,
            max_hz,
            res_hz,
        });
        if min_hz == max_hz {
            rates.push(min_hz);
        } else {
            rates.push(min_hz);
            rates.push(max_hz);
            for &r in STANDARD_RATES {
                if r >= min_hz && r <= max_hz && (res_hz == 0 || (r - min_hz) % res_hz == 0) {
                    rates.push(r);
                }
            }
        }
    }
    rates.sort_unstable();
    rates.dedup();
    (rates, ranges)
}

/// Decodes UAC2 16.16 fixed-point asynchronous feedback endpoint value into sample rate (Hz).
///
/// Per USB 2.0 §5.12.4.2 / UAC2 High-Speed (and Linux `sound/usb/endpoint.c`), the 16.16 value
/// on an Asynchronous Feedback EP is always expressed as samples per 125 µs microframe
/// (8000 microframes/sec). `bInterval` only controls the host polling period and must NOT
/// divide the rate value.
pub fn decode_feedback_uac2_16_16(bytes: [u8; 4], _b_interval: u8) -> f64 {
    let raw = u32::from_le_bytes(bytes);
    (raw as f64 / 65_536.0) * 8_000.0
}

/// Decodes UAC1 10.14 fixed-point asynchronous feedback endpoint value into sample rate (Hz).
///
/// Full-Speed USB runs at 1000 frames/sec (1 ms per frame).
pub fn decode_feedback_uac1_10_14(bytes: [u8; 3]) -> f64 {
    let raw = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], 0]);
    let samples_per_frame = (raw as f64) / 16_384.0;
    samples_per_frame * 1_000.0
}

/// Smooths asynchronous USB feedback reports, clamps outliers, and computes exact
/// integer sample frame counts per outgoing isochronous packet.
#[derive(Debug, Clone)]
pub struct FeedbackTracker {
    nominal_rate_hz: f64,
    current_rate_hz: f64,
    packets_per_sec: f64,
    accumulator: f64,
    ema_alpha: f64,
    clamp_ratio: f64,
    last_raw_hz: f64,
    outliers_rejected: u64,
}

impl FeedbackTracker {
    pub fn new(nominal_rate_hz: u32, packets_per_sec: f64) -> Self {
        let rate = nominal_rate_hz as f64;
        Self {
            nominal_rate_hz: rate,
            current_rate_hz: rate,
            packets_per_sec: packets_per_sec.max(1.0),
            accumulator: 0.0,
            ema_alpha: 0.15,
            clamp_ratio: 0.02, // ±2% max deviation
            last_raw_hz: rate,
            outliers_rejected: 0,
        }
    }

    pub fn update_rate_hz(&mut self, reported_hz: f64) -> bool {
        if !reported_hz.is_finite() || reported_hz <= 0.0 {
            self.outliers_rejected += 1;
            return false;
        }
        let min_ok = self.nominal_rate_hz * (1.0 - self.clamp_ratio);
        let max_ok = self.nominal_rate_hz * (1.0 + self.clamp_ratio);
        if reported_hz < min_ok || reported_hz > max_ok {
            self.outliers_rejected += 1;
            return false;
        }
        self.last_raw_hz = reported_hz;
        self.current_rate_hz =
            self.current_rate_hz * (1.0 - self.ema_alpha) + reported_hz * self.ema_alpha;
        true
    }

    pub fn update_uac2_bytes(&mut self, bytes: [u8; 4], b_interval: u8) -> bool {
        let hz = decode_feedback_uac2_16_16(bytes, b_interval);
        self.update_rate_hz(hz)
    }

    pub fn update_uac1_bytes(&mut self, bytes: [u8; 3]) -> bool {
        let hz = decode_feedback_uac1_10_14(bytes);
        self.update_rate_hz(hz)
    }

    /// Updates smoothed sample rate from an implicit-feedback IN packet length.
    ///
    /// For implicit feedback, the DAC sends audio frames at its own clock rate, so
    /// `frames_in_packet = actual_bytes / bytes_per_frame` directly measures clock rate.
    pub fn update_implicit_packet_bytes(
        &mut self,
        actual_bytes: usize,
        bytes_per_frame: usize,
        fb_interval: u8,
    ) -> bool {
        if actual_bytes == 0 || bytes_per_frame == 0 {
            return false;
        }
        let frames = (actual_bytes as f64) / (bytes_per_frame as f64);
        let shift = fb_interval.saturating_sub(1).min(6) as u32;
        let fb_packets_per_sec = 8_000.0 / ((1u32 << shift) as f64);
        let reported_hz = frames * fb_packets_per_sec;
        self.update_rate_hz(reported_hz)
    }

    pub fn current_rate_hz(&self) -> f64 {
        self.current_rate_hz
    }

    pub fn outliers_rejected(&self) -> u64 {
        self.outliers_rejected
    }

    /// Returns the number of PCM frames to place in the next isochronous OUT packet,
    /// carrying fractional remainder to stay locked to the DAC's clock without drift.
    pub fn next_packet_frames(&mut self) -> usize {
        self.accumulator += self.current_rate_hz / self.packets_per_sec;
        let frames = self.accumulator.floor() as usize;
        self.accumulator -= frames as f64;
        frames
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_uac2_descriptors() -> Vec<u8> {
        vec![
            // Configuration descriptor (9 bytes)
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            // Interface 0, Alt 0: AudioControl UAC2 (protocol 0x20)
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
            // AC Header UAC2 (9 bytes, bcdADC = 0x0200)
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x40, 0x00, 0x00,
            // Clock Source ID=41 (8 bytes)
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x03, 0x07, 0x00, 0x00,
            // Feature Unit ID=10, src=1, Master/L/R with mute+volume (18 bytes)
            18, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 10, 1,
            0x0F, 0x00, 0x00, 0x00, // master: mute RW, vol RW
            0x0F, 0x00, 0x00, 0x00, // ch1
            0x0F, 0x00, 0x00, 0x00, // ch2
            0x00, // iFeature
            // Interface 1, Alt 0: AS idle
            9, USB_DESC_INTERFACE, 1, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            // Interface 1, Alt 1: AS 24-bit PCM (subslot 4 bytes) + Feedback IN
            9, USB_DESC_INTERFACE, 1, 1, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            // AS_GENERAL UAC2 (16 bytes, PCM format = 0x01, 2ch)
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x00, 0x01,
            0x01, 0x00, 0x00, 0x00, 2, 0x03, 0x00, 0x00, 0x00, 0x00,
            // FORMAT_TYPE UAC2 (6 bytes: subslot=4, bit_res=24)
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 4, 24,
            // Isoch Async Data OUT EP 0x01, maxPkt=400, bInterval=1
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_DATA,
            0x90, 0x01, 1,
            // Isoch Feedback IN EP 0x81, maxPkt=4, bInterval=4
            7, USB_DESC_ENDPOINT, 0x81, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK,
            0x04, 0x00, 4,
            // Interface 1, Alt 2: AS 32-bit PCM (subslot 4 bytes) + Feedback IN
            9, USB_DESC_INTERFACE, 1, 2, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x00, 0x01,
            0x01, 0x00, 0x00, 0x00, 2, 0x03, 0x00, 0x00, 0x00, 0x00,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 4, 32,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_DATA,
            0x90, 0x01, 1,
            7, USB_DESC_ENDPOINT, 0x81, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK,
            0x04, 0x00, 4,
            // Interface 1, Alt 3: AS Raw DSD (subslot 4 bytes, 32-bit)
            9, USB_DESC_INTERFACE, 1, 3, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x00, 0x01,
            0x00, 0x00, 0x00, 0x80, 2, 0x03, 0x00, 0x00, 0x00, 0x00,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 4, 32,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_DATA,
            0x90, 0x01, 1,
            7, USB_DESC_ENDPOINT, 0x81, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK,
            0x04, 0x00, 4,
        ]
    }

    fn sample_uac1_descriptors() -> Vec<u8> {
        vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            // Interface 0: AudioControl UAC1
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x00, 0,
            // AC Header UAC1 (bcdADC = 0x0100)
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x01, 0x20, 0x00, 1, 1,
            // Feature Unit ID=2, src=1, bControlSize=1, Master=mute+vol, L=vol, R=vol
            10, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 2, 1, 1, 0x03, 0x02, 0x02, 0,
            // Interface 1 Alt 0: idle
            9, USB_DESC_INTERFACE, 1, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x00, 0,
            // Interface 1 Alt 1: 24-bit PCM (3-byte subslot), 44100/48000/96000 Hz
            9, USB_DESC_INTERFACE, 1, 1, 2, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x00, 0,
            7, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 1, 0x01, 0x00,
            17, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 2, 3, 24, 3,
            // 44100 = 0x00AC44
            0x44, 0xAC, 0x00,
            // 48000 = 0x00BB80
            0x80, 0xBB, 0x00,
            // 96000 = 0x017700
            0x00, 0x77, 0x01,
            // Isoch Async OUT EP 0x02, maxPkt=600, bInterval=1
            9, USB_DESC_ENDPOINT, 0x02, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_DATA,
            0x58, 0x02, 1, 0, 0,
            // Feedback IN EP 0x82, maxPkt=3, bInterval=1
            9, USB_DESC_ENDPOINT, 0x82, EP_TYPE_ISOCH | EP_USAGE_FEEDBACK,
            0x03, 0x00, 1, 0, 0,
        ]
    }

    #[test]
    fn parses_uac2_descriptors_and_selects_best_alt() {
        let desc = parse_usb_descriptors(&sample_uac2_descriptors()).expect("uac2 parse");
        assert_eq!(desc.version, UacVersion::Uac2);
        assert_eq!(desc.ac_interface, 0);
        assert_eq!(desc.primary_clock_source_id(), Some(41));

        let fu = desc.primary_volume_feature_unit().expect("feature unit");
        assert_eq!(fu.id, 10);
        assert!(fu.has_mute && fu.has_volume);
        assert_eq!(fu.channels, 2);

        assert_eq!(desc.alt_settings.len(), 3);
        let alt24 = desc.select_alt_setting(96_000, 24, false).expect("alt24");
        assert_eq!(alt24.alt_setting, 1);
        assert_eq!(alt24.out_endpoint.as_ref().unwrap().address, 0x01);
        assert_eq!(alt24.feedback_endpoint.as_ref().unwrap().address, 0x81);

        let alt32 = desc.select_alt_setting(192_000, 32, false).expect("alt32");
        assert_eq!(alt32.alt_setting, 2);

        let alt_dsd = desc.select_alt_setting(176_400, 1, true).expect("alt dsd");
        assert!(alt_dsd.is_raw_dsd);
        assert_eq!(alt_dsd.alt_setting, 3);

        let tree = desc.format_descriptor_tree();
        assert!(tree.contains("UAC2 (2.0)"));
        assert!(tree.contains("ClockSource ID=41"));
        assert!(tree.contains("Raw DSD"));
        assert!(tree.contains("FB  IN EP 0x81"));
    }

    #[test]
    fn parses_uac1_descriptors_and_rates() {
        let desc = parse_usb_descriptors(&sample_uac1_descriptors()).expect("uac1 parse");
        assert_eq!(desc.version, UacVersion::Uac1);
        assert_eq!(desc.clock_sources.len(), 0);
        let fu = desc.primary_volume_feature_unit().expect("fu");
        assert_eq!(fu.id, 2);
        assert!(fu.has_mute && fu.has_volume);
        assert_eq!(fu.channels, 2);

        let alt = desc.select_alt_setting(44_100, 24, false).expect("44.1k");
        assert_eq!(alt.discrete_rates, vec![44_100, 48_000, 96_000]);
        assert!(desc.select_alt_setting(192_000, 24, false).is_none());
        assert_eq!(alt.feedback_endpoint.as_ref().unwrap().address, 0x82);
    }

    #[test]
    fn decodes_uac2_16_16_and_uac1_10_14_feedback_accurately() {
        // UAC2 HS 16.16 feedback is always samples per 125us microframe (8000/s)
        // regardless of bInterval (USB 2.0 §5.12.4.2 / Linux sound/usb/endpoint.c).
        for &rate in &[44_100u32, 48_000, 96_000, 192_000, 384_000] {
            let q16 = ((rate as f64 / 8_000.0) * 65_536.0).round() as u32;
            for &b_interval in &[1u8, 2, 4] {
                let decoded = decode_feedback_uac2_16_16(q16.to_le_bytes(), b_interval);
                assert!(
                    (decoded - rate as f64).abs() < 0.25,
                    "UAC2 rate {rate} @ bInterval={b_interval} decoded as {decoded}"
                );
            }
        }
        // Explicit regression check: 96 kHz (12 << 16) with bInterval=4 (e.g. FIIO QX13)
        let q16_96k = 12u32 << 16;
        assert!((decode_feedback_uac2_16_16(q16_96k.to_le_bytes(), 4) - 96_000.0).abs() < 1e-6);

        // UAC1 FS -> 1000 frames/sec
        for &rate in &[44_100u32, 48_000, 96_000] {
            let q14 = ((rate as f64 / 1_000.0) * 16_384.0).round() as u32;
            let b = q14.to_le_bytes();
            let decoded = decode_feedback_uac1_10_14([b[0], b[1], b[2]]);
            assert!(
                (decoded - rate as f64).abs() < 0.25,
                "UAC1 rate {rate} decoded as {decoded}"
            );
        }
    }

    #[test]
    fn feedback_tracker_clamps_outliers_and_accumulates_frames() {
        let mut tracker = FeedbackTracker::new(44_100, 8_000.0);
        // Bogus +50% spike must be rejected
        assert!(!tracker.update_rate_hz(66_000.0));
        assert_eq!(tracker.outliers_rejected(), 1);
        assert!((tracker.current_rate_hz() - 44_100.0).abs() < 1e-6);

        // Realistic +10 Hz crystal drift accepted
        assert!(tracker.update_rate_hz(44_110.0));
        assert!(tracker.current_rate_hz() > 44_100.0);

        // Sum 8000 packets should equal ~44101-44102 frames
        let total: usize = (0..8_000).map(|_| tracker.next_packet_frames()).sum();
        assert!((44_090..=44_120).contains(&total), "total frames = {total}");
    }

    #[test]
    fn parses_multi_config_without_duplicating_entities() {
        let single = sample_uac2_descriptors();
        let mut doubled = single.clone();
        doubled.extend_from_slice(&single);

        let desc = parse_usb_descriptors(&doubled).expect("multi-config parse");
        assert_eq!(desc.clock_sources.len(), 1);
        assert_eq!(desc.clock_sources[0].id, 41);
        assert_eq!(desc.feature_units.len(), 1);
        assert_eq!(desc.feature_units[0].id, 10);
        assert_eq!(desc.alt_settings.len(), 3);
        let alt_keys: Vec<(u8, u8)> = desc
            .alt_settings
            .iter()
            .map(|a| (a.interface_num, a.alt_setting))
            .collect();
        assert_eq!(alt_keys, vec![(1, 1), (1, 2), (1, 3)]);
        assert!(desc.has_volume_control());
    }

    #[test]
    fn parse_uac2_clock_range_discrete_and_stepped() {
        let mut payload = Vec::new();
        // wNumSubRanges = 3
        payload.extend_from_slice(&3u16.to_le_bytes());
        // Sub-range 1: discrete 44100 Hz
        payload.extend_from_slice(&44_100u32.to_le_bytes());
        payload.extend_from_slice(&44_100u32.to_le_bytes());
        payload.extend_from_slice(&0u32.to_le_bytes());
        // Sub-range 2: stepped 48000..=192000 step 48000
        payload.extend_from_slice(&48_000u32.to_le_bytes());
        payload.extend_from_slice(&192_000u32.to_le_bytes());
        payload.extend_from_slice(&48_000u32.to_le_bytes());
        // Sub-range 3: discrete 384000 Hz
        payload.extend_from_slice(&384_000u32.to_le_bytes());
        payload.extend_from_slice(&384_000u32.to_le_bytes());
        payload.extend_from_slice(&0u32.to_le_bytes());

        let (rates, ranges) = parse_uac2_clock_range_response(&payload);
        assert_eq!(ranges.len(), 3);
        assert_eq!(rates, vec![44_100, 48_000, 96_000, 192_000, 384_000]);
    }

    #[test]
    fn parse_uac2_clock_range_truncated_safe() {
        assert_eq!(parse_uac2_clock_range_response(&[]).0.len(), 0);
        assert_eq!(parse_uac2_clock_range_response(&[0x05, 0x00, 0x44]).0.len(), 0);
    }

    #[test]
    fn implicit_feedback_tracker_updates_rate_and_rejects_outliers() {
        // 48 kHz @ bInterval=1 (8000 pkts/sec) -> 6 frames/pkt; 2ch * 4B = 8 bytes/frame -> 48 bytes
        let mut tracker = FeedbackTracker::new(48_000, 8_000.0);
        assert!(tracker.update_implicit_packet_bytes(48, 8, 1));
        assert!((tracker.current_rate_hz() - 48_000.0).abs() < 1e-6);

        // Outlier packet (96 bytes -> 96 kHz for 48 kHz stream) must be rejected
        assert!(!tracker.update_implicit_packet_bytes(96, 8, 1));
        assert_eq!(tracker.outliers_rejected(), 1);

        // Zero bytes or zero bpf must return false safely
        assert!(!tracker.update_implicit_packet_bytes(0, 8, 1));
        assert!(!tracker.update_implicit_packet_bytes(48, 0, 1));
    }

    #[test]
    fn implicit_feedback_cross_interface_discovery() {
        let raw = vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 3, 1, 0, 0x80, 50,
            // IF 0: AC UAC2
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x40, 0x00, 0x00,
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x03, 0x07, 0x00, 0x00,
            // IF 1 Alt 1: AS OUT only (no explicit feedback EP)
            9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x00, 0x01,
            0x01, 0x00, 0x00, 0x00, 2, 0x03, 0x00, 0x00, 0x00, 0x00,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 4, 24,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_DATA,
            0x90, 0x01, 1,
            // IF 2 Alt 1: AS IN capture interface used as implicit feedback
            9, USB_DESC_INTERFACE, 2, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 2, 0x00, 0x01,
            0x01, 0x00, 0x00, 0x00, 2, 0x03, 0x00, 0x00, 0x00, 0x00,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 4, 24,
            7, USB_DESC_ENDPOINT, 0x82, EP_TYPE_ISOCH | EP_SYNC_ASYNC | EP_USAGE_IMPLICIT_FEEDBACK,
            0xC0, 0x00, 1,
        ];
        let desc = parse_usb_descriptors(&raw).expect("implicit fb parse");
        let out_alt = desc
            .alt_settings
            .iter()
            .find(|a| a.interface_num == 1 && a.alt_setting == 1)
            .expect("out alt");
        let fb = out_alt.feedback_endpoint.as_ref().expect("paired implicit fb");
        assert!(fb.is_implicit_feedback);
        assert_eq!(fb.address, 0x82);
        assert_eq!(fb.max_packet_size, 0x00C0);
        assert_eq!(out_alt.implicit_feedback_interface, Some((2, 1)));
        assert_eq!(out_alt.implicit_feedback_bpf, 8);
    }

    #[test]
    fn uac1_two_fu_selects_playback_fu_and_parses_channel_masks() {
        let raw = vec![
            // Config descriptor
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            // IF 0: AC UAC1
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x00, 0,
            // AC Header UAC1 (bcdADC = 0x0100)
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x01, 0x30, 0x00, 1, 1,
            // Input Terminal ID=1: USB Streaming (0x0101) - Playback source
            12, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 1, 0x01, 0x01, 0, 2, 0x03, 0x00, 0, 0,
            // Input Terminal ID=2: Microphone (0x0201) - Capture source
            12, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 2, 0x01, 0x02, 0, 1, 0x01, 0x00, 0, 0,
            // Capture Feature Unit ID=5 (listed FIRST, sourced from Mic IT=2)
            9, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 5, 2, 1, 0x03, 0x00, 0,
            // Playback Feature Unit ID=6 (listed SECOND, sourced from USB IT=1, vol on ch1/ch2 ONLY, mute on master)
            10, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 6, 1, 1, 0x01, 0x02, 0x02, 0,
            // Output Terminal ID=3: USB Streaming (0x0101) <- Mic FU 5
            9, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 3, 0x01, 0x01, 0, 5, 0,
            // Output Terminal ID=4: Headphones (0x0302) <- Playback FU 6
            9, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 4, 0x02, 0x03, 0, 6, 0,
            // IF 1 Alt 1: AS Playback linked to IT=1
            9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x00, 0,
            7, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x01, 0x01, 0x00,
            11, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 2, 3, 24, 1, 0x80, 0xBB, 0x00,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ADAPTIVE, 0x20, 0x01, 1,
        ];

        let desc = parse_usb_descriptors(&raw).expect("uac1 2-fu parse");
        assert!(desc.has_volume_control());
        let fu = desc.playback_volume_feature_unit(Some(1)).expect("playback fu");
        assert_eq!(fu.id, 6);
        assert!(!fu.master_has_volume);
        assert_eq!(fu.channel_volume_mask, 0b11);
        assert!(fu.master_has_mute);
        assert_eq!(fu.channel_mute_mask, 0);
        let tree = desc.format_descriptor_tree();
        assert!(tree.contains("InputTerminal ID=1"));
        assert!(tree.contains("OutputTerminal ID=4"));
        assert!(tree.contains("master_vol=false ch_vol_mask=0x3"));
    }

    #[test]
    fn uac1_mic_only_fu_reports_no_playback_volume_control() {
        let raw = vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x00, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x01, 0x30, 0x00, 1, 1,
            // Playback path WITHOUT any Feature Unit (direct IT 1 -> OT 4)
            12, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 1, 0x01, 0x01, 0, 2, 0x03, 0x00, 0, 0,
            9, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 4, 0x02, 0x03, 0, 1, 0,
            // Capture path WITH Feature Unit ID=5 (IT 2 Mic -> FU 5 -> OT 3 USB Streaming)
            12, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 2, 0x01, 0x02, 0, 1, 0x01, 0x00, 0, 0,
            9, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 5, 2, 1, 0x03, 0x00, 0,
            9, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 3, 0x01, 0x01, 0, 5, 0,
            9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x00, 0,
            7, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x01, 0x01, 0x00,
            11, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 2, 2, 16, 1, 0x80, 0xBB, 0x00,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ADAPTIVE, 0xC0, 0x00, 1,
        ];

        let desc = parse_usb_descriptors(&raw).expect("mic-only fu parse");
        assert!(desc.playback_volume_feature_unit(Some(1)).is_none());
        assert!(desc.playback_volume_feature_unit(None).is_none());
        assert!(!desc.has_volume_control());
    }

    #[test]
    fn parses_uac2_clock_selector_and_terminal_clock_links() {
        let raw = vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x40, 0x00, 0x00,
            // Dual crystals: CS 41 (44.1k family) and CS 42 (48k family) behind ClockSelector 40
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x01, 0x07, 0, 0,
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 42, 0x01, 0x07, 0, 0,
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SELECTOR, 40, 2, 41, 42, 0x03,
            // UAC2 InputTerminal ID=1 linked to ClockSelector 40
            17, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 1, 0x01, 0x01, 0, 40, 2, 0x03, 0, 0, 0, 0, 0, 0, 0,
            // UAC2 FeatureUnit ID=10 sourced from IT 1
            18, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 10, 1,
            0x0F, 0, 0, 0, 0x0F, 0, 0, 0, 0x0F, 0, 0, 0, 0,
            // UAC2 OutputTerminal ID=3 Headphones sourced from FU 10, clocked by CSel 40
            12, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 3, 0x02, 0x03, 0, 10, 40, 0, 0, 0,
            9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0, 1, 0x01, 0, 0, 0, 2, 0x03, 0, 0, 0, 0,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 1, 4, 24,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC, 0x00, 0x01, 1,
        ];

        let desc = parse_usb_descriptors(&raw).expect("uac2 clock selector parse");
        assert_eq!(desc.clock_selectors.len(), 1);
        assert_eq!(desc.clock_selectors[0].id, 40);
        assert_eq!(desc.clock_selectors[0].source_ids, vec![41, 42]);
        assert_eq!(desc.clock_entity_for_terminal(Some(1)), Some(40));
        assert_eq!(desc.clock_source_ids_for_terminal(Some(1)), vec![41, 42]);
        assert_eq!(desc.clock_selector_pin_for_source(Some(1), 41), Some((40, 1)));
        assert_eq!(desc.clock_selector_pin_for_source(Some(1), 42), Some((40, 2)));
        let tree = desc.format_descriptor_tree();
        assert!(tree.contains("ClockSelector ID=40 pins=[41, 42]"));
        assert!(tree.contains("clk=40"));
    }

    #[test]
    fn uac2_dop_and_pcm_plus_raw_bits_are_not_raw_dsd() {
        let make_uac2_with_fmt = |bm_formats: u32| -> Vec<u8> {
            let f = bm_formats.to_le_bytes();
            vec![
                9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
                9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
                9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x20, 0x00, 0x00,
                8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x01, 0x07, 0, 0,
                9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
                16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0, 1, f[0], f[1], f[2], f[3], 2, 0x03, 0, 0, 0, 0,
                6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 1, 4, 32,
                7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC, 0x00, 0x01, 1,
            ]
        };

        // DoP-only (0x10) must NOT be treated as markerless raw DSD.
        let dop = parse_usb_descriptors(&make_uac2_with_fmt(UAC2_FORMAT_DSD_DOP_BIT)).unwrap();
        assert!(!dop.alt_settings[0].is_raw_dsd);

        // PCM | DoP (0x11) and PCM | RAW_DATA (0x8000_0001) must stay PCM.
        let pcm_dop =
            parse_usb_descriptors(&make_uac2_with_fmt(UAC2_FORMAT_PCM | UAC2_FORMAT_DSD_DOP_BIT))
                .unwrap();
        assert!(!pcm_dop.alt_settings[0].is_raw_dsd);

        let pcm_raw =
            parse_usb_descriptors(&make_uac2_with_fmt(UAC2_FORMAT_PCM | UAC2_FORMAT_RAW_DATA))
                .unwrap();
        assert!(!pcm_raw.alt_settings[0].is_raw_dsd);

        // Pure RAW_DATA and pure DSD_NATIVE_BIT MUST be treated as raw DSD.
        let raw_only = parse_usb_descriptors(&make_uac2_with_fmt(UAC2_FORMAT_RAW_DATA)).unwrap();
        assert!(raw_only.alt_settings[0].is_raw_dsd);

        let native_only =
            parse_usb_descriptors(&make_uac2_with_fmt(UAC2_FORMAT_DSD_NATIVE_BIT)).unwrap();
        assert!(native_only.alt_settings[0].is_raw_dsd);
    }

    #[test]
    fn playback_feature_unit_traverses_mixer_and_selector_while_rejecting_mic() {
        let raw = vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x00, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x01, 0x50, 0x00, 1, 1,
            // IT 1 = USB Streaming (playback), IT 2 = Microphone (capture)
            12, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 1, 0x01, 0x01, 0, 2, 0x03, 0x00, 0, 0,
            12, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 2, 0x01, 0x02, 0, 1, 0x01, 0x00, 0, 0,
            // Capture-only Mic FU 5 (IT 2 -> FU 5 -> OT 8 USB Streaming)
            9, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 5, 2, 1, 0x03, 0x00, 0,
            9, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 8, 0x01, 0x01, 0, 5, 0,
            // Playback chain with MixerUnit 20 mixing [Mic 2, USB 1] -> SelectorUnit 21 [20] -> FU 10 -> OT 4 Headphones
            13, USB_DESC_CS_INTERFACE, AC_MIXER_UNIT, 20, 2, 2, 1, 2, 0x03, 0x00, 0, 0, 0,
            7, USB_DESC_CS_INTERFACE, AC_SELECTOR_UNIT, 21, 1, 20, 0,
            9, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 10, 21, 1, 0x03, 0x00, 0,
            9, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 4, 0x02, 0x03, 0, 10, 0,
            9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x00, 0,
            7, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0x01, 0x01, 0x00,
            11, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 0x01, 2, 2, 16, 1, 0x80, 0xBB, 0x00,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ADAPTIVE, 0xC0, 0x00, 1,
        ];

        let desc = parse_usb_descriptors(&raw).expect("mixer/selector topology parse");
        assert_eq!(desc.intermediate_units.len(), 2);
        let fu = desc.playback_volume_feature_unit(Some(1)).expect("should traverse mixer+selector");
        assert_eq!(fu.id, 10);
        let tree = desc.format_descriptor_tree();
        assert!(tree.contains("Unit ID=20 subtype=0x04 srcs=[2, 1]"));
        assert!(tree.contains("Unit ID=21 subtype=0x05 srcs=[20]"));
    }

    #[test]
    fn uac2_fu_requires_rw_0b11_bits() {
        let make_uac2_fu = |master_ctl: u8, ch1_ctl: u8, ch2_ctl: u8| -> Vec<u8> {
            vec![
                9, USB_DESC_CONFIG, 0x00, 0x00, 2, 1, 0, 0x80, 50,
                9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
                9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x30, 0x00, 0x00,
                8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x01, 0x07, 0, 0,
                17, USB_DESC_CS_INTERFACE, AC_INPUT_TERMINAL, 1, 0x01, 0x01, 0, 41, 2, 0x03, 0, 0, 0, 0, 0, 0, 0,
                // UAC2 Feature Unit (4 bytes per control slot)
                18, USB_DESC_CS_INTERFACE, AC_FEATURE_UNIT, 10, 1,
                master_ctl, 0, 0, 0,
                ch1_ctl, 0, 0, 0,
                ch2_ctl, 0, 0, 0,
                0,
                12, USB_DESC_CS_INTERFACE, AC_OUTPUT_TERMINAL, 4, 0x02, 0x03, 0, 10, 41, 0, 0, 0,
                9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
                16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0, 1, 0x01, 0x00, 0x00, 0x00, 2, 0x03, 0, 0, 0, 0,
                6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 1, 4, 24,
                7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC, 0x00, 0x01, 1,
            ]
        };

        // Read-only (0b01) mute (bits 0..1) and volume (bits 2..3) must NOT advertise writable control.
        let ro_desc = parse_usb_descriptors(&make_uac2_fu(0x05, 0x05, 0x05)).unwrap();
        assert!(ro_desc.playback_volume_feature_unit(Some(1)).is_none());
        let ro_fu = &ro_desc.feature_units[0];
        assert!(!ro_fu.has_mute);
        assert!(!ro_fu.has_volume);
        assert!(!ro_fu.master_has_volume);
        assert_eq!(ro_fu.channel_volume_mask, 0);

        // Read-write (0b11) mute (0x03) and volume (0x0C) must advertise writable control.
        let rw_desc = parse_usb_descriptors(&make_uac2_fu(0x0F, 0x00, 0x00)).unwrap();
        let rw_fu = rw_desc.playback_volume_feature_unit(Some(1)).unwrap();
        assert!(rw_fu.has_mute);
        assert!(rw_fu.has_volume);
        assert!(rw_fu.master_has_volume);
    }

    #[test]
    fn uac2_implicit_feedback_skips_ordinary_mic() {
        // OUT alt is async with no explicit feedback EP; IN alt is an ordinary mic
        // (usage bits = 0x00 Data, NOT 0x20 Implicit Feedback Data).
        let raw = vec![
            9, USB_DESC_CONFIG, 0x00, 0x00, 3, 1, 0, 0x80, 50,
            9, USB_DESC_INTERFACE, 0, 0, 0, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOCONTROL, 0x20, 0,
            9, USB_DESC_CS_INTERFACE, AC_HEADER, 0x00, 0x02, 0x08, 0x20, 0x00, 0x00,
            8, USB_DESC_CS_INTERFACE, AC_CLOCK_SOURCE, 41, 0x01, 0x07, 0, 0,
            // Playback AS OUT (IF 1, Alt 1)
            9, USB_DESC_INTERFACE, 1, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 1, 0, 1, 0x01, 0x00, 0x00, 0x00, 2, 0x03, 0, 0, 0, 0,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 1, 4, 24,
            7, USB_DESC_ENDPOINT, 0x01, EP_TYPE_ISOCH | EP_SYNC_ASYNC, 0x00, 0x01, 1,
            // Ordinary Microphone AS IN (IF 2, Alt 1) with usage = Data (0x00)
            9, USB_DESC_INTERFACE, 2, 1, 1, USB_CLASS_AUDIO, USB_SUBCLASS_AUDIOSTREAMING, 0x20, 0,
            16, USB_DESC_CS_INTERFACE, AS_GENERAL, 2, 0, 1, 0x01, 0x00, 0x00, 0x00, 1, 0x01, 0, 0, 0, 0,
            6, USB_DESC_CS_INTERFACE, AS_FORMAT_TYPE, 1, 2, 16,
            7, USB_DESC_ENDPOINT, 0x82, EP_TYPE_ISOCH | EP_SYNC_ASYNC, 0x40, 0x00, 1,
        ];
        let desc = parse_usb_descriptors(&raw).expect("parse ordinary mic descriptor");
        let out_alt = desc
            .alt_settings
            .iter()
            .find(|a| a.out_endpoint.is_some())
            .expect("playback alt");
        assert!(
            out_alt.implicit_feedback_interface.is_none(),
            "ordinary mic IN endpoint must NOT be paired as implicit feedback"
        );
        assert!(out_alt.feedback_endpoint.is_none());
    }
}
