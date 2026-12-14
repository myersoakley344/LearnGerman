"use strict";

const SUPABASE_URL = "https://coaiznrxtpdqatvfbsyi.supabase.co";
const SUPABASE_KEY = "sb_publishable_D0adyb95if5W2IH5WA9JOQ_ENePqpoh";
const RECORDING_BUCKET = "learn-recordings";
const GAP_MS = 60 * 60 * 1000;
const SAMPLE_RATE = 16000;
const WINDOW_SAMPLES = 24000;
const FRAME_SAMPLES = 320; // 20 ms
const MIN_WINDOW_SPEECH_SECONDS = 0.20;
const STORE_PREFIX = "learngerman_speaker_review_v5";
const MODEL_URL = "https://huggingface.co/kenrunio/transcriber-speaker-onnx/resolve/main/ecapa.onnx";
const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = id => document.getElementById(id);

let currentUser = null;
let profiles = [];
let recordings = [];
let segments = [];
let references = [];
let excluded = new Set();
let overrides = {};
let stableSpeakerIds = {};
let speakerNames = [];
let modelSession = null;
let modelSessionUrl = "";
let busy = false;

function setStatus(id, text, error = false) {
  const el = $(id);
  el.textContent = text;
  el.style.color = error ? "#a12626" : "#236b37";
}
function stateKey() { return `${STORE_PREFIX}:${currentUser?.id || "anonymous"}`; }
function saveState() {
  if (!currentUser) return;
  try {
    localStorage.setItem(stateKey(), JSON.stringify({ excluded: [...excluded], overrides, stableSpeakerIds, speakerNames }));
  } catch (error) { console.warn("Could not save review state", error); }
}
function loadState() {
  try {
    const v4 = JSON.parse(localStorage.getItem(`learngerman_speaker_review_v4:${currentUser.id}`) || "{}");
    const saved = JSON.parse(localStorage.getItem(stateKey()) || "{}");
    excluded = new Set(saved.excluded || v4.excluded || []);
    overrides = saved.overrides || v4.overrides || {};
    stableSpeakerIds = saved.stableSpeakerIds || v4.stableSpeakerIds || {};
    speakerNames = saved.speakerNames || v4.speakerNames || [];
  } catch { excluded = new Set(); overrides = {}; stableSpeakerIds = {}; speakerNames = []; }
}
function dateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown time" : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}
function seconds(value) { return `${Number(value || 0).toFixed(1)} s`; }
function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] ** 2; bb += b[i] ** 2; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : -1;
}
function normalize(vector) {
  const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  return norm ? Float32Array.from(vector, x => x / norm) : vector;
}
function averageVectors(vectors, weights = []) {
  if (!vectors.length) return null;
  const out = new Float32Array(vectors[0].length);
  let total = 0;
  vectors.forEach((vec, index) => {
    if (vec.length !== out.length) return;
    const weight = Math.max(0.1, Number(weights[index]) || 1);
    total += weight;
    for (let i = 0; i < out.length; i++) out[i] += vec[i] * weight;
  });
  if (!total) return null;
  for (let i = 0; i < out.length; i++) out[i] /= total;
  return normalize(out);
}
function setBusy(value) {
  busy = value;
  ["analyze-button", "refresh-button", "reanalyze-button", "clear-references-button"].forEach(id => { if ($(id)) $(id).disabled = value; });
  $("compare-reference-button").disabled = value || !$("reference-files").files.length;
}
async function verifyAdmin(user) {
  const { data, error } = await supabaseClient.from("learn_profiles").select("id, display_name, role").eq("id", user.id).single();
  if (error) throw error;
  if (data.role !== "admin") throw new Error("This account does not have the admin role.");
  return data;
}
async function enterAdmin(user) {
  const profile = await verifyAdmin(user);
  currentUser = user; loadState();
  $("login-screen").classList.add("hidden");
  $("admin-screen").classList.remove("hidden");
  $("admin-name").textContent = profile.display_name || user.email || "";
  await loadRecordings();
}
async function signIn(code) {
  const value = code.trim().toLowerCase();
  if (!value) throw new Error("Enter an access code.");
  const { data, error } = await supabaseClient.auth.signInWithPassword({ email: `${value}@malagasy.local`, password: value });
  if (error) throw error;
  try { await enterAdmin(data.user); } catch (err) { await supabaseClient.auth.signOut(); throw err; }
}
async function fetchAll(queryBuilder) {
  const rows = [], size = 1000;
  for (let from = 0; ; from += size) {
    const { data, error } = await queryBuilder().range(from, from + size - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < size) break;
  }
  return rows;
}
async function loadRecordings() {
  if (!currentUser) return;
  setStatus("main-message", "Loading profiles and recording metadata…");
  try {
    const [p, a] = await Promise.all([
      fetchAll(() => supabaseClient.from("learn_profiles").select("id, display_name, role").eq("role", "learner").order("display_name")),
      fetchAll(() => supabaseClient.from("learn_attempts").select("id, user_id, item_id, mode, audio_path, created_at, recording_finished_at, response_duration_ms").not("audio_path", "is", null).order("created_at", { ascending: true }))
    ]);
    profiles = p;
    const learnerIds = new Set(profiles.map(row => row.id));
    recordings = a.filter(row => learnerIds.has(row.user_id) && row.audio_path && row.created_at)
      .map(row => ({ ...row, key: String(row.id), time: row.recording_finished_at || row.created_at }))
      .sort((x, y) => new Date(x.time) - new Date(y.time));
    segments = [];
    $("export-button").disabled = recordings.length === 0;
    renderSegments();
    setStatus("main-message", `${profiles.length} learner profiles and ${recordings.length} audio recordings found. Choose recording types and analyze.`);
  } catch (error) { console.error(error); setStatus("main-message", error.message || String(error), true); }
}
function selectedModes() { return new Set([...document.querySelectorAll('input[name="mode"]:checked')].map(x => x.value)); }
function minimumSpeech() {
  const value = Number($("speech-threshold").value);
  return Number.isFinite(value) ? Math.max(1, Math.min(600, value)) : 30;
}
function similarityThreshold() {
  const value = Number($("cluster-threshold").value);
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0.5;
}
function makeSegment(userId, rows) {
  return { id: `seg:${userId}:${rows[0].key}:${rows.at(-1).key}`, userId, rows, start: rows[0].time, end: rows.at(-1).time, speechSeconds: 0, vector: null, speechChunks: [], eligible: false, speakerId: null };
}
function buildSegments() {
  const byUser = new Map(), modes = selectedModes();
  for (const row of recordings) {
    if (!modes.has(row.mode) || excluded.has(row.key)) continue;
    const list = byUser.get(row.user_id) || [];
    list.push(row); byUser.set(row.user_id, list);
  }
  const result = [];
  for (const [userId, rows] of byUser) {
    rows.sort((a, b) => new Date(a.time) - new Date(b.time));
    let group = [];
    for (const row of rows) {
      if (group.length && new Date(row.time) - new Date(group.at(-1).time) > GAP_MS) { result.push(makeSegment(userId, group)); group = []; }
      group.push(row);
    }
    if (group.length) result.push(makeSegment(userId, group));
  }
  return result.sort((a, b) => new Date(a.start) - new Date(b.start));
}
function profileName(id) { return profiles.find(p => p.id === id)?.display_name || id; }
function createSpeakerId(used = new Set()) {
  let i = 1, id;
  do { id = `Speaker ${i++}`; } while (speakerNames.includes(id) || used.has(id));
  speakerNames.push(id); return id;
}
function allSpeakerIds() {
  const ids = new Set(speakerNames);
  segments.forEach(s => { if (s.speakerId) ids.add(s.speakerId); });
  Object.values(overrides).forEach(x => { if (x) ids.add(x); });
  references.forEach(r => { if (r.speakerId) ids.add(r.speakerId); });
  return [...ids].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}
async function getModel() {
  const url = $("model-url").value.trim() || MODEL_URL;
  if (modelSession && modelSessionUrl === url) return modelSession;
  if (!window.ort) throw new Error("ONNX Runtime did not load; check network access.");
  window.ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
  setStatus("main-message", "Loading speaker model (about 84 MB on first use)…");
  modelSession = await window.ort.InferenceSession.create(url, { executionProviders: ["webgpu", "wasm"] });
  modelSessionUrl = url;
  return modelSession;
}
async function decodeAudio(blob) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) throw new Error("Web Audio API is unavailable.");
  const context = new AudioContextClass();
  try {
    const input = await context.decodeAudioData(await blob.arrayBuffer());
    const mono = new Float32Array(input.length);
    for (let channel = 0; channel < input.numberOfChannels; channel++) {
      const data = input.getChannelData(channel);
      for (let i = 0; i < input.length; i++) mono[i] += data[i] / input.numberOfChannels;
    }
    if (input.sampleRate === SAMPLE_RATE) return mono;
    const length = Math.max(1, Math.round(mono.length * SAMPLE_RATE / input.sampleRate));
    const output = new Float32Array(length), ratio = input.sampleRate / SAMPLE_RATE;
    for (let i = 0; i < length; i++) {
      const pos = i * ratio, left = Math.floor(pos), right = Math.min(left + 1, mono.length - 1);
      output[i] = mono[left] * (1 - (pos - left)) + mono[right] * (pos - left);
    }
    return output;
  } finally { await context.close(); }
}
function quantile(sorted, q) {
  if (!sorted.length) return 0;
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q)))];
}
function speechMask(wave) {
  const energies = [];
  for (let start = 0; start < wave.length; start += FRAME_SAMPLES) {
    const end = Math.min(start + FRAME_SAMPLES, wave.length); let sum = 0;
    for (let i = start; i < end; i++) sum += wave[i] * wave[i];
    energies.push(Math.sqrt(sum / Math.max(1, end - start)));
  }
  const sorted = [...energies].sort((a, b) => a - b), noise = quantile(sorted, 0.20);
  const startThreshold = Math.max(0.0025, noise * 2.0), continueThreshold = Math.max(0.0015, noise * 1.35);
  const active = new Uint8Array(energies.length); let inSpeech = false;
  for (let i = 0; i < energies.length; i++) {
    if (!inSpeech && energies[i] >= startThreshold) inSpeech = true;
    else if (inSpeech && energies[i] < continueThreshold) inSpeech = false;
    active[i] = inSpeech ? 1 : 0;
  }
  const maxGap = Math.round(0.20 * SAMPLE_RATE / FRAME_SAMPLES);
  let i = 0;
  while (i < active.length) {
    if (active[i]) { i++; continue; }
    const start = i; while (i < active.length && !active[i]) i++;
    if (start > 0 && i < active.length && i - start <= maxGap) active.fill(1, start, i);
  }
  const original = active.slice(), padFrames = Math.round(0.08 * SAMPLE_RATE / FRAME_SAMPLES);
  for (let frame = 0; frame < original.length; frame++) {
    if (original[frame]) active.fill(1, Math.max(0, frame - padFrames), Math.min(active.length, frame + padFrames + 1));
  }
  const frameSeconds = FRAME_SAMPLES / SAMPLE_RATE;
  let count = 0; for (const value of active) count += value;
  return { active, frameSeconds, seconds: count * frameSeconds };
}
function speechSecondsInWindow(vad, startSample, endSample) {
  const start = Math.max(0, Math.floor(startSample / FRAME_SAMPLES));
  const end = Math.min(vad.active.length, Math.ceil(endSample / FRAME_SAMPLES));
  let count = 0; for (let i = start; i < end; i++) count += vad.active[i];
  return count * vad.frameSeconds;
}
function extractSpeechChunks(wave, vad) {
  const chunks = [];
  let frame = 0;
  while (frame < vad.active.length) {
    while (frame < vad.active.length && !vad.active[frame]) frame++;
    if (frame >= vad.active.length) break;
    const startFrame = frame;
    while (frame < vad.active.length && vad.active[frame]) frame++;
    const start = Math.max(0, startFrame * FRAME_SAMPLES);
    const end = Math.min(wave.length, frame * FRAME_SAMPLES);
    if (end - start < SAMPLE_RATE * 0.04) continue;
    const chunk = wave.slice(start, end);
    // Short edge fades reduce clicks at joins in the downloaded concatenation.
    const fade = Math.min(Math.floor(SAMPLE_RATE * 0.008), Math.floor(chunk.length / 2));
    for (let j = 0; j < fade; j++) {
      const gain = (j + 1) / fade;
      chunk[j] *= gain;
      chunk[chunk.length - 1 - j] *= gain;
    }
    chunks.push(chunk);
  }
  return chunks;
}
async function inferWindow(samples, session) {
  const feeds = { [session.inputNames[0]]: new window.ort.Tensor("float32", samples, [1, WINDOW_SAMPLES]) };
  for (const name of session.inputNames.slice(1)) {
    if (/len/i.test(name)) feeds[name] = new window.ort.Tensor("float32", Float32Array.of(1), [1]);
  }
  const outputs = await session.run(feeds), output = outputs[session.outputNames[0]];
  if (!output?.data?.length) throw new Error("Model returned an empty speaker embedding.");
  return normalize(Float32Array.from(output.data));
}
async function embedAudio(wave, session, vad = speechMask(wave)) {
  const vectors = [], weights = [];
  for (let start = 0; start < wave.length; start += WINDOW_SAMPLES) {
    const end = Math.min(start + WINDOW_SAMPLES, wave.length);
    if (end - start < SAMPLE_RATE * 0.5) continue;
    const speech = speechSecondsInWindow(vad, start, end);
    if (speech < MIN_WINDOW_SPEECH_SECONDS) continue;
    const input = new Float32Array(WINDOW_SAMPLES);
    input.set(wave.subarray(start, end));
    vectors.push(await inferWindow(input, session)); weights.push(speech);
  }
  if (!vectors.length) throw new Error("No 1.5-second model window contained enough estimated speech.");
  return averageVectors(vectors, weights);
}
async function signedAudioUrl(path) {
  const { data, error } = await supabaseClient.storage.from(RECORDING_BUCKET).createSignedUrl(path, 3600);
  if (error) throw error;
  return data.signedUrl;
}
async function fetchRecording(record) {
  const url = await signedAudioUrl(record.audio_path), response = await fetch(url);
  if (!response.ok) throw new Error(`Audio download failed (HTTP ${response.status}).`);
  return { blob: await response.blob(), url };
}
function wavHeader(dataBytes) {
  const buffer = new ArrayBuffer(44), view = new DataView(buffer);
  const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, "RIFF"); view.setUint32(4, 36 + dataBytes, true); text(8, "WAVE");
  text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true); view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, dataBytes, true);
  return buffer;
}
function pcmChunk(samples) {
  const buffer = new ArrayBuffer(samples.length * 2), view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
  }
  return buffer;
}
function downloadSessionSpeech(segment) {
  if (!segment.speechChunks?.length) {
    setStatus("main-message", "No detected speech is available for this segment.", true);
    return;
  }
  const totalSamples = segment.speechChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const wavParts = [wavHeader(totalSamples * 2), ...segment.speechChunks.map(pcmChunk)];
  const blob = new Blob(wavParts, { type: "audio/wav" });
  const url = URL.createObjectURL(blob), link = document.createElement("a");
  const safeProfile = profileName(segment.userId).replace(/[^a-z0-9_-]+/gi, "_").slice(0, 50);
  const date = new Date(segment.start).toISOString().replace(/[:.]/g, "-");
  link.href = url; link.download = `${safeProfile}_${date}_speech.wav`;
  document.body.appendChild(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  setStatus("main-message", `Downloaded detected speech for ${profileName(segment.userId)} (${seconds(totalSamples / SAMPLE_RATE)} audio).`);
}
async function analyze() {
  if (busy) return;
  if (!recordings.length) { setStatus("main-message", "No recordings loaded.", true); return; }
  setBusy(true); $("model-progress").classList.remove("hidden");
  const bar = $("progress-bar");
  try {
    const session = await getModel();
    segments = buildSegments();
    const total = segments.reduce((sum, segment) => sum + segment.rows.length, 0);
    let done = 0; const failures = [];
    for (const segment of segments) {
      const vectors = [], weights = [];
      segment.speechSeconds = 0; segment.speechChunks = [];
      for (const row of segment.rows) {
        row.audioUrl = null; row.speechSeconds = 0;
        try {
          const { blob, url } = await fetchRecording(row); row.audioUrl = url;
          const wave = await decodeAudio(blob), vad = speechMask(wave);
          row.speechSeconds = vad.seconds; segment.speechSeconds += vad.seconds;
          segment.speechChunks.push(...extractSpeechChunks(wave, vad));
          const vector = await embedAudio(wave, session, vad);
          vectors.push(vector); weights.push(Math.max(0.1, vad.seconds));
        } catch (error) { failures.push(`${profileName(segment.userId)} ${dateTime(row.time)}: ${error.message || error}`); }
        done++; bar.style.width = `${Math.round(done / Math.max(1, total) * 100)}%`;
        setStatus("main-message", `Analyzing recording ${done} of ${total}…`);
      }
      segment.vector = averageVectors(vectors, weights);
      segment.eligible = segment.speechSeconds >= minimumSpeech();
    }
    clusterSegments(); renderSegments();
    $("export-button").disabled = false; $("reanalyze-button").disabled = false;
    const shown = segments.filter(s => s.speechSeconds >= minimumSpeech()).length;
    const omitted = segments.length - shown;
    const summary = `Analysis finished: ${shown} segment(s) shown with at least ${minimumSpeech()} estimated speech seconds; ${omitted} shorter segment(s) omitted. Download buttons export detected speech for each shown session.`;
    const failuresText = failures.length ? ` ${failures.length} recording(s) failed; first errors: ${failures.slice(0, 3).join(" | ")}${failures.length > 3 ? " | …" : ""}` : "";
    setStatus("main-message", summary + failuresText, failures.length > 0);
  } catch (error) { console.error(error); setStatus("main-message", error.message || String(error), true); }
  finally { setBusy(false); window.setTimeout(() => $("model-progress").classList.add("hidden"), 700); }
}
function clusterSegments() {
  const eligible = segments.filter(s => s.eligible && s.vector), clusters = [], used = new Set(), threshold = similarityThreshold();
  for (const segment of eligible) {
    let best = null, bestScore = -2;
    for (const cluster of clusters) { const score = cosine(segment.vector, cluster.vector); if (score > bestScore) { best = cluster; bestScore = score; } }
    if (best && bestScore >= threshold) {
      best.members.push(segment); best.vector = averageVectors(best.members.map(s => s.vector), best.members.map(s => s.speechSeconds));
      segment.autoSpeakerId = best.id;
    } else {
      const prior = stableSpeakerIds[segment.id], id = prior && !used.has(prior) ? prior : createSpeakerId(used);
      used.add(id); clusters.push({ id, vector: segment.vector, members: [segment] }); segment.autoSpeakerId = id;
    }
    stableSpeakerIds[segment.id] = segment.autoSpeakerId;
    segment.speakerId = segment.vector ? (overrides[segment.id] || segment.autoSpeakerId) : null;
  }
  saveState();
}
function speakerSelect(selected) {
  const select = document.createElement("select"); select.setAttribute("aria-label", "Assign speaker ID");
  const none = document.createElement("option"); none.value = ""; none.textContent = "Unassigned"; select.append(none);
  allSpeakerIds().forEach(id => { const option = document.createElement("option"); option.value = id; option.textContent = id; select.append(option); });
  const create = document.createElement("option"); create.value = "__new__"; create.textContent = "+ Create new speaker ID"; select.append(create);
  select.value = selected || ""; return select;
}
function renderSegments() {
  const root = $("segments-list"); root.replaceChildren();
  const visible = segments.filter(segment => segment.speechSeconds >= minimumSpeech());
  if (!visible.length) {
    root.className = "results empty-state";
    root.textContent = segments.length ? `No segments reached ${minimumSpeech()} estimated speech seconds.` : (recordings.length ? "Run analysis to build usage segments." : "No recordings loaded.");
    return;
  }
  root.className = "results";
  for (const segment of visible) {
    const card = document.createElement("article"); card.className = "result-card";
    const header = document.createElement("div"); header.className = "result-head";
    const title = document.createElement("div"); title.className = "result-title"; title.textContent = `${profileName(segment.userId)} · ${dateTime(segment.start)} – ${dateTime(segment.end)}`;
    const badge = document.createElement("span"); badge.className = `badge ${segment.vector ? "good" : "warn"}`; badge.textContent = segment.speakerId || (segment.vector ? "Unassigned" : "Embedding unavailable");
    header.append(title, badge); card.append(header);
    const meta = document.createElement("div"); meta.className = "result-meta";
    meta.textContent = `${segment.rows.length} recording(s) · ${seconds(segment.speechSeconds)} estimated speech · ${segment.vector ? `automatic suggestion: ${segment.autoSpeakerId || "—"}` : "No usable speaker embedding; review recording errors."}`;
    card.append(meta);
    const actions = document.createElement("div"); actions.className = "button-row";
    const download = document.createElement("button"); download.type = "button"; download.className = "secondary";
    download.textContent = segment.speechChunks.length ? `Download concatenated speech (${seconds(segment.speechChunks.reduce((n, c) => n + c.length, 0) / SAMPLE_RATE)})` : "No detected speech audio";
    download.disabled = !segment.speechChunks.length;
    download.addEventListener("click", () => downloadSessionSpeech(segment)); actions.append(download); card.append(actions);
    if (segment.vector) {
      const select = speakerSelect(segment.speakerId);
      select.addEventListener("change", () => {
        if (select.value === "__new__") overrides[segment.id] = createSpeakerId();
        else if (select.value) overrides[segment.id] = select.value;
        else delete overrides[segment.id];
        segment.speakerId = overrides[segment.id] || segment.autoSpeakerId; saveState(); renderSegments(); renderReferences();
      });
      card.append(select);
    }
    const rows = document.createElement("div"); rows.className = "recordings";
    for (const row of segment.rows) {
      const line = document.createElement("div"); line.className = "recording-row";
      const info = document.createElement("span"); info.textContent = `${dateTime(row.time)} · ${row.mode || "unknown"} · ${seconds(row.speechSeconds)}`;
      const label = document.createElement("label"), check = document.createElement("input"); check.type = "checkbox"; check.checked = excluded.has(row.key);
      check.addEventListener("change", () => { if (check.checked) excluded.add(row.key); else excluded.delete(row.key); saveState(); });
      label.append(check, document.createTextNode("Exclude next analysis")); line.append(info, label);
      if (row.audioUrl) { const audio = document.createElement("audio"); audio.controls = true; audio.preload = "none"; audio.src = row.audioUrl; line.append(audio); }
      rows.append(line);
    }
    card.append(rows); root.append(card);
  }
}
async function analyzeReferences() {
  if (busy) return;
  const files = [...$("reference-files").files];
  if (!files.length) { setStatus("main-message", "Choose at least one audio file.", true); return; }
  setBusy(true); references = [];
  try {
    const session = await getModel();
    for (const file of files) {
      try {
        const wave = await decodeAudio(file), vad = speechMask(wave), vector = await embedAudio(wave, session, vad);
        const scores = segments.filter(s => s.eligible && s.vector).map(s => ({ segment: s, score: cosine(vector, s.vector) })).sort((a, b) => b.score - a.score);
        references.push({ id: `ref:${crypto.randomUUID()}`, name: file.name, speechSeconds: vad.seconds, scores, suggestedSpeakerId: scores[0]?.segment.speakerId || "", speakerId: "" });
      } catch (error) { references.push({ id: `ref:${crypto.randomUUID()}`, name: file.name, error: error.message || String(error) }); }
    }
    renderReferences(); setStatus("main-message", `Analyzed ${references.length} reference file(s). Reference audio remains in browser memory.`);
  } catch (error) { console.error(error); setStatus("main-message", error.message || String(error), true); }
  finally { setBusy(false); }
}
function renderReferences() {
  const root = $("reference-list"); root.replaceChildren();
  if (!references.length) { root.className = "results empty-state"; root.textContent = "No reference audio analyzed."; return; }
  root.className = "results";
  for (const reference of references) {
    const card = document.createElement("article"); card.className = "result-card";
    const header = document.createElement("div"); header.className = "result-head";
    const title = document.createElement("div"); title.className = "result-title"; title.textContent = reference.name;
    const badge = document.createElement("span"); badge.className = `badge ${reference.error ? "warn" : "good"}`; badge.textContent = reference.error || `${seconds(reference.speechSeconds)} estimated speech`;
    header.append(title, badge); card.append(header);
    if (!reference.error) {
      const label = document.createElement("label"); label.textContent = "Assign reference to speaker ID";
      const select = speakerSelect(reference.speakerId || reference.suggestedSpeakerId);
      select.addEventListener("change", () => { if (select.value === "__new__") reference.speakerId = createSpeakerId(); else reference.speakerId = select.value; saveState(); renderReferences(); });
      label.append(select); card.append(label);
      const best = reference.scores?.[0], note = document.createElement("div"); note.className = "result-meta";
      note.textContent = best ? `Suggested closest segment: ${profileName(best.segment.userId)} · ${dateTime(best.segment.start)} · similarity ${best.score.toFixed(3)}. Review before assigning.` : "No eligible website segments available."; card.append(note);
      const details = document.createElement("details"), summary = document.createElement("summary"); summary.textContent = "Closest segment matches"; details.append(summary);
      const list = document.createElement("div"); list.className = "result-meta";
      (reference.scores || []).slice(0, 10).forEach(entry => { const line = document.createElement("div"); line.textContent = `${profileName(entry.segment.userId)} · ${dateTime(entry.segment.start)} · ${entry.segment.speakerId || "unassigned"} · ${entry.score.toFixed(3)}`; list.append(line); });
      details.append(list); card.append(details);
    }
    root.append(card);
  }
}
function exportData() {
  const data = { format: "learngerman-speaker-review-v5", exportedAt: new Date().toISOString(), excluded: [...excluded], overrides, stableSpeakerIds, speakerNames,
    segments: segments.map(s => ({ id: s.id, userId: s.userId, start: s.start, end: s.end, recordingIds: s.rows.map(r => r.key), speechSeconds: s.speechSeconds, eligible: s.eligible, speakerId: s.speakerId, autoSpeakerId: s.autoSpeakerId })) };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a"); link.href = url; link.download = "speaker-review-export.json"; link.click(); URL.revokeObjectURL(url);
}
async function importData(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!["learngerman-speaker-review-v1", "learngerman-speaker-review-v2", "learngerman-speaker-review-v3", "learngerman-speaker-review-v4", "learngerman-speaker-review-v5"].includes(data.format)) throw new Error("Unsupported review-data file.");
    excluded = new Set(data.excluded || []); overrides = data.overrides || {}; stableSpeakerIds = data.stableSpeakerIds || data.autoSpeakerBySegment || {}; speakerNames = data.speakerNames || [];
    saveState(); setStatus("main-message", "Review labels imported. Analyze again to apply them."); renderSegments();
  } catch (error) { setStatus("main-message", error.message || String(error), true); }
}
$("login-form").addEventListener("submit", async event => { event.preventDefault(); setStatus("login-message", "Signing in…"); try { await signIn($("access-code").value); setStatus("login-message", ""); } catch (error) { console.error(error); setStatus("login-message", error.message || "Sign-in failed.", true); } });
$("logout-button").addEventListener("click", async () => { await supabaseClient.auth.signOut(); location.reload(); });
$("analyze-button").addEventListener("click", analyze);
$("reanalyze-button").addEventListener("click", analyze);
$("refresh-button").addEventListener("click", loadRecordings);
$("compare-reference-button").addEventListener("click", analyzeReferences);
$("clear-references-button").addEventListener("click", () => { references = []; $("reference-files").value = ""; renderReferences(); setBusy(false); });
$("reference-files").addEventListener("change", () => { $("compare-reference-button").disabled = busy || !$("reference-files").files.length; });
$("export-button").addEventListener("click", exportData);
$("import-file").addEventListener("change", event => { const file = event.target.files?.[0]; if (file) void importData(file); event.target.value = ""; });
async function restoreSession() {
  const { data, error } = await supabaseClient.auth.getSession();
  if (error || !data.session?.user) return;
  try { await enterAdmin(data.session.user); }
  catch (adminError) { console.error(adminError); await supabaseClient.auth.signOut(); setStatus("login-message", adminError.message || "Admin access unavailable.", true); }
}
restoreSession();
