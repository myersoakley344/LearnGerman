# Speaker review admin — v4 adjustments

This version implements the requested changes:

- Usage segments now split only when the gap between recordings is greater than 15 minutes.
- Speech duration uses 20 ms RMS frames with an adaptive two-threshold gate (hysteresis), bridging brief gaps up to 200 ms and extending detected speech boundaries by 80 ms. This is intended to avoid undercounting quiet consonants and syllable gaps compared with the earlier fixed 8e-3 RMS cutoff.
- Segments below the configured minimum speech duration are not rendered. They are still processed to measure speech duration, but omitted from the result list. A segment must also have an embedding to be automatically clustered; a qualifying segment with embedding failures is shown with an error status.
- The ECAPA model continues to receive fixed 1.5-second, 24,000-sample windows.

## Replace earlier version

Replace the prior `speaker-identification.html`, `speaker-id.css`, and `speaker-id.js` with the files in this archive. Refresh recordings and analyze again. The initial model download is approximately 84 MB.

## Important caveat about speech duration

The speech-time estimate is still a lightweight energy-based heuristic, not a trained voice activity detector. It can count background noise as speech or miss quiet speech; the smoothing can also slightly overestimate speech duration. A 2-second recording reported as 0.2 seconds may have been an artifact of the earlier aggressive threshold, but this updated estimate should be checked by listening to clips. If the estimate remains implausibly low, the next step is a dedicated VAD model, not simply lowering the 30-second segment threshold.

Segments below threshold are excluded from display, but the app must still download and inspect their audio in order to compute the speech estimate and know whether each segment passes.

## Other limitations

- The clustering similarity cutoff remains an uncalibrated starting point, not a probability. Human review is required.
- Recordings are analyzed in the browser; results are recalculated after reopening. Speaker review metadata is local to this browser.
- Check Supabase RLS/storage access and model-host CORS on the actual deployment. Never use a Supabase service-role key in client JavaScript.
