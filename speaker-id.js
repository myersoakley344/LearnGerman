"use strict";

const SUPABASE_URL = "https://coaiznrxtpdqatvfbsyi.supabase.co";
const SUPABASE_KEY = "sb_publishable_D0adyb95if5W2IH5WA9JOQ_ENePqpoh";
const RECORDING_BUCKET = "learn-recordings";
const GAP_MS = 60 * 60 * 1000;
const SAMPLE_RATE = 16000;
const WINDOW_SAMPLES = 24000;
const FRAME_SAMPLES = 320;
const MIN_WINDOW_SPEECH_SECONDS = 0.20;
const MODEL_URL = "https://huggingface.co/kenrunio/transcriber-speaker-onnx/resolve/main/ecapa.onnx";
const STORE_PREFIX = "learngerman_speaker_review_v6";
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

function setStatus(id, text, isError = false) {
  const element = $(id);
  element.textContent = text;
  element.style.color = isError ? "#a12626" : "#236b37";
}
function stateKey() { return `${STORE_PREFIX}:${currentUser?.id || "anonymous"}`; }
function saveState() {
  if (!currentUser) return;
  try {
    localStorage.setItem(stateKey(), JSON.stringify({
      excluded: [...excluded], overrides, stableSpeakerIds, speakerNames
    }));
  } catch (error) { console.warn("Could not save review state", error); }
}
function loadState() {
  try {
    const old = JSON.parse(localStorage.getItem(`learngerman_speaker_review_v5:${currentUser.id}`) || "{}");
    const saved = JSON.parse(localStorage.getItem(stateKey()) || "{}");
    excluded = new Set(saved.excluded || old.excluded || []);
    overrides = saved.overrides || old.overrides || {};
    stableSpeakerIds = saved.stableSpeakerIds || old.stableSpeakerIds || {};
    speakerNames = saved.speakerNames || old.speakerNames || [];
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
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : -1;
}
function normalize(vector) {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return norm ? Float32Array.from(vector, value => value / norm) : vector;
}
function averageVectors(vectors, weights = []) {
  if (!vectors.length) return null;
  const output = new Float32Array(vectors[0].length);
  let total = 0;
  vectors.forEach((vector, index) => {
    if (vector.length !== output.length) return;
    const weight = Math.max(0.1, Number(weights[index]) || 1);
    total += weight;
    for (let i = 0; i < output.length; i++) output[i] += vector[i] * weight;
  });
  if (!total) return null;
  for (let i = 0; i < output.length; i++) output[i] /= total;
  return normalize(output);
}
function setBusy(value) {
  busy = value;
  ["audio-only-button", "analyze-button", "refresh-button", "reanalyze-button", "clear-references-button"].forEach(id => {
    if ($(id)) $(id).disabled = value;
  });
  $("compare-reference-button").disabled = value || !$("reference-files").files.length;
}
function minimumSpeech() {
  const value = Number($("speech-threshold").value);
  return Number.isFinite(value) ? Math.max(1, Math.min(600, value)) : 30;
}
function similarityThreshold() {
  const value = Number($("cluster-threshold").value);
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0.5;
}
function selectedModes() {
  return new Set([...document.querySelectorAll('input[name="mode"]:checked')].map(input => input.value));
}

async function verifyAdmin(user) {
  const { data, error } = await supabaseClient.from("learn_profiles")
    .select("id, display_name, role").eq("id", user.id).single();
  if (error) throw error;
  if (data.role !== "admin") throw new Error("This account does not have the admin role.");
  return data;
}
async function enterAdmin(user) {
  const profile = await verifyAdmin(user);
  currentUser = user;
  loadState();
  $("login-screen").classList.add("hidden");
  $("admin-screen").classList.remove("hidden");
  $("admin-name").textContent = profile.display_name || user.email || "";
  await loadRecordings();
}
async function signIn(code) {
  const value = code.trim().toLowerCase();
  if (!value) throw new Error("Enter an access code.");
  const { data, error } = await supabaseClient.auth.signInWithPassword({
    email: `${value}@malagasy.local`, password: value
  });
  if (error) throw error;
  try { await enterAdmin(data.user); }
  catch (error) { await supabaseClient.auth.signOut(); throw error; }
}
async function fetchAll(queryBuilder) {
  const rows = [], pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await queryBuilder().range(offset, offset + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}
async function loadRecordings() {
  if (!currentUser) return;
  setStatus("main-message", "Loading profiles and recording metadata…");
  try {
    const [profileRows, attemptRows] = await Promise.all([
      fetchAll(() => supabaseClient.from("learn_profiles")
        .select("id, display_name, role").eq("role", "learner").order("display_name")),
      fetchAll(() => supabaseClient.from("learn_attempts")
        .select("id, user_id, item_id, mode, audio_path, created_at, recording_finished_at, response_duration_ms")
        .not("audio_path", "is", null).order("created_at", { ascending: true }))
    ]);
    profiles = profileRows;
    const learnerIds = new Set(profiles.map(profile => profile.id));
    recordings = attemptRows.filter(row => learnerIds.has(row.user_id) && row.audio_path && row.created_at)
      .map(row => ({ ...row, key: String(row.id), time: row.recording_finished_at || row.created_at }))
      .sort((a, b) => new Date(a.time) - new Date(b.time));
    segments = [];
    $("export-button").disabled = recordings.length === 0;
    renderSegments();
    setStatus("main-message", `${profiles.length} learner profiles and ${recordings.length} recordings found. Choose recording types, then prepare audio or run full analysis.`);
  } catch (error) {
    console.error(error);
    setStatus("main-message", error.message || String(error), true);
  }
}
function profileName(id) { return profiles.find(profile => profile.id === id)?.display_name || id; }
function makeSegment(userId, rows) {
  return {
    id: `seg:${userId}:${rows[0].key}:${rows[rows.length - 1].key}`,
    userId, rows, start: rows[0].time, end: rows[rows.length - 1].time,
    speechSeconds: 0, speechChunks: [], vector: null, eligible: false,
    speakerId: null, autoSpeakerId: null
  };
}
function buildSegments() {
  const byUser = new Map(), modes = selectedModes();
  for (const row of recordings) {
    if (!modes.has(row.mode) || excluded.has(row.key)) continue;
    const list = byUser.get(row.user_id) || [];
    list.push(row);
    byUser.set(row.user_id, list);
  }
  const output = [];
  for (const [userId, rows] of byUser) {
    rows.sort((a, b) => new Date(a.time) - new Date(b.time));
    let group = [];
    for (const row of rows) {
      if (group.length && new Date(row.time) - new Date(group[group.length - 1].time) > GAP_MS) {
        output.push(makeSegment(userId, group));
        group = [];
      }
      group.push(row);
    }
    if (group.length) output.push(makeSegment(userId, group));
  }
  return output.sort((a, b) => new Date(a.start) - new Date(b.start));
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
      const samples = input.getChannelData(channel);
      for (let i = 0; i < input.length; i++) mono[i] += samples[i] / input.numberOfChannels;
    }
    if (input.sampleRate === SAMPLE_RATE) return mono;
    const outputLength = Math.max(1, Math.round(mono.length * SAMPLE_RATE / input.sampleRate));
    const output = new Float32Array(outputLength), ratio = input.sampleRate / SAMPLE_RATE;
    for (let i = 0; i < outputLength; i++) {
      const position = i * ratio, left = Math.floor(position), right = Math.min(left + 1, mono.length - 1);
      output[i] = mono[left] * (1 - (position - left)) + mono[right] * (position - left);
    }
    return output;
  } finally { await context.close(); }
}
function quantile(sorted, q) {
  return sorted.length ? sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q)))] : 0;
}
function detectSpeech(wave) {
  const energies = [];
  for (let start = 0; start < wave.length; start += FRAME_SAMPLES) {
    const end = Math.min(start + FRAME_SAMPLES, wave.length);
    let energy = 0;
    for (let i = start; i < end; i++) energy += wave[i] * wave[i];
    energies.push(Math.sqrt(energy / Math.max(1, end - start)));
  }
  const sorted = [...energies].sort((a, b) => a - b);
  const noise = quantile(sorted, 0.2);
  const startThreshold = Math.max(0.0025, noise * 2.0);
  const continueThreshold = Math.max(0.0015, noise * 1.35);
  const active = new Uint8Array(energies.length);
  let inSpeech = false;
  for (let i = 0; i < energies.length; i++) {
    if (!inSpeech && energies[i] >= startThreshold) inSpeech = true;
    else if (inSpeech && energies[i] < continueThreshold) inSpeech = false;
    active[i] = inSpeech ? 1 : 0;
  }
  const gapLimit = Math.round(0.2 * SAMPLE_RATE / FRAME_SAMPLES);
  let i = 0;
  while (i < active.length) {
    if (active[i]) { i++; continue; }
    const start = i;
    while (i < active.length && !active[i]) i++;
    if (start > 0 && i < active.length && i - start <= gapLimit) active.fill(1, start, i);
  }
  const initial = active.slice();
  const padding = Math.round(0.08 * SAMPLE_RATE / FRAME_SAMPLES);
  for (let frame = 0; frame < initial.length; frame++) {
    if (initial[frame]) active.fill(1, Math.max(0, frame - padding), Math.min(active.length, frame + padding + 1));
  }
  let activeFrames = 0;
  for (const value of active) activeFrames += value;
  return { active, seconds: activeFrames * FRAME_SAMPLES / SAMPLE_RATE };
}
function speechChunks(wave, active) {
  const chunks = [];
  let frame = 0;
  while (frame < active.length) {
    while (frame < active.length && !active[frame]) frame++;
    if (frame >= active.length) break;
    const first = frame;
    while (frame < active.length && active[frame]) frame++;
    const start = first * FRAME_SAMPLES;
    const end = Math.min(wave.length, frame * FRAME_SAMPLES);
    if (end - start < SAMPLE_RATE * 0.04) continue;
    const chunk = wave.slice(start, end);
    const fadeSamples = Math.min(Math.floor(SAMPLE_RATE * 0.008), Math.floor(chunk.length / 2));
    for (let j = 0; j < fadeSamples; j++) {
      const gain = (j + 1) / fadeSamples;
      chunk[j] *= gain;
      chunk[chunk.length - 1 - j] *= gain;
    }
    chunks.push(chunk);
  }
  return chunks;
}
async function inferWindow(samples, session) {
  const feeds = {
    [session.inputNames[0]]: new window.ort.Tensor("float32", samples, [1, WINDOW_SAMPLES])
  };
  for (const name of session.inputNames.slice(1)) {
    if (/len/i.test(name)) feeds[name] = new window.ort.Tensor("float32", Float32Array.of(1), [1]);
  }
  const results = await session.run(feeds);
  const tensor = results[session.outputNames[0]];
  if (!tensor?.data?.length) throw new Error("Model returned an empty speaker embedding.");
  return normalize(Float32Array.from(tensor.data));
}
async function embedAudio(wave, active, session) {
  const vectors = [], weights = [];
  for (let start = 0; start < wave.length; start += WINDOW_SAMPLES) {
    const end = Math.min(start + WINDOW_SAMPLES, wave.length);
    if (end - start < SAMPLE_RATE * 0.5) continue;
    const firstFrame = Math.floor(start / FRAME_SAMPLES);
    const lastFrame = Math.min(active.length, Math.ceil(end / FRAME_SAMPLES));
    let speech = 0;
    for (let frame = firstFrame; frame < lastFrame; frame++) speech += active[frame];
    speech *= FRAME_SAMPLES / SAMPLE_RATE;
    if (speech < MIN_WINDOW_SPEECH_SECONDS) continue;
    const samples = new Float32Array(WINDOW_SAMPLES);
    samples.set(wave.subarray(start, end));
    vectors.push(await inferWindow(samples, session));
    weights.push(speech);
  }
  if (!vectors.length) throw new Error("No 1.5-second model window contained enough estimated speech.");
  return averageVectors(vectors, weights);
}
async function signedAudioUrl(path) {
  const { data, error } = await supabaseClient.storage.from(RECORDING_BUCKET).createSignedUrl(path, 3600);
  if (error) throw error;
  return data.signedUrl;
}
async function fetchRecording(row) {
  const url = await signedAudioUrl(row.audio_path);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Audio download failed (HTTP ${response.status}).`);
  return { blob: await response.blob(), url };
}

async function processSessions({ speakerAnalysis }) {
  if (busy) return;
  if (!recordings.length) { setStatus("main-message", "No recordings loaded.", true); return; }
  setBusy(true);
  $("model-progress").classList.remove("hidden");
  const progress = $("progress-bar");
  const errors = [];
  try {
    const session = speakerAnalysis ? await getModel() : null;
    segments = buildSegments();
    const total = segments.reduce((sum, segment) => sum + segment.rows.length, 0);
    let completed = 0;
    for (const segment of segments) {
      segment.speechSeconds = 0;
      segment.speechChunks = [];
      const vectors = [], vectorWeights = [];
      for (const row of segment.rows) {
        row.audioUrl = null;
        row.speechSeconds = 0;
        try {
          const { blob, url } = await fetchRecording(row);
          row.audioUrl = url;
          const wave = await decodeAudio(blob);
          const vad = detectSpeech(wave);
          row.speechSeconds = vad.seconds;
          segment.speechSeconds += vad.seconds;
          segment.speechChunks.push(...speechChunks(wave, vad.active));
          if (speakerAnalysis) {
            vectors.push(await embedAudio(wave, vad.active, session));
            vectorWeights.push(Math.max(0.1, vad.seconds));
          }
        } catch (error) {
          errors.push(`${profileName(segment.userId)} ${dateTime(row.time)}: ${error.message || error}`);
        }
        completed++;
        progress.style.width = `${Math.round(completed / Math.max(1, total) * 100)}%`;
        setStatus("main-message", `${speakerAnalysis ? "Analyzing" : "Preparing audio for"} recording ${completed} of ${total}…`);
      }
      segment.vector = speakerAnalysis ? averageVectors(vectors, vectorWeights) : null;
      segment.eligible = segment.speechSeconds >= minimumSpeech();
    }
    if (speakerAnalysis) clusterSegments();
    renderSegments();
    $("export-button").disabled = false;
    $("reanalyze-button").disabled = !speakerAnalysis;
    const shown = segments.filter(segment => segment.eligible).length;
    const hidden = segments.length - shown;
    const base = speakerAnalysis
      ? `Full analysis finished: ${shown} session(s) shown; ${hidden} below the speech threshold omitted.`
      : `Audio preparation finished without loading the speaker model: ${shown} session(s) shown; ${hidden} below the speech threshold omitted.`;
    const errorSummary = errors.length
      ? ` ${errors.length} recording(s) failed. First errors: ${errors.slice(0, 3).join(" | ")}${errors.length > 3 ? " | …" : ""}`
      : "";
    setStatus("main-message", base + errorSummary, errors.length > 0);
  } catch (error) {
    console.error(error);
    setStatus("main-message", error.message || String(error), true);
  } finally {
    setBusy(false);
    window.setTimeout(() => $("model-progress").classList.add("hidden"), 700);
  }
}
function clusterSegments() {
  const eligible = segments.filter(segment => segment.eligible && segment.vector);
  const clusters = [], usedIds = new Set(), threshold = similarityThreshold();
  for (const segment of eligible) {
    let best = null, bestScore = -2;
    for (const cluster of clusters) {
      const score = cosine(segment.vector, cluster.vector);
      if (score > bestScore) { best = cluster; bestScore = score; }
    }
    if (best && bestScore >= threshold) {
      best.members.push(segment);
      best.vector = averageVectors(best.members.map(item => item.vector), best.members.map(item => item.speechSeconds));
      segment.autoSpeakerId = best.id;
    } else {
      const previous = stableSpeakerIds[segment.id];
      const id = previous && !usedIds.has(previous) ? previous : createSpeakerId(usedIds);
      usedIds.add(id);
      clusters.push({ id, vector: segment.vector, members: [segment] });
      segment.autoSpeakerId = id;
    }
    stableSpeakerIds[segment.id] = segment.autoSpeakerId;
    segment.speakerId = overrides[segment.id] || segment.autoSpeakerId;
  }
  saveState();
}
function createSpeakerId(used = new Set()) {
  let number = 1, id;
  do { id = `Speaker ${number++}`; } while (speakerNames.includes(id) || used.has(id));
  speakerNames.push(id);
  return id;
}
function allSpeakerIds() {
  const ids = new Set(speakerNames);
  segments.forEach(segment => { if (segment.speakerId) ids.add(segment.speakerId); });
  Object.values(overrides).forEach(id => { if (id) ids.add(id); });
  references.forEach(reference => { if (reference.speakerId) ids.add(reference.speakerId); });
  return [...ids].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}
function speakerSelect(selected) {
  const select = document.createElement("select");
  select.setAttribute("aria-label", "Assign speaker ID");
  const blank = document.createElement("option"); blank.value = ""; blank.textContent = "Unassigned"; select.append(blank);
  allSpeakerIds().forEach(id => { const option = document.createElement("option"); option.value = id; option.textContent = id; select.append(option); });
  const create = document.createElement("option"); create.value = "__new__"; create.textContent = "+ Create new speaker ID"; select.append(create);
  select.value = selected || "";
  return select;
}
function wavHeader(audioBytes) {
  const buffer = new ArrayBuffer(44), view = new DataView(buffer);
  const write = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  write(0, "RIFF"); view.setUint32(4, 36 + audioBytes, true); write(8, "WAVE");
  write(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true); view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); write(36, "data"); view.setUint32(40, audioBytes, true);
  return buffer;
}
function pcmBuffer(samples) {
  const buffer = new ArrayBuffer(samples.length * 2), view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return buffer;
}
function downloadSessionAudio(segment) {
  const chunks = segment.speechChunks || [];
  if (!chunks.length) { setStatus("main-message", "No detected speech is available for this session.", true); return; }
  const sampleCount = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const blob = new Blob([wavHeader(sampleCount * 2), ...chunks.map(pcmBuffer)], { type: "audio/wav" });
  const url = URL.createObjectURL(blob), link = document.createElement("a");
  const profile = profileName(segment.userId).replace(/[^a-z0-9_-]+/gi, "_").slice(0, 50);
  const date = new Date(segment.start).toISOString().replace(/[:.]/g, "-");
  link.href = url; link.download = `${profile}_${date}_speech.wav`;
  document.body.appendChild(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  setStatus("main-message", `Downloaded ${seconds(sampleCount / SAMPLE_RATE)} of concatenated speech for ${profileName(segment.userId)}.`);
}
function renderSegments() {
  const root = $("segments-list");
  root.replaceChildren();
  const visible = segments.filter(segment => segment.speechSeconds >= minimumSpeech());
  if (!visible.length) {
    root.className = "results empty-state";
    root.textContent = segments.length
      ? `No sessions reached ${minimumSpeech()} estimated speech seconds.`
      : (recordings.length ? "Prepare session audio or run full analysis to build sessions." : "No recordings loaded.");
    return;
  }
  root.className = "results";
  for (const segment of visible) {
    const card = document.createElement("article"); card.className = "result-card";
    const header = document.createElement("div"); header.className = "result-head";
    const title = document.createElement("div"); title.className = "result-title";
    title.textContent = `${profileName(segment.userId)} · ${dateTime(segment.start)} – ${dateTime(segment.end)}`;
    const badge = document.createElement("span"); badge.className = `badge ${segment.vector ? "good" : "warn"}`;
    badge.textContent = segment.speakerId || (segment.vector ? "Unassigned" : "Audio ready · no speaker analysis");
    header.append(title, badge); card.append(header);
    const meta = document.createElement("div"); meta.className = "result-meta";
    meta.textContent = `${segment.rows.length} recording(s) · ${seconds(segment.speechSeconds)} estimated speech${segment.vector ? ` · automatic speaker suggestion: ${segment.autoSpeakerId || "—"}` : ""}`;
    card.append(meta);
    const actions = document.createElement("div"); actions.className = "button-row";
    const download = document.createElement("button"); download.type = "button"; download.className = "secondary";
    const audioSamples = (segment.speechChunks || []).reduce((sum, chunk) => sum + chunk.length, 0);
    download.textContent = audioSamples ? `Download concatenated speech (${seconds(audioSamples / SAMPLE_RATE)})` : "No speech audio available";
    download.disabled = audioSamples === 0;
    download.addEventListener("click", () => downloadSessionAudio(segment));
    actions.append(download); card.append(actions);
    if (segment.vector) {
      const select = speakerSelect(segment.speakerId);
      select.addEventListener("change", () => {
        if (select.value === "__new__") overrides[segment.id] = createSpeakerId();
        else if (select.value) overrides[segment.id] = select.value;
        else delete overrides[segment.id];
        segment.speakerId = overrides[segment.id] || segment.autoSpeakerId;
        saveState(); renderSegments(); renderReferences();
      });
      card.append(select);
    }
    const recordingsList = document.createElement("div"); recordingsList.className = "recordings";
    for (const row of segment.rows) {
      const line = document.createElement("div"); line.className = "recording-row";
      const info = document.createElement("span"); info.textContent = `${dateTime(row.time)} · ${row.mode || "unknown"} · ${seconds(row.speechSeconds)}`;
      const excludeLabel = document.createElement("label"), checkbox = document.createElement("input");
      checkbox.type = "checkbox"; checkbox.checked = excluded.has(row.key);
      checkbox.addEventListener("change", () => { if (checkbox.checked) excluded.add(row.key); else excluded.delete(row.key); saveState(); });
      excludeLabel.append(checkbox, document.createTextNode("Exclude next run")); line.append(info, excludeLabel);
      if (row.audioUrl) { const player = document.createElement("audio"); player.controls = true; player.preload = "none"; player.src = row.audioUrl; line.append(player); }
      recordingsList.append(line);
    }
    card.append(recordingsList); root.append(card);
  }
}

async function analyzeReferences() {
  if (busy) return;
  const files = [...$("reference-files").files];
  if (!files.length) { setStatus("main-message", "Choose at least one audio file.", true); return; }
  setBusy(true); references = [];
  try {
    const model = await getModel();
    for (const file of files) {
      try {
        const wave = await decodeAudio(file), vad = detectSpeech(wave);
        const vector = await embedAudio(wave, vad.active, model);
        const matches = segments.filter(s => s.eligible && s.vector)
          .map(segment => ({ segment, score: cosine(vector, segment.vector) }))
          .sort((a, b) => b.score - a.score);
        references.push({ id: crypto.randomUUID(), name: file.name, speechSeconds: vad.seconds, matches, suggestedSpeakerId: matches[0]?.segment.speakerId || "", speakerId: "" });
      } catch (error) { references.push({ id: crypto.randomUUID(), name: file.name, error: error.message || String(error) }); }
    }
    renderReferences();
    setStatus("main-message", `Analyzed ${references.length} reference file(s). Reference audio remains in browser memory.`);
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
    const badge = document.createElement("span"); badge.className = `badge ${reference.error ? "warn" : "good"}`;
    badge.textContent = reference.error || `${seconds(reference.speechSeconds)} estimated speech`;
    header.append(title, badge); card.append(header);
    if (!reference.error) {
      const label = document.createElement("label"); label.textContent = "Assign reference to speaker ID";
      const select = speakerSelect(reference.speakerId || reference.suggestedSpeakerId);
      select.addEventListener("change", () => {
        if (select.value === "__new__") reference.speakerId = createSpeakerId();
        else reference.speakerId = select.value;
        saveState(); renderReferences();
      });
      label.append(select); card.append(label);
      const best = reference.matches?.[0], note = document.createElement("div"); note.className = "result-meta";
      note.textContent = best ? `Suggested closest session: ${profileName(best.segment.userId)} · ${dateTime(best.segment.start)} · similarity ${best.score.toFixed(3)}. Review before assigning.` : "No eligible analyzed speaker sessions available.";
      card.append(note);
      const details = document.createElement("details"), summary = document.createElement("summary"); summary.textContent = "Closest session matches"; details.append(summary);
      const list = document.createElement("div"); list.className = "result-meta";
      (reference.matches || []).slice(0, 10).forEach(match => { const line = document.createElement("div"); line.textContent = `${profileName(match.segment.userId)} · ${dateTime(match.segment.start)} · ${match.segment.speakerId || "unassigned"} · ${match.score.toFixed(3)}`; list.append(line); });
      details.append(list); card.append(details);
    }
    root.append(card);
  }
}
function exportData() {
  const data = {
    format: "learngerman-speaker-review-v6", exportedAt: new Date().toISOString(),
    excluded: [...excluded], overrides, stableSpeakerIds, speakerNames,
    segments: segments.map(segment => ({
      id: segment.id, userId: segment.userId, start: segment.start, end: segment.end,
      recordingIds: segment.rows.map(row => row.key), speechSeconds: segment.speechSeconds,
      eligible: segment.eligible, speakerId: segment.speakerId, autoSpeakerId: segment.autoSpeakerId
    }))
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a"); link.href = url; link.download = "speaker-review-export.json"; link.click();
  URL.revokeObjectURL(url);
}
async function importData(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!String(data.format || "").startsWith("learngerman-speaker-review-v")) throw new Error("Unsupported review-data file.");
    excluded = new Set(data.excluded || []); overrides = data.overrides || {};
    stableSpeakerIds = data.stableSpeakerIds || data.autoSpeakerBySegment || {};
    speakerNames = data.speakerNames || [];
    saveState(); setStatus("main-message", "Review labels imported. Run full analysis to apply them."); renderSegments();
  } catch (error) { setStatus("main-message", error.message || String(error), true); }
}

$("login-form").addEventListener("submit", async event => {
  event.preventDefault(); setStatus("login-message", "Signing in…");
  try { await signIn($("access-code").value); setStatus("login-message", ""); }
  catch (error) { console.error(error); setStatus("login-message", error.message || "Sign-in failed.", true); }
});
$("logout-button").addEventListener("click", async () => { await supabaseClient.auth.signOut(); location.reload(); });
$("audio-only-button").addEventListener("click", () => processSessions({ speakerAnalysis: false }));
$("analyze-button").addEventListener("click", () => processSessions({ speakerAnalysis: true }));
$("reanalyze-button").addEventListener("click", () => processSessions({ speakerAnalysis: true }));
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
  catch (error) { console.error(error); await supabaseClient.auth.signOut(); setStatus("login-message", error.message || "Admin access unavailable.", true); }
}
restoreSession();
