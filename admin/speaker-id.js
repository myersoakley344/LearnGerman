"use strict";

const SUPABASE_URL = "https://coaiznrxtpdqatvfbsyi.supabase.co";
const SUPABASE_KEY = "sb_publishable_D0adyb95if5W2IH5WA9JOQ_ENePqpoh";
const RECORDING_BUCKET = "learn-recordings";
const GAP_MS = 5 * 60 * 1000;
const SAMPLE_RATE = 16000;
const MODEL_WINDOW_SAMPLES = 24000; // This model export requires exactly 1.5 s.
const MIN_CHUNK_SPEECH_SECONDS = 0.25;
const STORAGE_PREFIX = "learngerman_speaker_review_v3";
const MODEL_URL_DEFAULT = "https://huggingface.co/kenrunio/transcriber-speaker-onnx/resolve/main/ecapa.onnx";
const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = id => document.getElementById(id);

let currentUser = null;
let profiles = [];
let recordings = [];
let segments = [];
let references = [];
let excluded = new Set();
let overrides = {};
let autoSpeakerBySegment = {};
let speakerNames = [];
let modelSession = null;
let modelSessionUrl = "";
let busy = false;

function setStatus(id, text, error = false) {
  const node = $(id);
  node.textContent = text;
  node.style.color = error ? "#a12626" : "#236b37";
}
function storageKey() { return `${STORAGE_PREFIX}:${currentUser?.id || "anonymous"}`; }
function saveReviewState() {
  if (!currentUser) return;
  try {
    localStorage.setItem(storageKey(), JSON.stringify({ excluded: [...excluded], overrides, autoSpeakerBySegment, speakerNames, savedAt: new Date().toISOString() }));
  } catch (error) { console.warn("Could not save local review state", error); }
}
function loadReviewState() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey()) || "{}");
    excluded = new Set(saved.excluded || []);
    overrides = saved.overrides || {};
    autoSpeakerBySegment = saved.autoSpeakerBySegment || {};
    speakerNames = Array.isArray(saved.speakerNames) ? saved.speakerNames : [];
  } catch { excluded = new Set(); overrides = {}; autoSpeakerBySegment = {}; speakerNames = []; }
}
function dateTime(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "Unknown time" : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(d);
}
function seconds(value) { return `${Number(value || 0).toFixed(1)} s`; }
function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] ** 2; bb += b[i] ** 2; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : -1;
}
function normalized(vector) {
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return norm ? Float32Array.from(vector, value => value / norm) : vector;
}
function averageVectors(vectors, weights = []) {
  if (!vectors.length) return null;
  const size = vectors[0].length, out = new Float32Array(size);
  let total = 0;
  vectors.forEach((vector, index) => {
    if (vector.length !== size) return;
    const weight = Math.max(0.1, Number(weights[index]) || 1);
    total += weight;
    for (let i = 0; i < size; i++) out[i] += vector[i] * weight;
  });
  if (!total) return null;
  for (let i = 0; i < size; i++) out[i] /= total;
  return normalized(out);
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
  currentUser = user; loadReviewState();
  $("login-screen").classList.add("hidden"); $("admin-screen").classList.remove("hidden");
  $("admin-name").textContent = profile.display_name || user.email || "";
  await loadRecordings();
}
async function signIn(code) {
  const key = code.trim().toLowerCase();
  if (!key) throw new Error("Enter an access code.");
  const { data, error } = await supabaseClient.auth.signInWithPassword({ email: `${key}@malagasy.local`, password: key });
  if (error) throw error;
  try { await enterAdmin(data.user); } catch (e) { await supabaseClient.auth.signOut(); throw e; }
}
async function fetchAll(buildQuery) {
  const pageSize = 1000, rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await buildQuery().range(offset, offset + pageSize - 1);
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
      fetchAll(() => supabaseClient.from("learn_profiles").select("id, display_name, role").eq("role", "learner").order("display_name")),
      fetchAll(() => supabaseClient.from("learn_attempts").select("id, user_id, item_id, mode, audio_path, created_at, recording_finished_at, evaluation_status, response_duration_ms").not("audio_path", "is", null).order("created_at", { ascending: true }))
    ]);
    profiles = profileRows;
    const ids = new Set(profiles.map(profile => profile.id));
    recordings = attemptRows.filter(row => ids.has(row.user_id) && row.audio_path && row.created_at)
      .map(row => ({ ...row, key: String(row.id), time: row.recording_finished_at || row.created_at }))
      .sort((a, b) => new Date(a.time) - new Date(b.time));
    segments = [];
    $("export-button").disabled = recordings.length === 0;
    renderSegments();
    setStatus("main-message", `${profiles.length} learner profiles and ${recordings.length} audio recordings found. Select types and analyze.`);
  } catch (error) { console.error(error); setStatus("main-message", error.message || String(error), true); }
}
function selectedModes() { return new Set([...document.querySelectorAll('input[name="mode"]:checked')].map(el => el.value)); }
function buildSegments() {
  const modes = selectedModes(), grouped = new Map();
  for (const row of recordings) {
    if (!modes.has(row.mode) || excluded.has(row.key)) continue;
    const list = grouped.get(row.user_id) || []; list.push(row); grouped.set(row.user_id, list);
  }
  const out = [];
  for (const [userId, list] of grouped) {
    list.sort((a, b) => new Date(a.time) - new Date(b.time));
    let group = [];
    for (const row of list) {
      if (group.length && new Date(row.time) - new Date(group[group.length - 1].time) > GAP_MS) { out.push(makeSegment(userId, group)); group = []; }
      group.push(row);
    }
    if (group.length) out.push(makeSegment(userId, group));
  }
  return out.sort((a, b) => new Date(a.start) - new Date(b.start));
}
function makeSegment(userId, rows) {
  return { id: `seg:${userId}:${rows[0].key}:${rows[rows.length - 1].key}`, userId, rows, start: rows[0].time, end: rows[rows.length - 1].time, speechSeconds: 0, vector: null, speakerId: null, eligible: false };
}
function profileName(id) { return profiles.find(p => p.id === id)?.display_name || id; }
function getThreshold() { const n = Number($("cluster-threshold").value); return Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0.5; }
function getSpeechMinimum() { const n = Number($("speech-threshold").value); return Number.isFinite(n) ? Math.max(1, Math.min(600, n)) : 30; }
function createSpeakerId(used = new Set()) {
  let n = 1, id;
  do { id = `Speaker ${n++}`; } while (speakerNames.includes(id) || used.has(id));
  speakerNames.push(id); return id;
}
function currentSpeakerIds() {
  const ids = new Set(speakerNames);
  segments.forEach(s => { if (s.speakerId) ids.add(s.speakerId); });
  Object.values(overrides).forEach(id => { if (id) ids.add(id); });
  references.forEach(r => { if (r.speakerId) ids.add(r.speakerId); });
  return [...ids].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}
async function getModel() {
  const url = $("model-url").value.trim();
  if (!url) throw new Error("Set an ONNX model URL first.");
  if (modelSession && modelSessionUrl === url) return modelSession;
  setStatus("main-message", "Loading ONNX Runtime model… First download is about 84 MB.");
  if (!window.ort) throw new Error("ONNX Runtime did not load. Check network access.");
  window.ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
  modelSession = await window.ort.InferenceSession.create(url, { executionProviders: ["webgpu", "wasm"] });
  modelSessionUrl = url;
  return modelSession;
}
async function decodeFile(blob) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) throw new Error("Web Audio API is unavailable.");
  const ctx = new AudioContextClass();
  try {
    const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
    const mono = new Float32Array(audio.length);
    for (let ch = 0; ch < audio.numberOfChannels; ch++) {
      const data = audio.getChannelData(ch);
      for (let i = 0; i < audio.length; i++) mono[i] += data[i] / audio.numberOfChannels;
    }
    if (audio.sampleRate === SAMPLE_RATE) return mono;
    const outLength = Math.max(1, Math.round(mono.length * SAMPLE_RATE / audio.sampleRate));
    const out = new Float32Array(outLength), ratio = audio.sampleRate / SAMPLE_RATE;
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio, left = Math.floor(pos), right = Math.min(left + 1, mono.length - 1);
      out[i] = mono[left] * (1 - (pos - left)) + mono[right] * (pos - left);
    }
    return out;
  } finally { await ctx.close(); }
}
function speechMask(wave) {
  // Simple energy gate; this estimates speech and can count noise or miss quiet speech.
  const frame = Math.round(SAMPLE_RATE * 0.03), rms = [];
  for (let start = 0; start < wave.length; start += frame) {
    const end = Math.min(start + frame, wave.length); let sum = 0;
    for (let i = start; i < end; i++) sum += wave[i] * wave[i];
    rms.push(Math.sqrt(sum / Math.max(1, end - start)));
  }
  const sorted = [...rms].sort((a, b) => a - b), noise = sorted[Math.floor(sorted.length * 0.2)] || 0;
  const threshold = Math.max(0.008, noise * 2.8), active = new Uint8Array(rms.length);
  for (let i = 0; i < rms.length; i++) active[i] = rms[i] >= threshold ? 1 : 0;
  return { seconds: active.reduce((sum, value) => sum + value, 0) * frame / SAMPLE_RATE, frameSeconds: frame / SAMPLE_RATE, active };
}
function speechSecondsInRange(vad, startSample, endSample) {
  const startFrame = Math.max(0, Math.floor(startSample / (SAMPLE_RATE * vad.frameSeconds)));
  const endFrame = Math.min(vad.active.length, Math.ceil(endSample / (SAMPLE_RATE * vad.frameSeconds)));
  let count = 0;
  for (let i = startFrame; i < endFrame; i++) count += vad.active[i];
  return count * vad.frameSeconds;
}
async function inferWindow(windowSamples, session) {
  const feeds = { [session.inputNames[0]]: new window.ort.Tensor("float32", windowSamples, [1, MODEL_WINDOW_SAMPLES]) };
  for (const name of session.inputNames.slice(1)) {
    if (/len/i.test(name)) feeds[name] = new window.ort.Tensor("float32", Float32Array.of(1), [1]);
  }
  const outputs = await session.run(feeds), output = outputs[session.outputNames[0]];
  if (!output?.data?.length) throw new Error("Model returned an empty embedding.");
  return normalized(Float32Array.from(output.data));
}
async function extractEmbedding(wave, session, vad = speechMask(wave)) {
  if (wave.length < SAMPLE_RATE * 0.5) throw new Error("Recording is shorter than 0.5 seconds.");
  const vectors = [], weights = [];
  for (let start = 0; start < wave.length; start += MODEL_WINDOW_SAMPLES) {
    const end = Math.min(start + MODEL_WINDOW_SAMPLES, wave.length);
    const speechSeconds = speechSecondsInRange(vad, start, end);
    // Ignore a very short/no-speech tail rather than manufacture an embedding from padding.
    if (end - start < SAMPLE_RATE * 0.5 || speechSeconds < MIN_CHUNK_SPEECH_SECONDS) continue;
    const windowSamples = new Float32Array(MODEL_WINDOW_SAMPLES);
    windowSamples.set(wave.subarray(start, end));
    vectors.push(await inferWindow(windowSamples, session));
    weights.push(speechSeconds);
  }
  if (!vectors.length) throw new Error("No 1.5-second model window contained enough detected speech.");
  return averageVectors(vectors, weights);
}
async function signedUrl(path) {
  const { data, error } = await supabaseClient.storage.from(RECORDING_BUCKET).createSignedUrl(path, 3600);
  if (error) throw error;
  return data.signedUrl;
}
async function fetchRecordingBlob(recording) {
  const url = await signedUrl(recording.audio_path), response = await fetch(url);
  if (!response.ok) throw new Error(`Audio download failed (HTTP ${response.status}).`);
  return { blob: await response.blob(), url };
}
async function analyzeWebsiteRecordings() {
  if (busy) return;
  if (!recordings.length) { setStatus("main-message", "No recordings loaded.", true); return; }
  setBusy(true); $("model-progress").classList.remove("hidden");
  const bar = $("progress-bar");
  try {
    const session = await getModel();
    segments = buildSegments();
    let total = 0; segments.forEach(segment => total += segment.rows.length);
    let done = 0; const failed = [];
    for (const segment of segments) {
      const vectors = [], weights = []; segment.speechSeconds = 0;
      for (const row of segment.rows) {
        row.audioUrl = null; row.speechSeconds = 0;
        try {
          const { blob, url } = await fetchRecordingBlob(row); row.audioUrl = url;
          const wave = await decodeFile(blob), vad = speechMask(wave);
          row.speechSeconds = vad.seconds; segment.speechSeconds += vad.seconds;
          const vector = await extractEmbedding(wave, session, vad);
          vectors.push(vector); weights.push(Math.max(0.1, vad.seconds));
        } catch (error) {
          failed.push(`${profileName(segment.userId)} ${dateTime(row.time)}: ${error.message || error}`);
        }
        done++; bar.style.width = `${Math.round(done / Math.max(1, total) * 100)}%`;
        setStatus("main-message", `Analyzing recording ${done} of ${total}… (1.5-second windows)`);
      }
      segment.vector = averageVectors(vectors, weights);
      segment.eligible = Boolean(segment.vector && segment.speechSeconds >= getSpeechMinimum());
    }
    clusterSegments(); renderSegments(); $("export-button").disabled = false; $("reanalyze-button").disabled = false;
    const note = failed.length ? ` ${failed.length} recording(s) could not be embedded; first errors: ${failed.slice(0, 4).join(" | ")}${failed.length > 4 ? " | …" : ""}` : "";
    setStatus("main-message", `Analysis finished: ${segments.length} usage segments; ${segments.filter(s => s.eligible).length} eligible (minimum ${getSpeechMinimum()} estimated speech seconds).${note}`, failed.length > 0);
  } catch (error) { console.error(error); setStatus("main-message", error.message || String(error), true); }
  finally { setBusy(false); window.setTimeout(() => $("model-progress").classList.add("hidden"), 700); }
}
function clusterSegments() {
  const eligible = segments.filter(s => s.eligible && s.vector), clusters = [], usedIds = new Set(), threshold = getThreshold();
  for (const segment of eligible) {
    let best = null, bestScore = -2;
    for (const cluster of clusters) { const score = cosine(segment.vector, cluster.vector); if (score > bestScore) { bestScore = score; best = cluster; } }
    if (best && bestScore >= threshold) {
      best.members.push(segment);
      if (!best.id) { const previous = autoSpeakerBySegment[segment.id]; best.id = previous && !usedIds.has(previous) ? previous : createSpeakerId(usedIds); usedIds.add(best.id); }
      best.vector = averageVectors(best.members.map(m => m.vector), best.members.map(m => m.speechSeconds));
      segment.autoSpeakerId = best.id;
    } else {
      const previous = autoSpeakerBySegment[segment.id], id = previous && !usedIds.has(previous) ? previous : createSpeakerId(usedIds);
      usedIds.add(id); clusters.push({ id, vector: segment.vector, members: [segment] }); segment.autoSpeakerId = id;
    }
    autoSpeakerBySegment[segment.id] = segment.autoSpeakerId;
  }
  for (const segment of segments) segment.speakerId = segment.eligible ? (overrides[segment.id] || segment.autoSpeakerId || null) : null;
  saveReviewState();
}
function speakerOptions(selected) {
  const select = document.createElement("select"); select.setAttribute("aria-label", "Assign speaker ID");
  const none = document.createElement("option"); none.value = ""; none.textContent = "Unassigned"; select.append(none);
  currentSpeakerIds().forEach(id => { const option = document.createElement("option"); option.value = id; option.textContent = id; select.append(option); });
  const create = document.createElement("option"); create.value = "__new__"; create.textContent = "+ Create new speaker ID"; select.append(create);
  select.value = selected || ""; return select;
}
function renderSegments() {
  const root = $("segments-list"); root.replaceChildren();
  if (!segments.length) { root.className = "results empty-state"; root.textContent = recordings.length ? "Run analysis to build usage segments." : "No recordings loaded."; return; }
  root.className = "results";
  for (const segment of segments) {
    const card = document.createElement("article"); card.className = "result-card";
    const head = document.createElement("div"); head.className = "result-head";
    const title = document.createElement("div"); title.className = "result-title"; title.textContent = `${profileName(segment.userId)} · ${dateTime(segment.start)} – ${dateTime(segment.end)}`;
    const badge = document.createElement("span"); badge.className = `badge ${segment.eligible ? "good" : "warn"}`;
    badge.textContent = segment.eligible ? (segment.speakerId || "Eligible · unassigned") : `Insufficient speech (${seconds(segment.speechSeconds)} / ${getSpeechMinimum()} s)`;
    head.append(title, badge); card.append(head);
    const meta = document.createElement("div"); meta.className = "result-meta"; meta.textContent = `${segment.rows.length} recording(s) · ${seconds(segment.speechSeconds)} estimated speech · ${segment.eligible ? `speaker suggestion: ${segment.autoSpeakerId || "—"}` : "not automatically clustered"}`; card.append(meta);
    if (segment.eligible) {
      const select = speakerOptions(segment.speakerId);
      select.addEventListener("change", () => {
        if (select.value === "__new__") overrides[segment.id] = createSpeakerId(); else if (select.value) overrides[segment.id] = select.value; else delete overrides[segment.id];
        segment.speakerId = overrides[segment.id] || segment.autoSpeakerId; saveReviewState(); renderSegments(); renderReferences();
      });
      card.append(select);
    }
    const rows = document.createElement("div"); rows.className = "recordings";
    for (const row of segment.rows) {
      const line = document.createElement("div"); line.className = "recording-row";
      const info = document.createElement("span"); info.textContent = `${dateTime(row.time)} · ${row.mode || "unknown"} · ${seconds(row.speechSeconds)}`;
      const label = document.createElement("label"), check = document.createElement("input"); check.type = "checkbox"; check.checked = excluded.has(row.key);
      check.addEventListener("change", () => { if (check.checked) excluded.add(row.key); else excluded.delete(row.key); saveReviewState(); });
      label.append(check, document.createTextNode("Exclude on next analysis")); line.append(info, label);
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
  setBusy(true); references = []; $("reference-list").className = "results";
  try {
    const session = await getModel();
    for (const file of files) {
      try {
        const wave = await decodeFile(file), vad = speechMask(wave), vector = await extractEmbedding(wave, session, vad);
        const scores = segments.filter(s => s.eligible && s.vector).map(s => ({ segment: s, score: cosine(vector, s.vector) })).sort((a, b) => b.score - a.score);
        const closest = scores[0];
        references.push({ id: `ref:${crypto.randomUUID()}`, name: file.name, speechSeconds: vad.seconds, vector, scores, suggestedSpeakerId: closest?.segment.speakerId || "", speakerId: "" });
      } catch (error) { references.push({ id: `ref:${crypto.randomUUID()}`, name: file.name, error: error.message || String(error), speakerId: "" }); }
    }
    renderReferences(); setStatus("main-message", `Analyzed ${references.length} reference file(s). Reference audio remains in browser memory only.`);
  } catch (error) { console.error(error); setStatus("main-message", error.message || String(error), true); }
  finally { setBusy(false); }
}
function renderReferences() {
  const root = $("reference-list"); root.replaceChildren();
  if (!references.length) { root.className = "results empty-state"; root.textContent = "No reference audio analyzed."; return; }
  root.className = "results";
  for (const ref of references) {
    const card = document.createElement("article"); card.className = "result-card";
    const head = document.createElement("div"); head.className = "result-head";
    const title = document.createElement("div"); title.className = "result-title"; title.textContent = ref.name;
    const badge = document.createElement("span"); badge.className = `badge ${ref.error ? "warn" : "good"}`; badge.textContent = ref.error ? "Could not analyze" : `${seconds(ref.speechSeconds)} detected speech`;
    head.append(title, badge); card.append(head);
    if (ref.error) { const p = document.createElement("p"); p.className = "muted"; p.textContent = ref.error; card.append(p); root.append(card); continue; }
    const label = document.createElement("label"); label.textContent = "Assign this reference to a speaker ID";
    const select = speakerOptions(ref.speakerId || ref.suggestedSpeakerId);
    select.addEventListener("change", () => { if (select.value === "__new__") ref.speakerId = createSpeakerId(); else ref.speakerId = select.value; saveReviewState(); renderReferences(); });
    label.append(select); card.append(label);
    const top = ref.scores?.[0], best = document.createElement("div"); best.className = "result-meta";
    best.textContent = top ? `Suggested only: closest segment is ${profileName(top.segment.userId)} · ${dateTime(top.segment.start)} · similarity ${top.score.toFixed(3)} · current assignment ${top.segment.speakerId || "unassigned"}. Confirm or change the reference assignment.` : "No eligible website segments available for comparison."; card.append(best);
    const details = document.createElement("details"), summary = document.createElement("summary"); summary.textContent = "Show closest segment matches"; details.append(summary);
    const list = document.createElement("div"); list.className = "result-meta";
    (ref.scores || []).slice(0, 10).forEach(entry => { const line = document.createElement("div"); line.textContent = `${profileName(entry.segment.userId)} · ${dateTime(entry.segment.start)} · ${entry.segment.speakerId || "unassigned"} · similarity ${entry.score.toFixed(3)}`; list.append(line); });
    details.append(list); card.append(details); root.append(card);
  }
}
function exportData() {
  const payload = { format: "learngerman-speaker-review-v3", exportedAt: new Date().toISOString(), adminUserId: currentUser?.id, excluded: [...excluded], overrides, autoSpeakerBySegment, speakerNames,
    segments: segments.map(s => ({ id: s.id, userId: s.userId, start: s.start, end: s.end, recordingIds: s.rows.map(r => r.key), speechSeconds: s.speechSeconds, eligible: s.eligible, speakerId: s.speakerId, autoSpeakerId: s.autoSpeakerId })), note: "Audio and embeddings are not included." };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }), url = URL.createObjectURL(blob), a = document.createElement("a");
  a.href = url; a.download = "speaker-review-export.json"; a.click(); URL.revokeObjectURL(url);
}
async function importData(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!["learngerman-speaker-review-v1", "learngerman-speaker-review-v2", "learngerman-speaker-review-v3"].includes(data.format)) throw new Error("Unsupported review-data file.");
    excluded = new Set(data.excluded || []); overrides = data.overrides || {}; autoSpeakerBySegment = data.autoSpeakerBySegment || {}; speakerNames = data.speakerNames || [];
    saveReviewState(); setStatus("main-message", "Review labels imported. Run analysis again to apply them to current recordings."); renderSegments();
  } catch (error) { setStatus("main-message", error.message || String(error), true); }
}
$("login-form").addEventListener("submit", async event => { event.preventDefault(); setStatus("login-message", "Signing in…"); try { await signIn($("access-code").value); setStatus("login-message", ""); } catch (error) { console.error(error); setStatus("login-message", error.message || "Sign-in failed.", true); } });
$("logout-button").addEventListener("click", async () => { await supabaseClient.auth.signOut(); location.reload(); });
$("analyze-button").addEventListener("click", analyzeWebsiteRecordings);
$("refresh-button").addEventListener("click", loadRecordings);
$("reanalyze-button").addEventListener("click", analyzeWebsiteRecordings);
$("compare-reference-button").addEventListener("click", analyzeReferences);
$("clear-references-button").addEventListener("click", () => { references = []; $("reference-files").value = ""; renderReferences(); setBusy(false); });
$("reference-files").addEventListener("change", () => { $("compare-reference-button").disabled = busy || !$("reference-files").files.length; });
$("export-button").addEventListener("click", exportData);
$("import-file").addEventListener("change", event => { const file = event.target.files?.[0]; if (file) void importData(file); event.target.value = ""; });
async function restoreSession() { const { data, error } = await supabaseClient.auth.getSession(); if (error || !data.session?.user) return; try { await enterAdmin(data.session.user); } catch (adminError) { console.error(adminError); await supabaseClient.auth.signOut(); setStatus("login-message", adminError.message || "Admin access unavailable.", true); } }
restoreSession();
