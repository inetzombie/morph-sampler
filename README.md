# Morph Sampler

A lean, phone-first, 100% **offline** PWA audio sampler, WAV-to-MP3 converter, drum slicer, melody transcriber, spectral/granular morpher, and 16-step pattern sequencer built with plain JavaScript and Web Audio API.

Audio never leaves your device. After the first load, the Service Worker caches every file so the app runs completely offline.

## Features
- **Load & Record:** Load WAV, MP3, OGG, M4A (file picker, drag-and-drop, or Android Web Share Target) or record directly from your microphone.
- **Local WAV ↔ MP3 Conversion:** Export any sample or song mixdown as 16-bit PCM WAV or MP3 (via bundled `@breezystack/lamejs`).
- **Keys (Single-Sound Instrument):** Offline YIN pitch detection, automatic zero-crossing sustain loop finder, ADSR envelope, multi-touch 2-octave keyboard, and Web MIDI input for USB MIDI keyboards.
- **Pads (Auto-Slicer):** Spectral-flux onset detection with adjustable sensitivity, rough drum classification (`KICK`, `SNARE`, `HAT`, `PERC`), 4×4 multi-touch pad grid, and manual slice start/end adjustment.
- **Melody → Notes:** Offline YIN monophonic pitch tracker that transcribes melodies into a note list and replays them with any loaded sample (or sends them straight to the sequencer).
- **Combine & Morph + FX:** Crossfade, STFT spectral morph (magnitude interpolation + coherent phase blend), granular synthesis mixing two sounds, and FX chain (reverse, pitch, lowpass/highpass filter, bitcrush, Schroeder reverb). Rendered sounds are saved as new samples.
- **Sequencer & Song Mixdown:** 16-step pattern sequencer (4 drum lanes + 1 melodic lane), BPM, swing, A/B/C/D pattern chaining, Euclidean beat generator, scale-constrained melody generator, and offline WAV/MP3 song mixdown.
- **Persistence & Visuals:** Samples and projects persist in IndexedDB. Includes Skin Lab palettes (Copper, Rainbow Obsidian, Cherenkov) with battery-friendly 30 fps living-pixel waveform mode.

## License
- App code: MIT License — `Copyright (c) 2026 der_zuhalter` (see [LICENSE](./LICENSE)).
- Bundled MP3 encoder: `@breezystack/lamejs` (LAME), LGPL-3.0 (see [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)).
