# Speaker review admin — v5

This version changes usage segmentation to start a new session only after a gap greater than 60 minutes between consecutive included recordings. It adds a per-session WAV download containing detected speech chunks from the recordings in that session, concatenated in chronological order. Detected inactive spans are removed; short fades are applied at chunk edges to reduce clicks. The download button is shown for each displayed segment after analysis.

## Install

Replace the previous `speaker-identification.html`, `speaker-id.css`, and `speaker-id.js` with the files in this archive. Refresh recording metadata, then run analysis. Session audio is created locally from audio that the page downloads and decodes; it is not uploaded. The WAV is mono, 16 kHz, 16-bit PCM.

## Speech extraction caveat

The speech-time estimate and audio trimming use a heuristic energy gate, not a trained VAD. It may retain noise, trim quiet consonants, or leave some silence. Listen to the downloaded session audio before using it as evidence. If any recording in a session fails download/decode, the file contains detected speech only from successfully processed recordings; the analysis status lists errors.

Segments below the configured minimum speech duration remain omitted from display and therefore have no download button. They are still processed to determine whether they meet the threshold. Audio chunks remain in browser memory for the page session; reloading requires analysis again.

The speaker model, similarity scores, clustering, and local-only review state have the same limitations described in the earlier version: review matches manually, and do not treat a speaker label as identity proof. Verify the actual Supabase access policies, model host CORS, and browser compatibility before deployment.
