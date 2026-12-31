&lt;p align=&quot;center&quot;&gt;
  &lt;img src=&quot;./assets/images/icon-transparent.png&quot; width=&quot;120&quot; alt=&quot;Resonus Extended icon&quot; /&gt;
&lt;/p&gt;

&lt;h1 align=&quot;center&quot;&gt;Resonus Extended&lt;/h1&gt;

&lt;p align=&quot;center&quot;&gt;
  A personal audiophile-focused fork of &lt;a href=&quot;https://github.com/juananzzz/resonus&quot;&gt;&lt;b&gt;Resonus&lt;/b&gt;&lt;/a&gt; for self-hosted music servers and local lossless files.
&lt;/p&gt;

&lt;p align=&quot;center&quot;&gt;
  &lt;a href=&quot;https://www.navidrome.org&quot;&gt;&lt;img src=&quot;https://img.shields.io/badge/Navidrome-1F2A44?style=for-the-badge&quot; alt=&quot;Works with Navidrome&quot; /&gt;&lt;/a&gt;
  &lt;a href=&quot;https://opensubsonic.netlify.app&quot;&gt;&lt;img src=&quot;https://img.shields.io/badge/OpenSubsonic-2E7D32?style=for-the-badge&quot; alt=&quot;Works with OpenSubsonic&quot; /&gt;&lt;/a&gt;
  &lt;a href=&quot;https://jellyfin.org&quot;&gt;&lt;img src=&quot;https://img.shields.io/badge/Jellyfin-00A4DC?style=for-the-badge&quot; alt=&quot;Works with Jellyfin&quot; /&gt;&lt;/a&gt;
  &lt;a href=&quot;https://ampache.org&quot;&gt;&lt;img src=&quot;https://img.shields.io/badge/Ampache-E8590C?style=for-the-badge&quot; alt=&quot;Works with Ampache&quot; /&gt;&lt;/a&gt;
&lt;/p&gt;

## About This Fork

**Resonus Extended** is forked from [juananzzz/resonus](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fjuananzzz%2Fresonus). It keeps everything from the original player while adding a custom **Rust + Kotlin audiophile playback core** aimed at Android USB DAC and high-resolution listening.

> **No releases are published for this fork.**
> If you are looking for ready-to-install APK or `.ipa` builds, download the official **Resonus** release directly from the upstream repository:
> - **Official Resonus Releases:** [github.com/juananzzz/resonus/releases/latest](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fjuananzzz%2Fresonus%2Freleases%2Flatest)
> - **Upstream Source Code:** [github.com/juananzzz/resonus](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fjuananzzz%2Fresonus)

## What's Different from Original Resonus

- **Custom Rust Audio Engine (`audiophile-core`):** Lossless decoding via Symphonia with lock-free ring buffering and a decoupled audio output thread.
- **USB Exclusive Mode (UAC1 / UAC2):** Direct `usbdevfs` isochronous output bypassing the Android system mixer, with clock-family sample-rate negotiation, asynchronous & implicit feedback tracking, and per-DAC descriptor inspection.
- **Bit-Perfect & Pure Integer PCM Bypass:** Skips the float DSP pipeline when conditions are met (matched rate, no truncation, no mixer, no DSP/attenuation), and accurately reports active Bit-Perfect blockers when bypassed.
- **64-bit Float DSP Suite:** Parametric EQ (with AutoEQ import), FIR Convolver (with IR resampling), BS2B Crossfeed, ReplayGain, digital headroom, 16-bit TPDF dither, skip silence, crossfade, channel balance, and playback speed control.
- **DSD Playback:** Native DSD (`.dsf` / `.dff`), DoP packing (`0x05`/`0xFA`), and DSD-to-PCM decoding with headroom protection.
- **Safe Volume Management:** Playback Feature Unit topology detection, safe fallback to digital attenuation on dongles without hardware volume control, per-DAC (`VID:PID`) volume memory, hardware volume key sync, and `ACTION_AUDIO_BECOMING_NOISY` protection.
- **4-Stage Signal Path UI:** Detailed live view of source format, engine/DSP status, format negotiation, and output telemetry (feedback clock Hz, URB errors, underruns, volume mapping).
- **Android Output Fallbacks:** Support for Android Direct PCM, AAudio, OpenSL ES, and AudioTrack with multichannel-to-stereo downmix clamping when USB Exclusive is not in use.
- **Package ID Compatibility:** Retains `com.juananzzz.resonus` from upstream for local data compatibility when building your own APK.

## Upstream Features

Everything from original Resonus remains intact, including:

- **Servers & local playback:** Navidrome, OpenSubsonic, Jellyfin, Ampache, multi-profile login, multi-library support, automatic server address switching, and local device folders.
- **Listening & discovery:** Gapless playback, synced lyrics (TTML / enhanced LRC), mixes & autoplay, internet radio, podcasts, Chromecast / UPnP / Sonos casting, Navidrome Jam, scrobbling (Last.fm / ListenBrainz), Discord Rich Presence, and Android Auto (experimental).
- **Library & customization:** Offline mode, downloads, playlist folders, ratings, Wrapped stories, Material You themes, cover styles, settings backup, tablet/landscape layouts, and multi-language translations (including English and Vietnamese).

For upstream documentation, screenshots, and community links, see the [original Resonus repository](https://www.google.com/search?q=https%3A%2F%2Fgithub.com%2Fjuananzzz%2Fresonus).

## Contact

For questions or feedback regarding this fork: **contact@fadex.vn**

## License

Resonus and Resonus Extended are licensed under the [GNU General Public License v3.0 or later](https://www.google.com/search?q=.%2FLICENSE).
