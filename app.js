"use strict";

const SUPABASE_URL = "https://coaiznrxtpdqatvfbsyi.supabase.co";
const SUPABASE_KEY = "sb_publishable_D0adyb95if5W2IH5WA9JOQ_ENePqpoh";

const NANO_API_BASE = "https://api.nano-gpt.com/api/v1";
const PRONUNCIATION_ENDPOINT = `${NANO_API_BASE}/chat/completions`;
const PRONUNCIATION_MODEL = "google/gemini-4-hydrogen";
const PRONUNCIATION_FALLBACK_MODEL = "qwen/qwen3.5-omni-plus";
const FEEDBACK_MODEL = "openai/gpt-6-luna";

const RECORDING_BUCKET = "learn-recordings";
const TTS_BUCKET = "learn-tts";
const API_KEY_STORAGE_KEY = "learngerman_nanogpt_api_key";

const PRACTICE_RECORDING_LIMIT_MS = 20_000;
const WORD_CHECK_FALLBACK_LIMIT_MS = 2_000;
const TEST_FALLBACK_LIMIT_MS = 4_000;
const TTS_DURATION_FACTOR = 1.2;
const WORD_CHECK_BUFFER_MS = 1_000;
const TEST_BUFFER_MS = 2_500;
const WORD_CHECK_MIN_LIMIT_MS = 2_000;
const TEST_MIN_LIMIT_MS = 3_500;
const TTS_METADATA_WAIT_MS = 600;

const RECORDING_CHUNK_MS = 100;
const RECORDING_CHUNK_GRACE_MS = 250;
const MAX_TEST_STARTS = 5;
const DEFAULT_LESSON_BONUS_ARIARY = 2500;
const SLOW_AUDIO_CHECK_CONCURRENCY = 6;

const AUDIO_SAMPLE_RATE = 16000;

const supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

let currentUser = null;
let currentApiKey = null;
let lessons = [];
let items = [];
let currentIndex = 0;

let promptShownAt = null;
let usedTranslationForCurrentItem = false;
let usedAudioForCurrentItem = false;
let wordCheckArmed = false;

let mediaRecorder = null;
let recordingStream = null;
let recordingChunks = [];
let recordingStartedAt = null;
let recordingStartedMonotonic = null;
let recordingMode = null;
let recordingItem = null;
let recordingTimeLimitMs = null;
let recordingDeadlineTimer = null;
let countdownTimer = null;
let wordCheckStartedAt = null;
let wordCheckDeadline = null;
let manualStop = false;
let isBusy = false;

let passedWordChecks = new Set();
let paidLessonIds = new Set();
let lastRecordingUrl = null;
let completedAriaryByLesson = new Map();
let totalCompletedAriary = 0;

const ttsDurationCache = new Map();
const ttsDurationPromises = new Map();

let testRunState = null;
let testEligibility = {
  starts: 0,
  completed: false,
  isPaid: false,
  maxScoreReached: false,
  latestCompletedScore: null,
  latestCompletedAriary: 0,
  loadFailed: false
};

const $ = id => document.getElementById(id);

function saveStoredApiKey(userId, apiKey) {
  if (!userId || !apiKey) return;
  try {
    window.localStorage.setItem(
      API_KEY_STORAGE_KEY,
      JSON.stringify({ userId, apiKey })
    );
  } catch (error) {
    console.warn("Could not persist API key:", error);
  }
}

function loadStoredApiKey(userId) {
  if (!userId) return null;
  try {
    const raw = window.localStorage.getItem(API_KEY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      parsed.userId === userId &&
      typeof parsed.apiKey === "string" &&
      parsed.apiKey.trim()
    ) {
      return parsed.apiKey.trim();
    }
    return null;
  } catch (error) {
    console.warn("Could not read persisted API key:", error);
    return null;
  }
}

function clearStoredApiKey() {
  try {
    window.localStorage.removeItem(API_KEY_STORAGE_KEY);
  } catch (error) {
    console.warn("Could not clear persisted API key:", error);
  }
}

function showMessage(text, isError = false) {
  const el = $("app-message");
  el.textContent = text;
  el.style.color = isError ? "#a12626" : "#236b37";
}

function showAnalysisLoading(statusText) {
  $("analysis-modal").classList.remove("hidden");
  $("analysis-spinner").classList.remove("hidden");
  $("analysis-modal-title").textContent = "Mandeha ny fanombanana …";
  $("analysis-modal-status").textContent = statusText;
  $("analysis-modal-status").style.color = "#53616f";
  $("analysis-modal-result").replaceChildren();
  $("analysis-modal-close").classList.add("hidden");
}

function showAnalysisNotice(title, statusText, isError = false) {
  $("analysis-modal").classList.remove("hidden");
  $("analysis-spinner").classList.add("hidden");
  $("analysis-modal-title").textContent = title;
  $("analysis-modal-status").textContent = statusText;
  $("analysis-modal-status").style.color = isError ? "#a12626" : "#236b37";
  $("analysis-modal-result").replaceChildren();
  $("analysis-modal-close").classList.remove("hidden");
}

function hideAnalysisModal() {
  $("analysis-modal").classList.add("hidden");
}

function currentItem() {
  if (testRunState?.active) {
    return testRunState.queue[testRunState.index] || null;
  }
  return items[currentIndex] || null;
}

function resolveLessonBonus(value) {
  if (value === null || value === undefined || value === "") {
    return DEFAULT_LESSON_BONUS_ARIARY;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_LESSON_BONUS_ARIARY;
  return Math.max(0, Math.round(numeric));
}

function getWordMaxAriary(bonusAriary, wordCount, wordIndex) {
  const bonus = resolveLessonBonus(bonusAriary);
  if (!wordCount || wordCount <= 0) return 0;

  const base = Math.floor(bonus / wordCount);
  const remainder = bonus % wordCount;
  const index = Number(wordIndex);

  return base + (index >= 0 && index < remainder ? 1 : 0);
}

function getWordEarnedAriary(bonusAriary, wordCount, wordIndex, score) {
  const numericScore = Number(score);
  if (!Number.isFinite(numericScore) || numericScore <= 0) return 0;

  const wordMaximum = getWordMaxAriary(bonusAriary, wordCount, wordIndex);
  return Math.round(wordMaximum * numericScore);
}

function getLessonItemIndex(itemId, itemList = items) {
  return itemList.findIndex(item => item.id === itemId);
}

function formatAriary(amount) {
  const rounded = Math.round(Number(amount) || 0);
  return `${new Intl.NumberFormat("de-DE").format(rounded)} Ariary`;
}

function recalculateTotalUnpaidAriary() {
  let total = 0;
  for (const [lessonId, amount] of completedAriaryByLesson) {
    if (!paidLessonIds.has(lessonId)) {
      total += amount;
    }
  }
  totalCompletedAriary = total;
  renderEarnedAriary();
}

function getDisplayedAriary() {
  if (testRunState?.active) {
    if (paidLessonIds.has(testRunState.lessonId)) {
      return totalCompletedAriary;
    }
    const previous = completedAriaryByLesson.get(testRunState.lessonId) || 0;
    return totalCompletedAriary - previous + testRunState.ariary;
  }
  return totalCompletedAriary;
}

function renderEarnedAriary() {
  const badge = $("earned-ariary");
  if (badge) {
    badge.textContent =
      `Vola mbola tsy voaloa: ${formatAriary(getDisplayedAriary())}`;
  }
}

function setBusy(value) {
  isBusy = value;
  $("lesson-select").disabled =
    value || Boolean(testRunState?.active) || wordCheckArmed;
  $("reveal-button").disabled = value;
  $("play-audio-button").disabled = value;
  const slowAudioButton = $("play-slow-audio-button");
  if (slowAudioButton) slowAudioButton.disabled = value;
  $("record-button").disabled = value;
  $("word-check-cancel-button").disabled = value;
  $("repeat-button").disabled = value;
  $("skip-button").disabled = value;

  const adminInput = $("admin-code-input");
  const adminSubmit = $("admin-code-submit");
  if (adminInput) adminInput.disabled = value;
  if (adminSubmit) adminSubmit.disabled = value;

  updateWordCheckButton();
  renderTestControls();
}

function normalizeWord(text) {
  return String(text || "")
    .toLocaleLowerCase("de-DE")
    .normalize("NFC")
    .replace(/[.,!?;:"“”„()[\]{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function getNanoGPTConfig() {
  const config = window.LEARNGERMAN_CONFIG;
  if (
    !config ||
    typeof config.apiKeyPrefix !== "string" ||
    typeof config.apiKeySuffix !== "string" ||
    !config.profileCodes ||
    typeof config.profileCodes !== "object"
  ) {
    throw new Error("Tsy ampy ny fikirakirana (config.js).");
  }
  return config;
}

function parseLoginString(value) {
  const match = String(value || "")
    .trim()
    .match(/^(\d{2})_([A-Za-z0-9]{4})_([A-Za-z0-9]{4})$/);

  if (!match) {
    throw new Error("Ampidiro amin'ny endrika 01_7351_abcd ny kaody.");
  }

  const [, participantNumber, profileCode, keyFragment] = match;
  const config = getNanoGPTConfig();

  if (!config.profileCodes[participantNumber]) {
    throw new Error("Tsy fantatra ny kaonty.");
  }
  if (config.profileCodes[participantNumber] !== profileCode) {
    throw new Error("Diso ny kaody fidirana.");
  }

  return {
    accessCode: `profil_${participantNumber}`,
    apiKey: config.apiKeyPrefix + keyFragment + config.apiKeySuffix
  };
}

function costFromObject(data) {
  if (!data || typeof data !== "object") return null;
  const pricing = data.x_nanogpt_pricing;
  if (pricing && typeof pricing === "object") {
    const amount = Number(pricing.amount ?? pricing.cost);
    if (Number.isFinite(amount)) return amount;
  }
  const usageCost = Number(data.usage?.cost);
  if (Number.isFinite(usageCost)) return usageCost;
  const directCost = Number(data.cost);
  return Number.isFinite(directCost) ? directCost : null;
}

function costFromHeaders(headers) {
  for (const name of ["x-nanogpt-pricing", "x-nanogpt-cost", "x-pricing"]) {
    const raw = headers.get(name);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const amount = Number(parsed.amount ?? parsed.cost);
      if (Number.isFinite(amount)) return amount;
    } catch {
      const match = raw.match(/-?\d+(?:\.\d+)?/);
      if (match) {
        const amount = Number(match[0]);
        if (Number.isFinite(amount)) return amount;
      }
    }
  }
  return null;
}

async function lookupNanoCost(apiKey, requestId) {
  if (!requestId) return null;
  const url =
    "https://api.nano-gpt.com/api/v1/usage/requests/" +
    encodeURIComponent(requestId);
  try {
    const response = await fetch(url, {
      headers: { "x-api-key": apiKey, "Accept": "application/json" }
    });
    if (!response.ok) return null;
    return costFromObject(await response.json());
  } catch {
    return null;
  }
}

function readTokenCount(usage, fields) {
  if (!usage) return null;
  for (const field of fields) {
    const value = Number(usage[field]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

async function logEvent(eventType, item = null, payload = {}) {
  if (!currentUser) return;
  const { error } = await supabaseClient.from("learn_events").insert({
    client_event_id: crypto.randomUUID(),
    user_id: currentUser.id,
    lesson_id: item?.lesson_id || payload.lessonId || null,
    item_id: item?.id || null,
    test_run_id: payload.testRunId || null,
    event_type: eventType,
    client_time: new Date().toISOString(),
    payload
  });
  if (error) console.error("Could not log event:", error);
}

async function logApiUsage({
  requestId, attemptId, itemId, operation, model, status, cost, usage,
  audioDurationMs
}) {
  if (!currentUser) return;
  const { error } = await supabaseClient.from("learn_api_usage").insert({
    client_request_id: crypto.randomUUID(),
    user_id: currentUser.id,
    attempt_id: attemptId,
    item_id: itemId,
    provider: "NanoGPT",
    model_name: model,
    operation,
    status,
    input_tokens: readTokenCount(usage, ["prompt_tokens", "input_tokens"]),
    output_tokens: readTokenCount(usage, ["completion_tokens", "output_tokens"]),
    estimated_cost: cost,
    currency: "USD",
    audio_duration_ms:
      Number.isFinite(Number(audioDurationMs))
        ? Math.round(Number(audioDurationMs))
        : null,
    provider_request_id: requestId || null,
    pricing_version: "NanoGPT API response or usage lookup",
    completed_at: new Date().toISOString()
  });
  if (error) console.error("Could not log API usage:", error);
}

async function getProfile(user) {
  const { data, error } = await supabaseClient
    .from("learn_profiles")
    .select("display_name, role")
    .eq("id", user.id)
    .single();
  if (error) throw error;
  return data;
}

async function enterApp(user) {
  const profile = await getProfile(user);
  if (profile.role !== "learner") {
    throw new Error("Tsy kaonty mpianatra ity kaonty ity.");
  }

  currentUser = user;
  $("login-screen").classList.add("hidden");
  $("app-screen").classList.remove("hidden");
  $("participant-name").textContent = profile.display_name || user.email || "";

  await loadTotalEarnedAriary();
  await loadLessons();
}

async function loadTotalEarnedAriary() {
  completedAriaryByLesson = new Map();
  paidLessonIds = new Set();
  totalCompletedAriary = 0;

  if (!currentUser) {
    renderEarnedAriary();
    return;
  }

  const [runsRes, itemsRes, lessonsRes, paymentsRes] = await Promise.all([
    supabaseClient
      .from("learn_test_runs")
      .select("id, lesson_id, final_score")
      .eq("user_id", currentUser.id)
      .eq("status", "completed")
      .is("voided_at", null),
    supabaseClient
      .from("learn_learner_items")
      .select("id, lesson_id, order_index"),
    supabaseClient
      .from("learn_lessons")
      .select("id, bonus_ariary"),
    supabaseClient
      .from("learn_lesson_payments")
      .select("lesson_id")
      .eq("learner_id", currentUser.id)
  ]);

  if (paymentsRes.error) {
    console.error("Could not load lesson payments:", paymentsRes.error);
  } else {
    for (const payment of paymentsRes.data || []) {
      paidLessonIds.add(payment.lesson_id);
    }
  }

  if (runsRes.error) {
    console.error("Could not load earned Ariary:", runsRes.error);
    renderEarnedAriary();
    return;
  }

  const runs = runsRes.data || [];
  if (!runs.length) {
    renderEarnedAriary();
    return;
  }

  const bonusByLesson = new Map(
    (lessonsRes.data || []).map(lesson => [
      lesson.id,
      resolveLessonBonus(lesson.bonus_ariary)
    ])
  );

  const itemsByLesson = new Map();
  const lessonByItemId = new Map();

  if (!itemsRes.error) {
    for (const item of itemsRes.data || []) {
      const list = itemsByLesson.get(item.lesson_id) || [];
      list.push(item);
      itemsByLesson.set(item.lesson_id, list);
      lessonByItemId.set(item.id, item.lesson_id);
    }
  }

  const itemPositionById = new Map();
  const wordCountByLesson = new Map();

  for (const [lessonId, lessonItems] of itemsByLesson) {
    lessonItems.sort(
      (a, b) =>
        a.order_index - b.order_index ||
        String(a.id).localeCompare(String(b.id))
    );
    wordCountByLesson.set(lessonId, lessonItems.length);
    lessonItems.forEach((item, index) => {
      itemPositionById.set(item.id, index);
    });
  }

  const runIds = runs.map(run => run.id);
  const { data: attemptsData, error: attemptsErr } = await supabaseClient
    .from("learn_attempts")
    .select("test_run_id, item_id, final_score")
    .eq("user_id", currentUser.id)
    .eq("mode", "test")
    .in("test_run_id", runIds)
    .limit(5000);

  if (attemptsErr) {
    console.error("Could not load test attempts for Ariary:", attemptsErr);
  }

  const attemptsByRun = new Map();
  for (const attempt of attemptsData || []) {
    if (!attempt.test_run_id) continue;
    const list = attemptsByRun.get(attempt.test_run_id) || [];
    list.push(attempt);
    attemptsByRun.set(attempt.test_run_id, list);
  }

  for (const run of runs) {
    const bonus = bonusByLesson.has(run.lesson_id)
      ? bonusByLesson.get(run.lesson_id)
      : DEFAULT_LESSON_BONUS_ARIARY;
    const wordCount = wordCountByLesson.get(run.lesson_id) || 0;
    const runAttempts = attemptsByRun.get(run.id) || [];
    let runAriary = 0;

    if (wordCount > 0 && runAttempts.length > 0) {
      for (const attempt of runAttempts) {
        if (lessonByItemId.get(attempt.item_id) !== run.lesson_id) continue;
        const wordIndex = itemPositionById.get(attempt.item_id);
        if (wordIndex === undefined) continue;

        runAriary += getWordEarnedAriary(
          bonus,
          wordCount,
          wordIndex,
          attempt.final_score
        );
      }
    } else {
      runAriary = Math.round(
        bonus * Math.max(0, Number(run.final_score) || 0)
      );
    }

    completedAriaryByLesson.set(
      run.lesson_id,
      (completedAriaryByLesson.get(run.lesson_id) || 0) + runAriary
    );
  }

  recalculateTotalUnpaidAriary();
}

async function loadLessons() {
  showMessage("Maka ny lesona …");
  const { data, error } = await supabaseClient
    .from("learn_lessons")
    .select("id, slug, title, order_index, bonus_ariary")
    .eq("is_published", true)
    .order("order_index");

  if (error) {
    console.error(error);
    showMessage("Tsy voaray ny lesona.", true);
    return;
  }

  lessons = data || [];
  const select = $("lesson-select");
  select.replaceChildren();

  for (const lesson of lessons) {
    const option = document.createElement("option");
    option.value = lesson.id;
    option.textContent = lesson.title;
    select.appendChild(option);
  }

  if (!lessons.length) {
    items = [];
    renderItem();
    showMessage("Tsy misy lesona hita.", true);
    return;
  }

  await loadItems(lessons[0].id);
}

async function mapWithConcurrency(values, concurrency, callback) {
  const results = new Array(values.length);
  let nextIndex = 0;

  const workers = Array.from(
    { length: Math.min(concurrency, values.length) },
    async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= values.length) return;
        results[index] = await callback(values[index], index);
      }
    }
  );

  await Promise.all(workers);
  return results;
}

async function loadItems(lessonId) {
  if (testRunState?.active || wordCheckArmed) {
    showMessage("Tsy azo ovaina ny lesona mandritra ny fitsapana.", true);
    return;
  }

  showMessage("Maka ny teny …");
  const { data, error } = await supabaseClient
    .from("learn_learner_items")
    .select(
      "id, lesson_id, order_index, prompt_mg, target_de, tts_audio_path, max_reward_eur"
    )
    .eq("lesson_id", lessonId)
    .order("order_index")
    .order("id");

  if (error) {
    console.error(error);
    items = [];
    renderItem();
    showMessage("Tsy voaray ny lesona.", true);
    return;
  }

  items = data || [];
  await mapWithConcurrency(items, SLOW_AUDIO_CHECK_CONCURRENCY, async item => {
    item.slow_audio_available = await checkSlowAudioExists(item);
  });

  currentIndex = 0;
  testRunState = null;
  wordCheckArmed = false;

  const lesson = lessons.find(value => value.id === lessonId);
  $("lesson-title").textContent = lesson?.title || "";

  await loadLearnerProgress();
  await loadTestEligibility(lessonId);
  await logEvent("lesson_opened", null, { lessonId, itemCount: items.length });

  showMessage("");
  renderItem();
}

async function loadLearnerProgress() {
  passedWordChecks = new Set();

  if (!currentUser || !items.length) {
    renderProgress();
    return;
  }

  const { data, error } = await supabaseClient
    .from("learn_attempts")
    .select("item_id, final_score, evaluation_status")
    .eq("user_id", currentUser.id)
    .in("item_id", items.map(item => item.id))
    .eq("mode", "word_check")
    .limit(5000);

  if (error) {
    console.error("Could not load learner progress:", error);
    showMessage("Tsy voaray ny fivoarana.", true);
    renderProgress();
    return;
  }

  for (const attempt of data || []) {
    if (
      attempt.evaluation_status === "complete" &&
      Number(attempt.final_score) === 1
    ) {
      passedWordChecks.add(attempt.item_id);
    }
  }

  renderProgress();
}

function getRequiredWordsForTest() {
  if (items.length === 0) return 0;
  return Math.max(1, items.length - Math.ceil(items.length * 0.1));
}

function getPassedWordCheckCount() {
  return items.filter(item => passedWordChecks.has(item.id)).length;
}

async function loadTestEligibility(lessonId) {
  testEligibility = {
    starts: 0,
    completed: false,
    isPaid: paidLessonIds.has(lessonId),
    maxScoreReached: false,
    latestCompletedScore: null,
    latestCompletedAriary: completedAriaryByLesson.get(lessonId) || 0,
    loadFailed: false
  };

  if (!currentUser || !lessonId) {
    renderTestControls();
    return;
  }

  const [runsRes, paymentRes] = await Promise.all([
    supabaseClient
      .from("learn_test_runs")
      .select("id, status, voided_at, final_score, completed_at")
      .eq("user_id", currentUser.id)
      .eq("lesson_id", lessonId)
      .order("started_at", { ascending: false })
      .limit(100),
    supabaseClient
      .from("learn_lesson_payments")
      .select("lesson_id")
      .eq("learner_id", currentUser.id)
      .eq("lesson_id", lessonId)
      .maybeSingle()
  ]);

  if (runsRes.error || paymentRes.error) {
    if (runsRes.error) console.error("Could not load test runs:", runsRes.error);
    if (paymentRes.error) {
      console.error("Could not load lesson payment status:", paymentRes.error);
    }
    testEligibility.loadFailed = true;
    renderTestControls();
    return;
  }

  const wasPaid = paidLessonIds.has(lessonId);
  const isPaid = Boolean(paymentRes.data);
  if (isPaid) {
    paidLessonIds.add(lessonId);
  } else {
    paidLessonIds.delete(lessonId);
  }
  if (wasPaid !== isPaid) {
    recalculateTotalUnpaidAriary();
  }

  const runs = runsRes.data || [];
  for (const run of runs) {
    if (run.status !== "in_progress") continue;
    const { error: updateError } = await supabaseClient
      .from("learn_test_runs")
      .update({
        status: "abandoned",
        completed_at: new Date().toISOString()
      })
      .eq("id", run.id)
      .eq("user_id", currentUser.id);
    if (!updateError) run.status = "abandoned";
  }

  const validRun =
    runs.find(run => run.status === "completed" && !run.voided_at) || null;

  const lesson = lessons.find(value => value.id === lessonId);
  const lessonBonus = resolveLessonBonus(lesson?.bonus_ariary);

  testEligibility.starts = runs.length;
  testEligibility.completed = Boolean(validRun);
  testEligibility.isPaid = isPaid;
  testEligibility.latestCompletedScore = validRun ? validRun.final_score : null;
  testEligibility.maxScoreReached =
    Boolean(validRun) && Number(validRun.final_score) >= 0.9999;
  testEligibility.latestCompletedAriary = validRun
    ? completedAriaryByLesson.has(lessonId)
      ? completedAriaryByLesson.get(lessonId)
      : Math.round(lessonBonus * (Number(validRun.final_score) || 0))
    : 0;

  renderTestControls();
}

function renderTestControls() {
  const startBtn = $("test-start-button");
  const status = $("test-status");
  const abandonBtn = $("test-abandon-button");
  const reward = $("test-provisional-reward");

  if (!startBtn || !status || !abandonBtn || !reward) return;

  const active = Boolean(testRunState?.active);
  abandonBtn.classList.toggle("hidden", !active);

  if (active) {
    status.textContent =
      `Mandeha ny fitsapana: teny ${testRunState.index} amin'ny ` +
      `${testRunState.queue.length} voavaly.`;
    reward.textContent = `Vola vonjimaika: ${formatAriary(testRunState.ariary)}`;
    reward.classList.remove("hidden");
    startBtn.textContent = "Hanomboka ny fitsapana";
    startBtn.disabled = true;
    return;
  }

  reward.classList.add("hidden");

  if (testEligibility.loadFailed) {
    startBtn.textContent = "Hanomboka ny fitsapana";
    status.textContent =
      "Tsy voaray ny satan'ny fitsapana. Avereno sokafana ny pejy.";
    startBtn.disabled = true;
    return;
  }

  if (testEligibility.isPaid) {
    startBtn.textContent = "Efa voaloa";
    status.textContent = testEligibility.completed
      ? `Efa voaloa ity lesona ity (${Number(testEligibility.latestCompletedScore).toFixed(2)} · ` +
        `${formatAriary(testEligibility.latestCompletedAriary)}). Tsy azo atao intsony ny fitsapana.`
      : "Efa voaloa ity lesona ity. Tsy azo atao intsony ny fitsapana.";
    startBtn.disabled = true;
    return;
  }

  if (testEligibility.maxScoreReached) {
    startBtn.textContent = "Vita tanteraka";
    status.textContent =
      `Nahazo isa feno (${Number(testEligibility.latestCompletedScore).toFixed(2)} · ` +
      `${formatAriary(testEligibility.latestCompletedAriary)}). Tsy azo averina intsony.`;
    startBtn.disabled = true;
    return;
  }

  if (testEligibility.starts >= MAX_TEST_STARTS) {
    startBtn.textContent = "Hanomboka ny fitsapana";
    status.textContent = testEligibility.completed
      ? `Tapitra ny fanombohana (${MAX_TEST_STARTS}/${MAX_TEST_STARTS}). ` +
        `Isa manankery: ${Number(testEligibility.latestCompletedScore).toFixed(2)} ` +
        `(${formatAriary(testEligibility.latestCompletedAriary)}).`
      : `Tapitra ny fetra fanombohana ${MAX_TEST_STARTS}.`;
    startBtn.disabled = true;
    return;
  }

  const required = getRequiredWordsForTest();
  const passed = getPassedWordCheckCount();

  if (passed < required) {
    startBtn.textContent = "Hanomboka ny fitsapana";
    status.textContent =
      `Fanokafana: teny ${passed} amin'ny ${required} voasedra tsara.`;
    startBtn.disabled = true;
    return;
  }

  const remaining = MAX_TEST_STARTS - testEligibility.starts;
  if (testEligibility.completed) {
    startBtn.textContent = "Avereno ny fitsapana";
    status.textContent =
      `Isa manankery ankehitriny: ${Number(testEligibility.latestCompletedScore).toFixed(2)} ` +
      `(${formatAriary(testEligibility.latestCompletedAriary)}). ` +
      `Andrana sisa: ${remaining} amin'ny ${MAX_TEST_STARTS}. ` +
      "Manolo ny vokatra teo aloha ny fitsapana vaovao vita.";
  } else {
    startBtn.textContent = "Hanomboka ny fitsapana";
    status.textContent =
      `Misokatra. Andrana azo atao: ${remaining} amin'ny ${MAX_TEST_STARTS}.`;
  }

  startBtn.disabled = isBusy || wordCheckArmed;
}

function renderProgress() {
  const passedCount = getPassedWordCheckCount();
  $("word-check-progress").textContent =
    `${passedCount} amin'ny ${items.length} teny voasedra tsara`;

  const required = getRequiredWordsForTest();
  if (!items.length) {
    $("test-unlock-status").textContent = "";
  } else if (passedCount >= required) {
    $("test-unlock-status").textContent = "Azo atomboka ny fitsapana farany.";
  } else {
    $("test-unlock-status").textContent =
      `Ho an'ny fitsapana farany: teny ${passedCount} amin'ny ${required} no voasedra. ` +
      "Azo atao na oviana na oviana ny fitsapana teny.";
  }

  renderCurrentWordStatus();
  updateWordCheckButton();
  renderTestControls();
}

function renderCurrentWordStatus() {
  const item = currentItem();
  const badge = $("current-word-status");
  if (!item) {
    badge.textContent = "";
    badge.classList.remove("passed");
    return;
  }
  if (passedWordChecks.has(item.id)) {
    badge.textContent = "Teny voasedra tsara";
    badge.classList.add("passed");
  } else {
    badge.textContent = "Tsy mbola voasedra";
    badge.classList.remove("passed");
  }
}

function updateWordCheckButton() {
  const btn = $("word-check-button");
  if (!btn) return;
  const item = currentItem();
  btn.disabled =
    !item || isBusy || wordCheckArmed || Boolean(testRunState?.active);
}

function getSlowTtsPath(path) {
  if (!path || !/\.wav$/i.test(path)) return null;
  return path.replace(/\.wav$/i, "_slow.wav");
}

function getTtsUrl(path) {
  if (!path) return null;
  return supabaseClient.storage.from(TTS_BUCKET).getPublicUrl(path).data.publicUrl;
}

async function checkSlowAudioExists(item) {
  const slowPath = getSlowTtsPath(item?.tts_audio_path);
  if (!slowPath) return false;

  const url = getTtsUrl(slowPath);
  if (!url) return false;

  try {
    const head = await fetch(url, { method: "HEAD", cache: "no-store" });
    if (head.ok) return true;
    if (head.status === 404) return false;

    // Supabase can return HTTP 400 for a missing public Storage object.
    // Retry with a 1-byte Range GET so an existing file answers 206 without
    // downloading the full WAV.
    if (head.status === 400) {
      const response = await fetch(url, {
        method: "GET",
        headers: { Range: "bytes=0-0" },
        cache: "no-store"
      });

      if (response.ok || response.status === 206) return true;
      if (response.status === 404) return false;

      const body = await response.text().catch(() => "");
      if (/not found|does not exist|no such object/i.test(body)) {
        return false;
      }

      console.warn(
        `Could not verify slow audio for item ${item.id}: ` +
        `HTTP ${response.status} ${body.slice(0, 200)}`
      );
      return false;
    }

    console.warn(
      `Could not verify slow audio for item ${item.id}: HTTP ${head.status}`
    );
    return false;
  } catch (error) {
    console.warn(`Could not check slow audio for item ${item.id}:`, error);
    return false;
  }
}

function preloadTtsDuration(item) {
  const path = item?.tts_audio_path;
  if (!path) return Promise.resolve(null);
  if (ttsDurationCache.has(path)) {
    return Promise.resolve(ttsDurationCache.get(path));
  }
  if (ttsDurationPromises.has(path)) {
    return ttsDurationPromises.get(path);
  }

  const url = getTtsUrl(path);
  if (!url) return Promise.resolve(null);

  const promise = new Promise(resolve => {
    const audio = new Audio();
    audio.preload = "metadata";
    let settled = false;

    const cleanup = (result, abortLoad = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timerId);
      audio.removeEventListener("loadedmetadata", onMetadata);
      audio.removeEventListener("error", onError);
      if (abortLoad) {
        audio.removeAttribute("src");
        try {
          audio.load();
        } catch {
          // ignore
        }
      }
      ttsDurationPromises.delete(path);
      if (result !== null) {
        ttsDurationCache.set(path, result);
      }
      resolve(result);
    };

    const onMetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        cleanup(Math.round(audio.duration * 1000));
      } else {
        cleanup(null, true);
      }
    };

    const onError = () => {
      cleanup(null, true);
    };

    const timerId = window.setTimeout(() => cleanup(null, true), 5000);
    audio.addEventListener("loadedmetadata", onMetadata, { once: true });
    audio.addEventListener("error", onError, { once: true });
    audio.src = url;
    audio.load();
  });

  ttsDurationPromises.set(path, promise);
  return promise;
}

async function waitForTtsDuration(item, maxWaitMs = TTS_METADATA_WAIT_MS) {
  const path = item?.tts_audio_path;
  if (!path) return null;
  if (ttsDurationCache.has(path)) {
    return ttsDurationCache.get(path);
  }

  const preloadPromise = preloadTtsDuration(item);
  let timeoutId = null;

  try {
    return await Promise.race([
      preloadPromise,
      new Promise(resolve => {
        timeoutId = window.setTimeout(() => resolve(null), maxWaitMs);
      })
    ]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

function renderItem({ keepMessage = false } = {}) {
  const item = currentItem();
  const slowAudioButton = $("play-slow-audio-button");

  $("translation").classList.add("hidden");
  $("translation").textContent = "";
  $("recording-player").classList.add("hidden");
  $("recording-player").removeAttribute("src");
  $("tts-player").classList.add("hidden");
  $("tts-player").removeAttribute("src");
  if (slowAudioButton) {
    slowAudioButton.classList.add("hidden");
    slowAudioButton.disabled = true;
  }
  $("timer-panel").classList.add("hidden");

  usedTranslationForCurrentItem = false;
  usedAudioForCurrentItem = false;
  promptShownAt = null;

  if (lastRecordingUrl) {
    URL.revokeObjectURL(lastRecordingUrl);
    lastRecordingUrl = null;
  }

  if (!item) {
    wordCheckArmed = false;
    $("app-screen").classList.remove("word-check-armed");
    $("prompt").textContent = "Tsy misy teny ato amin'ity lesona ity.";
    $("item-position").textContent = "";
    $("reveal-button").disabled = true;
    $("play-audio-button").disabled = true;
    if (slowAudioButton) slowAudioButton.disabled = true;
    $("record-button").disabled = true;
    $("word-check-button").disabled = true;
    $("word-check-cancel-button").classList.add("hidden");
    $("repeat-button").disabled = true;
    $("skip-button").disabled = true;
    renderProgress();
    return;
  }

  if (item.tts_audio_path) {
    void preloadTtsDuration(item);
  }

  $("prompt").textContent = item.prompt_mg;

  if (testRunState?.active) {
    wordCheckArmed = false;
    $("app-screen").classList.remove("word-check-armed");
    $("item-position").textContent =
      `Fitsapana ${testRunState.index + 1} / ${testRunState.queue.length}`;
    $("reveal-button").classList.add("hidden");
    $("translation").classList.add("hidden");
    $("play-audio-button").classList.add("hidden");
    if (slowAudioButton) slowAudioButton.classList.add("hidden");
    $("tts-player").classList.add("hidden");
    $("word-check-button").classList.add("hidden");
    $("word-check-cancel-button").classList.add("hidden");
    $("repeat-button").classList.add("hidden");
    $("skip-button").classList.add("hidden");
    $("record-button").textContent = "Handray feo (Fitsapana)";
    $("record-button").classList.remove("hidden");
    $("record-button").disabled = isBusy;
    $("lesson-select").disabled = true;
  } else if (wordCheckArmed) {
    $("app-screen").classList.add("word-check-armed");
    $("item-position").textContent =
      `Teny ${currentIndex + 1} / ${items.length} · Fitsapana teny`;
    $("reveal-button").classList.add("hidden");
    $("translation").classList.add("hidden");
    $("play-audio-button").classList.add("hidden");
    if (slowAudioButton) slowAudioButton.classList.add("hidden");
    $("tts-player").classList.add("hidden");
    $("word-check-button").classList.add("hidden");
    $("repeat-button").classList.add("hidden");
    $("skip-button").classList.add("hidden");
    $("record-button").textContent = "Hanomboka handray feo";
    $("record-button").classList.remove("hidden");
    $("record-button").disabled = isBusy;
    $("word-check-cancel-button").classList.remove("hidden");
    $("word-check-cancel-button").disabled = isBusy;
    $("lesson-select").disabled = true;
  } else {
    $("app-screen").classList.remove("word-check-armed");
    $("item-position").textContent = `Teny ${currentIndex + 1} / ${items.length}`;
    $("reveal-button").classList.remove("hidden");
    $("play-audio-button").classList.remove("hidden");
    $("word-check-button").classList.remove("hidden");
    $("word-check-cancel-button").classList.add("hidden");
    $("repeat-button").classList.remove("hidden");
    $("skip-button").classList.remove("hidden");
    $("record-button").textContent = "Handray feo sy hanombana";
    $("record-button").classList.remove("hidden");
    $("lesson-select").disabled = isBusy;
    $("reveal-button").disabled = isBusy;
    $("play-audio-button").disabled = isBusy || !item.tts_audio_path;
    if (slowAudioButton) {
      slowAudioButton.classList.toggle("hidden", !item.slow_audio_available);
      slowAudioButton.disabled = isBusy || !item.slow_audio_available;
    }
    $("record-button").disabled = isBusy;
    $("repeat-button").disabled = isBusy;
    $("skip-button").disabled = isBusy;
  }

  renderProgress();

  if (!wordCheckArmed) {
    logEvent("item_shown", item, { index: currentIndex });
    if (!keepMessage) showMessage("");
  }
}

function revealTranslation() {
  const item = currentItem();
  if (!item || testRunState?.active || wordCheckArmed || recordingMode === "word_check") {
    return;
  }
  $("translation").textContent = item.target_de;
  $("translation").classList.remove("hidden");
  usedTranslationForCurrentItem = true;
  logEvent("translation_revealed", item);
}

async function playTts() {
  const item = currentItem();
  if (!item?.tts_audio_path) {
    showMessage("Tsy misy feo ho an'ity teny ity.", true);
    return;
  }
  if (testRunState?.active || wordCheckArmed || recordingMode === "word_check") {
    return;
  }

  const player = $("tts-player");
  player.src = getTtsUrl(item.tts_audio_path);
  player.classList.remove("hidden");
  usedAudioForCurrentItem = true;

  player.addEventListener("loadedmetadata", () => {
    if (
      Number.isFinite(player.duration) &&
      player.duration > 0 &&
      !ttsDurationCache.has(item.tts_audio_path)
    ) {
      ttsDurationCache.set(
        item.tts_audio_path,
        Math.round(player.duration * 1000)
      );
    }
  }, { once: true });

  await logEvent("tts_played", item);
  try {
    await player.play();
  } catch (error) {
    console.error(error);
    showMessage("Tsy nandeha ny feo. Tsindrio ny mpandefa feo.", true);
  }
}

async function playSlowTts() {
  const item = currentItem();
  const slowPath = getSlowTtsPath(item?.tts_audio_path);
  if (!slowPath || !item.slow_audio_available) {
    showMessage("Tsy mbola misy feo miadana ho an'ity teny ity.", true);
    return;
  }
  if (testRunState?.active || wordCheckArmed || recordingMode === "word_check") {
    return;
  }

  const player = $("tts-player");
  player.src = getTtsUrl(slowPath);
  player.classList.remove("hidden");
  usedAudioForCurrentItem = true;

  await logEvent("tts_slow_played", item);
  try {
    await player.play();
  } catch (error) {
    console.error(error);
    showMessage("Tsy nandeha ny feo miadana. Tsindrio ny mpandefa feo.", true);
  }
}

function chooseRecorderMimeType() {
  if (!window.MediaRecorder) return "";
  return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find(type =>
    MediaRecorder.isTypeSupported(type)
  ) || "";
}

function getRecordingLimitMs(mode, item = null) {
  if (mode === "practice") return PRACTICE_RECORDING_LIMIT_MS;
  if (mode !== "word_check" && mode !== "test") return null;

  const path = item?.tts_audio_path;
  const durationMs = path && ttsDurationCache.has(path)
    ? ttsDurationCache.get(path)
    : null;
  const hasDuration = Number.isFinite(durationMs) && durationMs > 0;

  if (mode === "word_check") {
    if (!hasDuration) return WORD_CHECK_FALLBACK_LIMIT_MS;
    const calculated =
      Math.round((durationMs * TTS_DURATION_FACTOR + WORD_CHECK_BUFFER_MS) / 100) *
      100;
    return Math.max(WORD_CHECK_MIN_LIMIT_MS, calculated);
  }

  if (!hasDuration) return TEST_FALLBACK_LIMIT_MS;
  const calculated =
    Math.round((durationMs * TTS_DURATION_FACTOR + TEST_BUFFER_MS) / 100) *
    100;
  return Math.max(TEST_MIN_LIMIT_MS, calculated);
}

async function requestAudioStream() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    throw new Error(
      "Tsy manohana ny fandraisam-peo ity navigateur ity. Ampiasao Chrome amin'ny Android."
    );
  }
  return navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    }
  });
}

function configureRecorder(stream, mode, item) {
  const mimeType = chooseRecorderMimeType();
  const recorder = new MediaRecorder(
    stream,
    mimeType ? { mimeType } : undefined
  );

  mediaRecorder = recorder;
  recordingStream = stream;
  recordingChunks = [];
  recordingMode = mode;
  recordingItem = item;
  recordingTimeLimitMs = getRecordingLimitMs(mode, item);
  recordingStartedAt = null;
  recordingStartedMonotonic = null;
  manualStop = false;

  recorder.addEventListener("start", () => {
    recordingStartedAt = Date.now();
    recordingStartedMonotonic = performance.now();
  }, { once: true });

  recorder.addEventListener("dataavailable", event => {
    if (!event.data?.size) return;
    const limitMs = recordingTimeLimitMs;
    const elapsedMs = recordingStartedMonotonic === null
      ? 0
      : performance.now() - recordingStartedMonotonic;

    if (limitMs === null || elapsedMs <= limitMs + RECORDING_CHUNK_GRACE_MS) {
      recordingChunks.push(event.data);
      return;
    }
    if (recorder.state === "recording") {
      manualStop = false;
      recorder.stop();
    }
  });

  recorder.addEventListener("stop", () => {
    void finishRecording().catch(async error => {
      console.error("Recording finalization failed:", error);
      clearRecordingTimers();
      stopMediaTracks();
      recordingChunks = [];
      mediaRecorder = null;
      recordingMode = null;
      recordingItem = null;
      recordingTimeLimitMs = null;
      recordingStartedAt = null;
      recordingStartedMonotonic = null;
      wordCheckArmed = false;

      resetRecordingUi();
      setBusy(false);
      updateWordCheckButton();

      if (testRunState?.active) {
        const message =
          "Nisy olana ara-teknika tamin'ny fandraisam-peo. Najanona ny fitsapana.";
        await abandonLessonTest(message);
        showAnalysisNotice("Najanona ny fitsapana", message, true);
        return;
      }

      const message = "Tsy voakarakara ny feo noraisina.";
      showMessage(message, true);
      showAnalysisNotice("Tsy nahomby ny fandraisam-peo", message, true);
    });
  }, { once: true });
}

async function startPracticeRecording() {
  if (!currentApiKey) {
    showMessage("Mivoaha azafady dia midira indray.", true);
    return;
  }
  const item = currentItem();
  if (!item || isBusy || wordCheckArmed || testRunState?.active) return;

  try {
    setBusy(true);
    showMessage("Manomana ny mikrô … Mifarana ho azy afaka 20 segondra.");
    const stream = await requestAudioStream();
    configureRecorder(stream, "practice", item);
    mediaRecorder.addEventListener(
      "start",
      () => onPracticeRecorderStarted(item, recordingTimeLimitMs),
      { once: true }
    );
    mediaRecorder.start(RECORDING_CHUNK_MS);
  } catch (error) {
    console.error(error);
    stopMediaTracks();
    resetRecordingUi();
    setBusy(false);
    showMessage(error.message || "Tsy afaka nanomboka ny fandraisam-peo.", true);
  }
}

function onPracticeRecorderStarted(item, limitMs) {
  $("record-button").classList.add("hidden");
  $("word-check-button").classList.add("hidden");
  $("stop-button").classList.remove("hidden");
  $("stop-button").disabled = false;
  showMessage("Mandeha ny fandraisam-peo. Tsindrio ny « Vita » rehefa tapitra.");

  logEvent("recording_started", item, {
    mode: "practice",
    timeLimitMs: limitMs
  });

  recordingDeadlineTimer = window.setTimeout(() => {
    if (mediaRecorder?.state === "recording") {
      manualStop = false;
      mediaRecorder.stop();
    }
  }, limitMs);
}

function armWordCheck() {
  if (!currentApiKey) {
    showMessage("Mivoaha azafady dia midira indray.", true);
    return;
  }
  const item = currentItem();
  if (!item || isBusy || mediaRecorder || wordCheckArmed || testRunState?.active) {
    return;
  }

  wordCheckArmed = true;
  renderItem();
  showMessage("Tsindrio ny « Hanomboka handray feo » rehefa vonona.");
}

function cancelWordCheck() {
  if (!wordCheckArmed || isBusy || mediaRecorder) return;
  wordCheckArmed = false;
  renderItem();
}

async function startWordCheckRecording() {
  if (!currentApiKey) {
    showMessage("Mivoaha azafady dia midira indray.", true);
    return;
  }
  const item = currentItem();
  if (!item || !wordCheckArmed || isBusy || mediaRecorder || testRunState?.active) {
    return;
  }

  setBusy(true);
  showMessage("Manomana ny mikrô …");
  try {
    const [stream] = await Promise.all([
      requestAudioStream(),
      waitForTtsDuration(item)
    ]);
    configureRecorder(stream, "word_check", item);
    const limitMs = recordingTimeLimitMs;
    mediaRecorder.addEventListener(
      "start",
      () => onWordCheckRecorderStarted(item, limitMs),
      { once: true }
    );
    mediaRecorder.start(RECORDING_CHUNK_MS);
  } catch (error) {
    console.error(error);
    stopMediaTracks();
    wordCheckArmed = false;
    resetRecordingUi();
    setBusy(false);
    showMessage(error.message || "Tsy afaka nanomboka ny fandraisam-peo.", true);
  }
}

function onWordCheckRecorderStarted(item, limitMs) {
  wordCheckStartedAt = performance.now();
  wordCheckDeadline = wordCheckStartedAt + limitMs;
  promptShownAt = Date.now();

  $("prompt").textContent = item.prompt_mg;
  $("timer-panel").classList.remove("hidden");
  $("timer-countdown").textContent = (limitMs / 1000).toFixed(1);
  $("timer-label").textContent = "Mandeha ny fitsapana teny";
  $("timer-help").textContent =
    `Lazao amin'ny teny alemà. Mifarana afaka ${(limitMs / 1000).toFixed(1)} segondra.`;

  $("record-button").classList.add("hidden");
  $("word-check-button").classList.add("hidden");
  $("word-check-cancel-button").classList.add("hidden");
  $("reveal-button").classList.add("hidden");
  $("play-audio-button").classList.add("hidden");
  const slowAudioButton = $("play-slow-audio-button");
  if (slowAudioButton) slowAudioButton.classList.add("hidden");
  $("translation").classList.add("hidden");
  $("tts-player").classList.add("hidden");
  $("stop-button").classList.remove("hidden");
  $("stop-button").disabled = false;
  showMessage("Mandeha ny fandraisam-peo …");

  logEvent("word_check_started", item, { timeLimitMs: limitMs });
  startCountdownTimer();

  recordingDeadlineTimer = window.setTimeout(() => {
    if (mediaRecorder?.state === "recording") {
      manualStop = false;
      mediaRecorder.stop();
    }
  }, limitMs);
}

function onTestRecorderStarted(item, limitMs) {
  promptShownAt = Date.now();
  wordCheckStartedAt = performance.now();
  wordCheckDeadline = wordCheckStartedAt + limitMs;

  $("timer-panel").classList.remove("hidden");
  $("timer-countdown").textContent = (limitMs / 1000).toFixed(1);
  $("timer-label").textContent =
    `Teny ${testRunState.index + 1} amin'ny ${testRunState.queue.length}`;
  $("timer-help").textContent =
    `Lazao amin'ny teny alemà. Mifarana afaka ${(limitMs / 1000).toFixed(1)} segondra.`;

  $("record-button").classList.add("hidden");
  $("stop-button").classList.remove("hidden");
  $("stop-button").disabled = false;
  showMessage("Mandeha ny fandraisam-peo …");

  logEvent("recording_started", item, {
    mode: "test",
    testRunId: testRunState.id,
    timeLimitMs: limitMs
  });

  startCountdownTimer();
  recordingDeadlineTimer = window.setTimeout(() => {
    if (mediaRecorder?.state === "recording") {
      manualStop = false;
      mediaRecorder.stop();
    }
  }, limitMs);
}

function startCountdownTimer() {
  countdownTimer = window.setInterval(() => {
    const remaining = Math.max(0, wordCheckDeadline - performance.now());
    $("timer-countdown").textContent = (remaining / 1000).toFixed(1);
    if (remaining <= 0) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }, 40);
}

async function startTestRecording() {
  if (!currentApiKey) {
    showMessage("Mivoaha azafady dia midira indray.", true);
    return;
  }
  if (!testRunState?.active || isBusy || mediaRecorder) return;

  const item = currentItem();
  if (!item) return;

  try {
    setBusy(true);
    showMessage("Manomana ny mikrô …");
    const [stream] = await Promise.all([
      requestAudioStream(),
      waitForTtsDuration(item)
    ]);
    configureRecorder(stream, "test", item);
    const limitMs = recordingTimeLimitMs;
    mediaRecorder.addEventListener(
      "start",
      () => onTestRecorderStarted(item, limitMs),
      { once: true }
    );
    mediaRecorder.start(RECORDING_CHUNK_MS);
  } catch (error) {
    console.error(error);
    stopMediaTracks();
    resetRecordingUi();
    setBusy(false);
    showMessage(error.message || "Tsy afaka nanomboka ny fandraisam-peo.", true);
  }
}

function stopRecordingManually() {
  if (!mediaRecorder || mediaRecorder.state !== "recording") return;
  manualStop = true;
  clearRecordingTimers();
  $("stop-button").disabled = true;
  mediaRecorder.stop();
}

function clearRecordingTimers() {
  if (recordingDeadlineTimer !== null) {
    clearTimeout(recordingDeadlineTimer);
    recordingDeadlineTimer = null;
  }
  if (countdownTimer !== null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function stopMediaTracks() {
  if (!recordingStream) return;
  recordingStream.getTracks().forEach(track => track.stop());
  recordingStream = null;
}

function resetRecordingUi() {
  const slowAudioButton = $("play-slow-audio-button");

  $("stop-button").classList.add("hidden");
  $("record-button").classList.remove("hidden");
  $("word-check-cancel-button").classList.add("hidden");
  $("app-screen").classList.remove("word-check-armed");

  if (testRunState?.active) {
    $("word-check-button").classList.add("hidden");
    $("reveal-button").classList.add("hidden");
    $("play-audio-button").classList.add("hidden");
    if (slowAudioButton) slowAudioButton.classList.add("hidden");
    $("repeat-button").classList.add("hidden");
    $("skip-button").classList.add("hidden");
    $("record-button").textContent = "Handray feo (Fitsapana)";
  } else {
    $("word-check-button").classList.remove("hidden");
    $("reveal-button").classList.remove("hidden");
    $("play-audio-button").classList.remove("hidden");
    if (slowAudioButton) {
      const hasSlowAudio = Boolean(currentItem()?.slow_audio_available);
      slowAudioButton.classList.toggle("hidden", !hasSlowAudio);
      slowAudioButton.disabled = isBusy || !hasSlowAudio;
    }
    $("repeat-button").classList.remove("hidden");
    $("skip-button").classList.remove("hidden");
    $("record-button").textContent = "Handray feo sy hanombana";
  }

  $("timer-panel").classList.add("hidden");
}

async function finishRecording() {
  clearRecordingTimers();
  showMessage("");
  showAnalysisLoading("Tapitra ny fandraisam-peo. Manomana ny feo …");
  stopMediaTracks();

  const mode = recordingMode;
  const item = recordingItem;
  const startedAt = recordingStartedAt;
  const promptTime = promptShownAt;
  const timeLimitMs = recordingTimeLimitMs !== null
    ? Math.round(recordingTimeLimitMs)
    : null;
  const testRunId = mode === "test" ? testRunState?.id || null : null;
  const endReason = manualStop ? "manual" : "deadline";

  let durationMs = recordingStartedMonotonic === null
    ? 0
    : Math.max(0, performance.now() - recordingStartedMonotonic);

  if (timeLimitMs !== null) durationMs = Math.min(timeLimitMs, durationMs);
  if ((mode === "word_check" || mode === "test") && wordCheckStartedAt !== null) {
    durationMs = Math.min(
      timeLimitMs,
      Math.max(0, performance.now() - wordCheckStartedAt)
    );
  }
  durationMs = Math.round(durationMs);

  if (!item || !mediaRecorder) {
    wordCheckArmed = false;
    recordingTimeLimitMs = null;
    hideAnalysisModal();
    resetRecordingUi();
    setBusy(false);
    return;
  }

  const sourceBlob = new Blob(recordingChunks, {
    type: mediaRecorder.mimeType || "audio/webm"
  });

  recordingChunks = [];
  mediaRecorder = null;
  recordingMode = null;
  recordingItem = null;
  recordingTimeLimitMs = null;
  recordingStartedAt = null;
  recordingStartedMonotonic = null;

  if (mode === "word_check" || mode === "test") {
    $("timer-label").textContent = "Tapitra ny fandraisam-peo";
    $("timer-countdown").textContent = (durationMs / 1000).toFixed(1);
    $("timer-help").textContent = "Eo am-panombanana ny valinteny.";
  }

  if (!sourceBlob.size) {
    wordCheckArmed = false;
    resetRecordingUi();
    setBusy(false);
    updateWordCheckButton();

    if (mode === "test") {
      const message = "Tsy nisy feo voaray. Najanona ny fitsapana.";
      await abandonLessonTest(message);
      showAnalysisNotice("Najanona ny fitsapana", message, true);
    } else {
      showAnalysisNotice(
        "Tsy nisy feo",
        "Tsy nisy feo voaray. Andramo indray azafady.",
        true
      );
    }
    return;
  }

  if (lastRecordingUrl) URL.revokeObjectURL(lastRecordingUrl);
  lastRecordingUrl = URL.createObjectURL(sourceBlob);

  const recordingPlayer = $("recording-player");
  recordingPlayer.src = lastRecordingUrl;
  recordingPlayer.classList.remove("hidden");

  await logEvent(
    mode === "word_check" ? "word_check_completed" : "recording_stopped",
    item,
    {
      mode,
      durationMs,
      timeLimitMs,
      endReason,
      ...(testRunId ? { testRunId } : {})
    }
  );

  await evaluateRecording({
    item,
    sourceBlob,
    mode,
    testRunId,
    startedAt,
    promptTime,
    durationMs,
    timeLimitMs,
    endReason
  });
}

async function startLessonTest() {
  if (isBusy || wordCheckArmed || testRunState?.active) return;
  if (!currentApiKey) {
    showMessage("Mivoaha azafady dia midira indray.", true);
    return;
  }

  const lessonId = $("lesson-select").value;
  await loadTestEligibility(lessonId);

  if (
    testEligibility.loadFailed ||
    testEligibility.isPaid ||
    testEligibility.maxScoreReached ||
    testEligibility.starts >= MAX_TEST_STARTS ||
    getPassedWordCheckCount() < getRequiredWordsForTest()
  ) {
    renderTestControls();
    return;
  }

  const lesson = lessons.find(value => value.id === lessonId);
  if (!lesson || !items.length || items.some(item => item.max_reward_eur == null)) {
    showMessage("Tsy afaka nanomboka ny fitsapana (tsy ampy ny angona).", true);
    return;
  }

  if (testEligibility.completed) {
    const previous = formatAriary(testEligibility.latestCompletedAriary);
    const confirmed = window.confirm(
      `Efa manana vokatra ianao (${previous}). ` +
      "Raha vitanao ny fitsapana vaovao dia hisolo ny vokatra teo aloha izany, " +
      "na dia kely kokoa aza ny vola azo. Raha ajanona eny an-tenantenany dia mijanona ny teo aloha. " +
      "Hanomboka fitsapana vaovao ve?"
    );
    if (!confirmed) return;
  }

  setBusy(true);
  showMessage("Manomboka ny fitsapana …");

  const { data, error } = await supabaseClient
    .from("learn_test_runs")
    .insert({
      user_id: currentUser.id,
      lesson_id: lessonId,
      status: "in_progress"
    })
    .select("id")
    .single();

  if (error) {
    console.error("Could not start test:", error);
    setBusy(false);
    showMessage("Tsy afaka nanomboka ny fitsapana.", true);
    return;
  }

  testEligibility.starts += 1;
  testRunState = {
    id: data.id,
    lessonId,
    bonusAriary: resolveLessonBonus(lesson.bonus_ariary),
    queue: shuffleItems(items),
    index: 0,
    scoreSum: 0,
    reward: 0,
    ariary: 0,
    active: true
  };

  currentIndex = items.findIndex(item => item.id === testRunState.queue[0].id);

  await logEvent("test_started", null, {
    lessonId,
    testRunId: data.id,
    itemCount: items.length,
    startNumber: testEligibility.starts
  });

  setBusy(false);
  renderEarnedAriary();
  renderItem();
  renderTestControls();
  showMessage("Mandeha ny fitsapana. Tsindrio ny « Handray feo (Fitsapana) ».");
}

function shuffleItems(source) {
  const shuffled = [...source];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

async function abandonLessonTest(message) {
  if (!testRunState?.active) return;

  const runId = testRunState.id;
  const lessonId = testRunState.lessonId;

  const { error } = await supabaseClient
    .from("learn_test_runs")
    .update({
      status: "abandoned",
      completed_at: new Date().toISOString(),
      final_score: null,
      final_reward_eur: null
    })
    .eq("id", runId)
    .eq("user_id", currentUser.id);

  if (error) console.error("Could not abandon test:", error);

  await logEvent("test_abandoned", null, {
    lessonId,
    testRunId: runId,
    reason: message
  });

  testRunState = null;
  setBusy(false);
  renderEarnedAriary();
  await loadTestEligibility(lessonId);
  renderItem();
  showMessage(message, Boolean(error));
}

async function advanceLessonTest(score, expectedRunId, wordAriary = null) {
  if (!testRunState?.active || testRunState.id !== expectedRunId) return;

  const answeredItem = currentItem();
  const run = testRunState;
  const numericScore = Number(score);

  if (![0, 0.75, 1].includes(numericScore)) {
    const message = "Nisy olana ara-teknika tamin'ny naoty. Najanona ny fitsapana.";
    await abandonLessonTest(message);
    showAnalysisNotice("Najanona ny fitsapana", message, true);
    return;
  }

  const earned = wordAriary !== null
    ? wordAriary
    : getWordEarnedAriary(
        run.bonusAriary,
        run.queue.length,
        getLessonItemIndex(answeredItem.id),
        numericScore
      );

  run.scoreSum += numericScore;
  run.reward += (Number(answeredItem.max_reward_eur) || 0) * numericScore;
  run.ariary += earned;
  run.index += 1;

  renderEarnedAriary();

  if (run.index < run.queue.length) {
    currentIndex = items.findIndex(item => item.id === run.queue[run.index].id);
    renderItem({ keepMessage: true });
    renderTestControls();
    showMessage(
      `Voatahiry (+${formatAriary(earned)}). ${run.index} amin'ny ` +
      `${run.queue.length} vita. Vola vonjimaika: ${formatAriary(run.ariary)}`
    );
    return;
  }

  const finalScore = run.scoreSum / run.queue.length;
  const finalReward = Number(run.reward.toFixed(4));
  const finalAriary = run.ariary;

  const { error } = await supabaseClient.rpc("complete_learn_test_run", {
    p_run_id: run.id,
    p_final_score: finalScore,
    p_final_reward_eur: finalReward
  });

  if (error) {
    console.error("Could not complete test:", error);
    const message = "Tsy voatahiry tsara ny fitsapana. Najanona ny fitsapana.";
    await abandonLessonTest(message);
    showAnalysisNotice("Tsy voatahiry", message, true);
    return;
  }

  const completedRunId = run.id;
  const lessonId = run.lessonId;

  await logEvent("test_completed", null, {
    lessonId,
    testRunId: completedRunId,
    finalScore,
    finalReward,
    finalAriary
  });

  completedAriaryByLesson.set(lessonId, finalAriary);

  testRunState = null;
  recalculateTotalUnpaidAriary();
  await loadTestEligibility(lessonId);
  renderItem({ keepMessage: true });

  const finishLine = document.createElement("div");
  finishLine.className = "ariary-earned-line";
  finishLine.textContent =
    `Vita ny fitsapana! Isa farany: ${finalScore.toFixed(2)} · ` +
    `Vola azo: ${formatAriary(finalAriary)}`;
  $("analysis-modal-result").appendChild(finishLine);

  showMessage(
    `Vita ny fitsapana. Isa: ${finalScore.toFixed(2)} · ` +
    `Vola azo: ${formatAriary(finalAriary)}.`
  );
}

function getRecordingFileExtension(blob) {
  const mimeType = (blob.type || "audio/webm")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (mimeType === "audio/mp4" || mimeType === "video/mp4") return "m4a";
  if (mimeType === "audio/ogg" || mimeType === "video/ogg") return "ogg";
  return "webm";
}

async function evaluateRecording({
  item,
  sourceBlob,
  mode,
  testRunId,
  startedAt,
  promptTime,
  durationMs,
  timeLimitMs,
  endReason
}) {
  setBusy(true);
  showAnalysisLoading("Manomana ny feo …");

  const attemptId = crypto.randomUUID();
  let wavForAnalysis;

  try {
    wavForAnalysis = await convertBlobToWav(sourceBlob);
  } catch (error) {
    console.error("Audio conversion failed:", error);
    wordCheckArmed = false;
    resetRecordingUi();
    setBusy(false);

    if (mode === "test") {
      const message = "Nisy olana ara-teknika tamin'ny feo. Najanona ny fitsapana.";
      await abandonLessonTest(message);
      showAnalysisNotice("Najanona ny fitsapana", message, true);
      return;
    }

    updateWordCheckButton();
    showAnalysisNotice("Olana ara-teknika", "Tsy voakarakara ny feo.", true);
    return;
  }

  let attemptNumber;
  try {
    attemptNumber = await getNextAttemptNumber(item.id, mode);
  } catch (error) {
    console.error("Could not get attempt number:", error);
    wordCheckArmed = false;

    if (mode === "test") {
      const message = "Tsy voatahiry ny andrana. Najanona ny fitsapana.";
      await abandonLessonTest(message);
      showAnalysisNotice("Najanona ny fitsapana", message, true);
    } else {
      resetRecordingUi();
      setBusy(false);
      showAnalysisNotice("Olana ara-teknika", "Tsy voatahiry ny andrana.", true);
    }
    return;
  }

  const extension = getRecordingFileExtension(sourceBlob);
  const audioPath =
    `${currentUser.id}/${item.lesson_id}/${item.id}/${attemptId}.${extension}`;
  const wavDurationMs = Math.max(
    0,
    (wavForAnalysis.size - 44) / (AUDIO_SAMPLE_RATE * 2) * 1000
  );

  showAnalysisLoading("Eo am-panombanana ny valinteny … Mety haharitra segondra vitsy izany.");

  const [uploadResult, transcriptResult, ipaResult] = await Promise.all([
    uploadRecording(audioPath, sourceBlob).then(
      value => ({ status: "fulfilled", value }),
      reason => ({ status: "rejected", reason })
    ),
    callAudioOnlyTask({
      apiKey: currentApiKey,
      wavBlob: wavForAnalysis,
      task: "transcription"
    }).then(
      value => ({ status: "fulfilled", value }),
      reason => ({ status: "rejected", reason })
    ),
    callAudioOnlyTask({
      apiKey: currentApiKey,
      wavBlob: wavForAnalysis,
      task: "ipa"
    }).then(
      value => ({ status: "fulfilled", value }),
      reason => ({ status: "rejected", reason })
    )
  ]);

  const uploadSucceeded = uploadResult.status === "fulfilled";
  const transcriptSucceeded = transcriptResult.status === "fulfilled";
  const ipaSucceeded = ipaResult.status === "fulfilled";

  const transcript = transcriptSucceeded ? transcriptResult.value : null;
  const ipaResultValue = ipaSucceeded ? ipaResult.value : null;
  const heardText = transcript?.heardText || "";
  const ipa = ipaResultValue?.ipa || "";

  const recognized =
    transcriptSucceeded &&
    normalizeWord(heardText) === normalizeWord(item.target_de);

  const shouldCompareWithLuna =
    transcriptSucceeded && ipaSucceeded && (recognized || Boolean(ipa));

  let comparison = null;
  let comparisonError = null;

  if (shouldCompareWithLuna) {
    showAnalysisLoading("Ampitahaina amin'ny teny kendrena ny fanononana …");
    try {
      comparison = await comparePronunciationWithLuna({
        apiKey: currentApiKey,
        target: item.target_de,
        ipa
      });
    } catch (error) {
      comparisonError = error;
      console.error("Luna pronunciation comparison failed:", error);
    }
  }

  let finalScore = null;
  let phonemeScore = null;
  let evaluationStatus = "complete";
  const errors = [];

  if (!transcriptSucceeded) {
    evaluationStatus = "error";
    errors.push(`Transcript: ${errorText(transcriptResult.reason)}`);
  } else if (recognized && !ipaSucceeded) {
    evaluationStatus = "error";
    errors.push(`IPA: ${errorText(ipaResult.reason)}`);
  } else if (shouldCompareWithLuna && comparisonError) {
    evaluationStatus = "error";
    errors.push(`Luna comparison: ${errorText(comparisonError)}`);
  } else if (shouldCompareWithLuna && comparison) {
    phonemeScore = comparison.match ? 1 : 0;
    if (recognized) {
      finalScore = comparison.match ? 1 : 0.75;
    } else {
      finalScore = comparison.match ? 1 : 0;
    }
  } else {
    finalScore = 0;
  }

  if (!uploadSucceeded) {
    errors.push(`Audio-Upload: ${errorText(uploadResult.reason)}`);
  }

  const isRestrictedMode = mode === "word_check" || mode === "test";
  const modelNames = [
    transcript?.model,
    ipaResultValue?.model,
    comparison?.model
  ].filter(Boolean);
  const modelName = modelNames.length
    ? [...new Set(modelNames)].join(" + ")
    : PRONUNCIATION_MODEL;

  const attemptRow = {
    client_attempt_id: attemptId,
    user_id: currentUser.id,
    item_id: item.id,
    test_run_id: mode === "test" ? testRunId : null,
    mode,
    attempt_number: attemptNumber,
    client_started_at: startedAt ? new Date(startedAt).toISOString() : null,
    prompt_finished_at: promptTime ? new Date(promptTime).toISOString() : null,
    speech_started_at: null,
    recording_finished_at: new Date().toISOString(),
    reaction_time_ms: null,
    response_duration_ms: durationMs,
    time_limit_ms: timeLimitMs,
    recording_end_reason: endReason,
    used_translation: isRestrictedMode ? false : usedTranslationForCurrentItem,
    used_tts_audio: isRestrictedMode ? false : usedAudioForCurrentItem,
    stt_transcript: transcript?.heardText || null,
    target_word_recognized: transcriptSucceeded ? recognized : null,
    phoneme_transcription: ipaResultValue?.ipa || null,
    phoneme_score: phonemeScore,
    final_score: finalScore,
    audio_path: uploadSucceeded ? audioPath : null,
    evaluation_status: evaluationStatus,
    evaluation_error: errors.length ? errors.join("\n") : null,
    model_name: modelName,
    model_version:
      "audio-only transcript + audio-only IPA; " +
      "Luna text comparison (with IPA fallback); full-audio-wav=v1"
  };

  const { data: attemptData, error: attemptInsertError } = await supabaseClient
    .from("learn_attempts")
    .insert(attemptRow)
    .select("id")
    .single();

  if (attemptInsertError) {
    console.error("Could not save attempt:", attemptInsertError);
    errors.push(`Datenbank: ${attemptInsertError.message}`);
  }

  const usageLogs = [
    logApiUsage({
      requestId: transcript?.requestId || null,
      attemptId: attemptData?.id || null,
      itemId: item.id,
      operation: "audio_transcription",
      model: transcript?.model || PRONUNCIATION_MODEL,
      status: transcriptSucceeded ? "success" : "error",
      cost: transcript?.cost ?? null,
      usage: transcript?.usage ?? null,
      audioDurationMs: wavDurationMs
    }),
    logApiUsage({
      requestId: ipaResultValue?.requestId || null,
      attemptId: attemptData?.id || null,
      itemId: item.id,
      operation: "audio_ipa_reconstruction",
      model: ipaResultValue?.model || PRONUNCIATION_MODEL,
      status: ipaSucceeded ? "success" : "error",
      cost: ipaResultValue?.cost ?? null,
      usage: ipaResultValue?.usage ?? null,
      audioDurationMs: wavDurationMs
    })
  ];

  if (comparison || comparisonError) {
    usageLogs.push(logApiUsage({
      requestId: comparison?.requestId || null,
      attemptId: attemptData?.id || null,
      itemId: item.id,
      operation: "pronunciation_comparison",
      model: FEEDBACK_MODEL,
      status: comparison ? "success" : "error",
      cost: comparison?.cost ?? null,
      usage: comparison?.usage ?? null,
      audioDurationMs: null
    }));
  }

  await Promise.all(usageLogs);

  const feedbackText = comparison?.feedback || null;
  if (feedbackText) {
    await logEvent("pronunciation_feedback_shown", item, {
      mode,
      attemptId: attemptData?.id || null,
      model: FEEDBACK_MODEL,
      feedback: feedbackText,
      ...(testRunId ? { testRunId } : {})
    });
  }

  const pronunciation = transcriptSucceeded || ipaSucceeded
    ? {
        heardText,
        ipa,
        match: comparison?.match ?? false,
        model: modelName
      }
    : null;

  if (mode === "test") {
    const wordAriary = finalScore !== null && testRunState?.active
      ? getWordEarnedAriary(
          testRunState.bonusAriary,
          testRunState.queue.length,
          getLessonItemIndex(item.id),
          finalScore
        )
      : null;

    const hasTechnicalError =
      Boolean(attemptInsertError) ||
      !transcriptSucceeded ||
      (recognized && !ipaSucceeded) ||
      (shouldCompareWithLuna && !comparison) ||
      evaluationStatus !== "complete" ||
      finalScore === null;

    showEvaluation({
      pronunciation,
      recognized: transcriptSucceeded ? recognized : null,
      finalScore,
      wordAriary,
      hasError: hasTechnicalError,
      mode,
      feedbackText
    });

    wordCheckArmed = false;
    resetRecordingUi();
    setBusy(false);

    if (hasTechnicalError) {
      const message = "Nisy olana ara-teknika. Najanona ny fitsapana.";
      await abandonLessonTest(message);
      const errorNote = document.createElement("div");
      errorNote.className = "evaluation-line";
      errorNote.style.color = "#a12626";
      errorNote.textContent = message;
      $("analysis-modal-result").appendChild(errorNote);
      return;
    }

    await advanceLessonTest(finalScore, testRunId, wordAriary);
    return;
  }

  wordCheckArmed = false;
  await loadLearnerProgress();

  showEvaluation({
    pronunciation,
    recognized: transcriptSucceeded ? recognized : null,
    finalScore,
    hasError:
      Boolean(attemptInsertError) ||
      !transcriptSucceeded ||
      (recognized && !ipaSucceeded) ||
      (shouldCompareWithLuna && !comparison) ||
      errors.some(message => message.startsWith("Audio-Upload:")),
    mode,
    feedbackText
  });

  resetRecordingUi();
  setBusy(false);
  updateWordCheckButton();
}

async function convertBlobToWav(blob) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) throw new Error("Tsy misy Web Audio API.");

  const context = new AudioContextClass();
  try {
    const input = await context.decodeAudioData(await blob.arrayBuffer());
    const outputRate = AUDIO_SAMPLE_RATE;
    const ratio = input.sampleRate / outputRate;
    const outputLength = Math.max(1, Math.ceil(input.length / ratio));
    const mono = new Float32Array(outputLength);

    for (let channel = 0; channel < input.numberOfChannels; channel++) {
      const source = input.getChannelData(channel);
      for (let i = 0; i < outputLength; i++) {
        const position = i * ratio;
        const left = Math.min(Math.floor(position), source.length - 1);
        const right = Math.min(left + 1, source.length - 1);
        const fraction = position - left;
        mono[i] += (
          source[left] * (1 - fraction) + source[right] * fraction
        ) / input.numberOfChannels;
      }
    }

    return encodeWav(mono, outputRate);
  } finally {
    await context.close();
  }
}

function encodeWav(samples, sampleRate) {
  const bytesPerSample = 2;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (const sample of samples) {
    const clipped = Math.max(-1, Math.min(1, sample));
    view.setInt16(
      offset,
      clipped < 0 ? clipped * 0x8000 : clipped * 0x7fff,
      true
    );
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

async function uploadRecording(path, blob) {
  const contentType = (blob.type || "audio/webm")
    .split(";")[0]
    .trim()
    .toLowerCase();

  const { error } = await supabaseClient.storage
    .from(RECORDING_BUCKET)
    .upload(path, blob, { contentType, upsert: false });
  if (error) throw error;
  return path;
}

async function getNextAttemptNumber(itemId, mode) {
  const { count, error } = await supabaseClient
    .from("learn_attempts")
    .select("id", { count: "exact", head: true })
    .eq("user_id", currentUser.id)
    .eq("item_id", itemId)
    .eq("mode", mode);
  if (error) return 1;
  return (count || 0) + 1;
}

async function requestAudioOnlyTask({ apiKey, base64Audio, model, task }) {
  const isTranscriptTask = task === "transcription";

  const prompt = isTranscriptTask
    ? "Die Aufnahme stammt von einem Deutschlernenden und enthält ein " +
      "deutsches Wort, eine Wortfolge oder einen ganzen (auch komplexen) " +
      "deutschen Satz. Konzentriere dich auf die Hauptstimme im " +
      "Vordergrund und versuche so gut es irgendwie geht, das Gehörte " +
      "vollständig auf korrektes, tatsächlich existierendes Deutsch " +
      "(normale deutsche Rechtschreibung, keine erfundenen Wortformen " +
      "oder Tippfehler) abzubilden. Wenn die Aussprache stark akzentuiert " +
      "oder etwas undeutlich ist, darfst du ruhig die wahrscheinlichsten " +
      "deutschen Wörter erraten bzw. sinnvoll ergänzen (auch sehr kurze " +
      "Einsilber). Ignoriere Hintergrundgeräusche, Tippen, Atemlaute und " +
      "leise Hintergrundstimmen. Nur wenn im Vordergrund überhaupt keine " +
      "Sprache zu hören ist, gib einen leeren String zurück. Antworte " +
      "ausschließlich als JSON mit dem Feld heard_text, ohne Erklärung " +
      "und ohne Markdown."
    : "Listen to the foreground voice of a German learner speaking a " +
      "German word or sentence. Write its actually heard pronunciation in " +
      "broad IPA using Standard German pronunciation conventions " +
      "(Hochdeutsch) and genuine Unicode IPA symbols (never ordinary " +
      "spelling). Preserve actual pronunciation errors or non-native " +
      "sounds as heard instead of correcting them to a guessed target " +
      "word, and ignore quiet background voices or noise. If no " +
      "intelligible speech is audible in the foreground, return an empty " +
      "string. Respond solely as JSON with the field ipa, with no " +
      "slashes, explanation, or markdown.";

  const response = await fetch(PRONUNCIATION_ENDPOINT, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
      "Accept": "application/json"
    },
    body: JSON.stringify({
      model,
      stream: false,
      temperature: 0,
      reasoning_effort: "low",
      max_tokens: 1024,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            {
              type: "input_audio",
              input_audio: { data: base64Audio, format: "wav" }
            }
          ]
        }
      ]
    })
  });

  const requestId = response.headers.get("x-request-id");
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${bodyText.slice(0, 700)}`);
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    throw new Error(`Antwort von ${model} war kein JSON: ${bodyText.slice(0, 500)}`);
  }

  let content = data.choices?.[0]?.message?.content;
  if (Array.isArray(content)) {
    content = content
      .filter(part => typeof part?.text === "string")
      .map(part => part.text)
      .join("");
  }

  content = String(content || "").trim();
  const jsonMatch = content.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`Kein JSON in Antwort von ${model}: ${content.slice(0, 500)}`);
  }

  let result;
  try {
    result = JSON.parse(jsonMatch[0]);
  } catch {
    throw new Error(`Ungültiges JSON von ${model}: ${jsonMatch[0].slice(0, 500)}`);
  }

  const field = isTranscriptTask ? "heard_text" : "ipa";
  if (typeof result[field] !== "string") {
    throw new Error(`${model}: Textfeld '${field}' fehlt.`);
  }

  let cost = costFromHeaders(response.headers);
  if (cost === null) cost = costFromObject(data);
  if (cost === null) cost = await lookupNanoCost(apiKey, requestId);

  return {
    task,
    model,
    [isTranscriptTask ? "heardText" : "ipa"]: result[field].trim(),
    requestId,
    cost,
    usage: data.usage || null
  };
}

async function callAudioOnlyTask({ apiKey, wavBlob, task }) {
  const base64Audio = await blobToBase64(wavBlob);

  try {
    return await requestAudioOnlyTask({
      apiKey,
      base64Audio,
      model: PRONUNCIATION_MODEL,
      task
    });
  } catch (primaryError) {
    console.warn(
      `${PRONUNCIATION_MODEL} failed for ${task}; falling back to ` +
      `${PRONUNCIATION_FALLBACK_MODEL}:`,
      primaryError
    );

    try {
      const fallbackResult = await requestAudioOnlyTask({
        apiKey,
        base64Audio,
        model: PRONUNCIATION_FALLBACK_MODEL,
        task
      });

      return {
        ...fallbackResult,
        fallbackFrom: PRONUNCIATION_MODEL
      };
    } catch (fallbackError) {
      throw new Error(
        `${PRONUNCIATION_MODEL}: ${errorText(primaryError)} | ` +
        `${PRONUNCIATION_FALLBACK_MODEL}: ${errorText(fallbackError)}`
      );
    }
  }
}

async function comparePronunciationWithLuna({ apiKey, target, ipa }) {
  const prompt =
    "Prüfe, ob die angegebene IPA-Lautfolge eine gut verständliche und " +
    "akzeptable Aussprache eines Deutschlernenden für das deutsche Zielwort " +
    "oder den Zielsatz darstellt. Du erhältst kein Audio. Bewerte nur die " +
    "Lautfolge, nicht die vermutete Absicht. " +
    "Akzeptiere dabei: (1) reine IPA-Notationsdetails wie fehlende oder " +
    "anders gesetzte Betonungszeichen, Glottisschläge, Aspirationszeichen " +
    "oder Silbengrenzen; (2) übliche deutsche Auslautverhärtung und " +
    "natürliche Verschleifungen in Sätzen; (3) leichten, gut verständlichen " +
    "Fremdakzent, z. B. ein gerolltes Zungenspitzen-R statt Zäpfchen-R. " +
    "Lehne dagegen ab: deutlich falsche Vokale oder Umlaute, klar zu kurze " +
    "oder zu lange betonte Vokale, verwechselte Konsonanten (z. B. beim " +
    "ch-Laut, z oder fehlendem h am Wortanfang) sowie ausgelassene oder " +
    "hinzugefügte Laute, Endungen oder Wörter. " +
    `Zielwort oder Zielsatz: ${JSON.stringify(target)}. ` +
    `Unabhängig rekonstruierte Lautfolge (IPA): ${JSON.stringify(ipa)}. ` +
    "Antworte ausschließlich als JSON mit dem booleschen Feld " +
    "'pronunciation_match' und dem Textfeld 'feedback'. " +
    "Wenn die Aussprache passt, setze feedback auf einen leeren String. " +
    "Wenn sie nicht passt, gib in feedback einen kurzen, konkreten " +
    "Verbesserungshinweis auf Malagasy. Verwende im Hinweis keine " +
    "IPA-Zeichen. Kein Markdown und keine zusätzliche Erklärung.";

  const response = await fetch(PRONUNCIATION_ENDPOINT, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
      "Accept": "application/json"
    },
    body: JSON.stringify({
      model: FEEDBACK_MODEL,
      stream: false,
      temperature: 0,
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }]
    })
  });

  const requestId = response.headers.get("x-request-id");
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${bodyText.slice(0, 700)}`);
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    throw new Error(
      `Antwort von ${FEEDBACK_MODEL} war kein JSON: ${bodyText.slice(0, 500)}`
    );
  }

  let content = data.choices?.[0]?.message?.content;
  if (Array.isArray(content)) {
    content = content
      .filter(part => typeof part?.text === "string")
      .map(part => part.text)
      .join("");
  }

  content = String(content || "").trim();
  const jsonMatch = content.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`Kein JSON in Antwort von ${FEEDBACK_MODEL}: ${content.slice(0, 500)}`);
  }

  let result;
  try {
    result = JSON.parse(jsonMatch[0]);
  } catch {
    throw new Error(
      `Ungültiges JSON von ${FEEDBACK_MODEL}: ${jsonMatch[0].slice(0, 500)}`
    );
  }

  if (typeof result.pronunciation_match !== "boolean") {
    throw new Error(
      `${FEEDBACK_MODEL}: Boolesches Feld 'pronunciation_match' fehlt.`
    );
  }

  let cost = costFromHeaders(response.headers);
  if (cost === null) cost = costFromObject(data);
  if (cost === null) cost = await lookupNanoCost(apiKey, requestId);

  return {
    model: FEEDBACK_MODEL,
    match: result.pronunciation_match,
    feedback: typeof result.feedback === "string" ? result.feedback.trim() : "",
    requestId,
    cost,
    usage: data.usage || null
  };
}

async function blobToBase64(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function buildEvaluationNodes({
  pronunciation,
  recognized,
  finalScore,
  wordAriary = null,
  hasError = false,
  mode,
  feedbackText = null
}) {
  const fragment = document.createDocumentFragment();
  const addLine = (text, className = "evaluation-line") => {
    const div = document.createElement("div");
    div.className = className;
    div.textContent = text;
    fragment.appendChild(div);
  };

  const ipaMatched = Boolean(pronunciation?.match);
  const wordAccepted = Boolean(recognized || ipaMatched);

  if (pronunciation) {
    addLine(
      `Feo re: "${pronunciation.heardText || "(tsy misy)"}" — ` +
      (wordAccepted ? "Voaray tsara ny teny" : "Tsy voaray tsara ny teny")
    );
    if ((recognized !== false || ipaMatched) && pronunciation.ipa) {
      addLine(
        "Fanononana: " +
        (pronunciation.match ? "Ekena" : "Mbola mila fanatsarana")
      );
      addLine(`Feo heno (IPA): ${pronunciation.ipa}`);
    }
  } else if (!hasError) {
    addLine("Tsy nisy feo re.");
  }

  if (finalScore !== null) {
    addLine(`Isa: ${finalScore}`, "score");
  }

  if (mode === "word_check" && finalScore !== null) {
    addLine(
      finalScore === 1
        ? "Afaka tamin'ny fitsapana teny."
        : "Tsy mbola afaka; tohizo ny fanazaran-tena."
    );
  }

  if (mode === "test" && finalScore !== null) {
    addLine(
      wordAriary !== null && wordAriary > 0
        ? `Ity teny ity: +${formatAriary(wordAriary)}`
        : "Ity teny ity: +0 Ariary",
      wordAriary > 0 ? "ariary-earned-line" : "evaluation-line"
    );
  }

  if (feedbackText) {
    const box = document.createElement("div");
    box.className = "feedback-box";

    const title = document.createElement("div");
    title.className = "feedback-title";
    title.textContent = "Torohevitra fanatsarana";

    const body = document.createElement("div");
    body.className = "feedback-text";
    body.textContent = feedbackText;

    box.append(title, body);
    fragment.appendChild(box);
  }

  return fragment;
}

function showEvaluation(params) {
  $("analysis-modal").classList.remove("hidden");
  $("analysis-spinner").classList.add("hidden");

  let title = "Valin'ny fanombanana";
  let statusText = "Vita ny fanombanana.";
  let isError = false;

  if (params.hasError) {
    title = "Olana ara-teknika";
    statusText = "Nisy olana teo am-panombanana. Andramo indray azafady.";
    isError = true;
  } else if (params.mode === "word_check") {
    title = params.finalScore === 1
      ? "Afaka tamin'ny fitsapana teny"
      : "Tsy mbola afaka";
    statusText = params.finalScore === 1
      ? "Tsara! Voasedra ity teny ity."
      : "Mianara kely indray dia andramo indray.";
    isError = params.finalScore !== 1;
  } else if (params.mode === "test") {
    title = params.finalScore > 0 ? "Ekena ny valinteny" : "Tsy voaray ny valinteny";
    statusText = params.wordAriary > 0
      ? `Vola azo: +${formatAriary(params.wordAriary)}`
      : "0 Ariary ho an'ity teny ity.";
    isError = params.finalScore === 0;
  }

  $("analysis-modal-title").textContent = title;
  $("analysis-modal-status").textContent = statusText;
  $("analysis-modal-status").style.color = isError ? "#a12626" : "#236b37";
  $("analysis-modal-result").replaceChildren(buildEvaluationNodes(params));
  $("analysis-modal-close").classList.remove("hidden");
}

function errorText(error) {
  if (!error) return "Olana tsy fantatra";
  return error.message || String(error);
}

async function resetAllTestsByAdmin() {
  if (isBusy || mediaRecorder) return;

  setBusy(true);
  showMessage("Averina amin'ny voalohany ny fitsapana …");

  const { data: userData, error: userError } = await supabaseClient.auth.getUser();
  if (userError || userData?.user?.id !== currentUser?.id) {
    setBusy(false);
    showMessage("Avereno sokafana ny pejy ary midira indray aloha.", true);
    return;
  }

  const { error } = await supabaseClient.rpc("reset_my_tests");

  if (error) {
    console.error("Could not reset tests:", error);
    setBusy(false);
    showMessage("Tsy nahomby ny famerenana.", true);
    return;
  }

  testRunState = null;
  wordCheckArmed = false;

  const lessonId = $("lesson-select").value;
  await loadTotalEarnedAriary();
  await loadLearnerProgress();
  await loadTestEligibility(lessonId);

  setBusy(false);
  renderItem({ keepMessage: true });
  showMessage("Voafafa ny fitsapana rehetra voatahiry.", false);
}

const ADMIN_ACTIONS = {
  "zurück123": resetAllTestsByAdmin
};

$("analysis-modal-close").addEventListener("click", hideAnalysisModal);

$("admin-code-form")?.addEventListener("submit", async event => {
  event.preventDefault();
  if (isBusy || mediaRecorder) return;

  const input = $("admin-code-input");
  const code = input.value.trim();
  input.value = "";
  if (!code) return;

  const action = ADMIN_ACTIONS[code];
  if (!action) {
    showMessage("Diso ny kaody mpitantana.", true);
    return;
  }

  await action();
});

$("login-form").addEventListener("submit", async event => {
  event.preventDefault();
  $("login-message").textContent = "Manamarina ny fidirana …";
  currentApiKey = null;
  clearStoredApiKey();

  let parsed;
  try {
    parsed = parseLoginString($("access-code").value);
  } catch (error) {
    $("login-message").textContent =
      error.message || "Diso ny kaody fidirana.";
    return;
  }

  const { accessCode, apiKey } = parsed;
  const { data, error } = await supabaseClient.auth.signInWithPassword({
    email: `${accessCode}@malagasy.local`,
    password: accessCode
  });

  if (error) {
    console.error(error);
    $("login-message").textContent = "Diso ny kaody fidirana.";
    return;
  }

  currentApiKey = apiKey;
  saveStoredApiKey(data.user.id, apiKey);
  try {
    await enterApp(data.user);
    $("login-message").textContent = "";
  } catch (profileError) {
    console.error(profileError);
    currentApiKey = null;
    clearStoredApiKey();
    await supabaseClient.auth.signOut();
    $("login-message").textContent =
      profileError.message || "Tsy voaray ny kaonty.";
  }
});

$("lesson-select").addEventListener("change", async event => {
  if (testRunState?.active || wordCheckArmed) return;
  await loadItems(event.target.value);
});

$("reveal-button").addEventListener("click", revealTranslation);
$("play-audio-button").addEventListener("click", playTts);
$("play-slow-audio-button")?.addEventListener("click", playSlowTts);

$("record-button").addEventListener("click", () => {
  if (testRunState?.active) {
    startTestRecording();
  } else if (wordCheckArmed) {
    startWordCheckRecording();
  } else {
    startPracticeRecording();
  }
});

$("word-check-button").addEventListener("click", armWordCheck);
$("word-check-cancel-button").addEventListener("click", cancelWordCheck);
$("stop-button").addEventListener("click", stopRecordingManually);
$("test-start-button").addEventListener("click", startLessonTest);

$("test-abandon-button").addEventListener("click", async () => {
  if (!testRunState?.active || isBusy || mediaRecorder) return;
  const confirmed = window.confirm(
    "Hajanona ve ny fitsapana? Ho foana ny vola vonjimaika tamin'ity andrana ity, " +
    "fa mijanona kosa ny vokatra manankery teo aloha."
  );
  if (confirmed) {
    await abandonLessonTest(
      "Najanona ny fitsapana. Foana ny vola vonjimaika."
    );
  }
});

$("repeat-button").addEventListener("click", async () => {
  const item = currentItem();
  if (!item || isBusy || mediaRecorder || wordCheckArmed || testRunState?.active) {
    return;
  }
  await logEvent("item_repeated", item, { index: currentIndex });
  renderItem();
});

$("skip-button").addEventListener("click", async () => {
  if (!items.length || isBusy || mediaRecorder || wordCheckArmed || testRunState?.active) {
    return;
  }
  const item = currentItem();
  if (item) await logEvent("item_skipped", item, { index: currentIndex });
  currentIndex = (currentIndex + 1) % items.length;
  renderItem();
});

$("logout-button").addEventListener("click", async () => {
  currentApiKey = null;
  clearStoredApiKey();
  await supabaseClient.auth.signOut();
  location.reload();
});

async function restoreSession() {
  const { data, error } = await supabaseClient.auth.getSession();
  if (error || !data.session?.user) {
    currentApiKey = null;
    clearStoredApiKey();
    return;
  }

  const storedApiKey = loadStoredApiKey(data.session.user.id);
  if (!storedApiKey) {
    currentApiKey = null;
    clearStoredApiKey();
    await supabaseClient.auth.signOut();
    return;
  }

  currentApiKey = storedApiKey;
  try {
    await enterApp(data.session.user);
  } catch (profileError) {
    console.error(profileError);
    currentApiKey = null;
    clearStoredApiKey();
    await supabaseClient.auth.signOut();
  }
}

restoreSession();
