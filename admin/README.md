# Speaker review admin page

A separate static admin page for exploratory speaker-similarity review. It uses the project's existing Supabase authentication and tables. The page downloads recordings from the `learn-recordings` bucket, decodes and analyzes them in the browser, and does not upload recordings or embeddings to a server.

## Install

1. Copy `speaker-identification.html`, `speaker-id.css`, and `speaker-id.js` into the same web directory as the existing admin pages (`index.html`, `logs.html`, etc.).
2. Verify the Supabase URL/key and bucket/table names in `speaker-id.js` against the deployed project.
3. Open `speaker-identification.html` over HTTPS, sign in as an admin, and test with a small number of clips first.
4. Add a link to the existing admin navigation if desired.

## Model choice and validation

The page defaults to `kenrunio/transcriber-speaker-onnx`, an 84 MB ONNX format conversion of SpeechBrain ECAPA-TDNN. Its model card documents mono 16 kHz float32 input with shape `(batch, samples)`, internal 80-band filterbank preprocessing, and a speaker embedding output. The upstream model is trained on VoxCeleb 1 and 2 and is Apache-2.0 licensed. Model card: https://huggingface.co/kenrunio/transcriber-speaker-onnx . ONNX Runtime Web and the model are downloaded by the browser. Model host CORS, redirected download behavior, runtime compatibility, Supabase Storage signed-URL CORS, and the deployed RLS policies must still be tested in the actual host/browser.

The page dynamically reads the model input/output names but assumes the first input is a waveform tensor and any additional input containing `len` is a `[1]` float length. If a model version has different I/O, adjust `extractEmbedding` accordingly. The model URL is configurable in the page. Do not substitute an arbitrary ONNX speaker model without matching its preprocessing and input interface.

## Behavior and limitations

- Usage groups are per learner profile; a new segment starts when the gap between included recording timestamps is greater than five minutes.
- A lightweight energy gate estimates speech duration. It is not a neural VAD; background sounds may count as speech and quiet speech may be missed. The 30-second eligibility setting uses this estimate.
- Segments below the configured speech-duration minimum are shown but not automatically clustered.
- Eligible segment embeddings are grouped with greedy cosine-similarity clustering. The default threshold is an uncalibrated starting point, not a probability. Review assignments manually.
- Reference uploads are decoded in browser memory, compared against eligible segment vectors, and never uploaded. A closest-segment result is a suggestion; assigning a speaker ID is an explicit admin review action.
- Automatic speaker labels are preserved by segment ID in local browser storage where possible. Manual assignments, exclusions, and labels are local to that browser/admin session and are not shared between devices.
- Export/import backs up review metadata, not audio or embeddings. Reference assignments are temporary for the current page session.
- This is an investigative aid, not identity proof. Do not make punitive decisions from clusters alone.

## Required Supabase permissions

The signed-in admin role needs read access to `learn_profiles` and `learn_attempts`, plus permission to create signed URLs for objects in `learn-recordings`. Reuse the project's existing RLS policies where possible. Never put a Supabase service-role key in this page.
