# Speaker review admin — audio-only session export

This revision adds an audio-only preparation path. It lets an admin create session WAV downloads without loading or running the ONNX speaker-embedding model.

## Install

Replace `speaker-identification.html`, `speaker-id.css`, and `speaker-id.js` from the prior archive with these files. Open the separate admin page, sign in, and choose recording types.

- **Prepare session audio (no speaker model)** downloads, decodes, estimates speech spans, and prepares one concatenated WAV per qualifying session. It does not initialize/download ONNX Runtime or compute speaker embeddings.
- **Run full speaker analysis** does the same audio preparation and also loads/runs the speaker model and clusters eligible session embeddings.
- Sessions are per learner profile and split after a gap greater than 60 minutes between consecutive selected recordings.
- Sessions below the minimum estimated speech duration are omitted. The WAV is mono, 16 kHz, 16-bit PCM, with detected speech chunks concatenated chronologically. Brief detected gaps are removed, and short fades reduce clicks at joins.

Audio-only preparation still needs to retrieve each recording from Supabase and decode it in the browser. The first WAV download only appears after its session's recordings have been processed. It should be faster than full analysis because it avoids loading/running the embedding model, but time is still affected by audio volume, browser performance, and network speed.

## Limitations

Speech span detection and trimming use an energy-based heuristic, not a trained VAD. It may include noise or trim quiet speech; listen to the WAV before using it as evidence. If a recording fails to download/decode, the session file contains detected speech from successfully processed recordings only; the status message lists some errors.

Audio chunks are held in memory only for the current page session. Review assignments/exclusions use browser local storage and are not shared with other devices. Speaker similarity is an uncalibrated review aid, not identity proof. Check Supabase admin policies and Storage CORS on the deployed site. Do not expose a service-role key in client-side code.
