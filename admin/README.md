# Speaker review admin page — fixed model window handling

This replacement fixes the `Got: 51416 Expected: 24000` model input error. The chosen ECAPA ONNX export expects a fixed input of 24,000 samples (1.5 seconds) at 16 kHz, not arbitrary-length audio. The application now splits recordings and reference clips into 1.5-second windows, pads the final partial window to the expected size when it contains at least 0.5 seconds of audio, skips windows with less than 0.25 seconds of estimated speech, and combines the resulting normalized embeddings. This is based on the ONNX model documentation and its use in the Transcriber project: https://huggingface.co/kenrunio/transcriber-speaker-onnx and https://github.com/kenrunio/transcriber.

## Replace the previous page

Copy `speaker-identification.html`, `speaker-id.css`, and `speaker-id.js` into the same directory as the existing admin pages, replacing files from the earlier speaker-review ZIP. Sign in and run analysis again. The first model download is approximately 84 MB. Refresh the recordings before a new analysis if needed.

## About the 30-second result

The previous output is not evidence that only one segment contained 30 seconds of speech. The model rejected recordings whose waveform tensor was longer than its fixed 24,000-sample input; those recordings did not yield embeddings. This fix permits longer recordings by processing them in model-sized windows. The 30-second eligibility measure is still a simple energy-based estimate, not a trained voice activity detector, so it can count noise or miss quiet speech. Check several clips manually and treat the threshold as approximate.

## Other limitations

- Usage segments are per learner profile and split when the gap between included recordings is greater than five minutes.
- Embeddings are grouped by greedy cosine similarity. The threshold is uncalibrated and not a probability; review assignments manually.
- Results, exclusions, and embeddings are not shared across browsers. Current persistent review state is in local storage; embeddings are recalculated on a later page load.
- Reference audio remains in browser memory and is not uploaded.
- The browser must be able to load ONNX Runtime, the model file, and signed Supabase recordings. Test model host CORS and Storage CORS in your actual deployment. The signed URLs expire after one hour.
- The tool is an investigative aid, not identity proof.
