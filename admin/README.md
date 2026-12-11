# Speaker review admin page

A separate static admin page for exploratory speaker-similarity review. It uses the project's existing Supabase authentication and tables. The page downloads recordings from the `learn-recordings` bucket, decodes and analyzes them in the browser, and does not upload recordings or embeddings to a server.

## Install

1. Copy `speaker-identification.html`, `speaker-id.css`, and `speaker-id.js` into the same web directory as the existing admin pages (`index.html`, `logs.html`, etc.).
2. Verify the Supabase URL/key and bucket/table names in `speaker-id.js` against the deployed project.
3. Open `speaker-identification.html` over HTTPS, sign in as an admin, and test with a small number of clips first.
4. Add a link to the existing admin navigation if desired.

## Model dependency — verify before deployment

The page defaults to an ONNX ECAPA-TDNN community export URL. The model URL is editable under “Speaker model settings.” The implementation assumes a model that accepts a 16 kHz mono float32 waveform tensor and returns an embedding. Community ONNX conversions can differ in URL, input names/shapes, sample preprocessing, and output names. Verify that the chosen model file is actually present, permits cross-origin loading, has a suitable license, and accepts the expected inputs. If it does not, adjust `getModel` / `extractEmbedding` in `speaker-id.js` to the model's documented interface. This page cannot guarantee the selected community export is available or correct for your deployment.

ONNX Runtime Web is loaded from jsDelivr. The first model load can be large and require WebGPU/WASM-compatible browser hardware. Browser inference support and Supabase Storage CORS configuration must be tested on the browsers used by admins.

## Behavior and limitations

- Usage groups are per learner profile; a new segment starts when the gap between recording timestamps is greater than five minutes.
- A lightweight energy-based VAD estimates speech time. It is not a neural speech detector and can count noise or miss quiet speech.
- Segments under the configured speech-duration minimum are shown but not automatically clustered.
- Eligible segment embeddings are grouped with greedy cosine-similarity clustering. The default threshold is only a starting point, not a calibrated probability. Review assignments manually.
- Reference uploads are decoded in browser memory and compared against eligible segment vectors. Assignments are persisted only as review metadata in this browser's local storage.
- Export/import backs up manual assignments and exclusions, but not audio or embeddings. Local browser state is not shared between admins or devices.
- The tool is an investigative aid, not identity proof. Do not use automated clusters alone for punitive decisions.

## Required Supabase permissions

The signed-in admin role needs read access to `learn_profiles`, `learn_attempts`, and permission to create signed URLs for objects in `learn-recordings`. Reuse the project's existing RLS policies where possible. Never put a Supabase service-role key in this page.
