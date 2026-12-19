// Backend base URL (no trailing slash). Swap to "http://localhost:3000" for local development.
const API_BASE_URL = "https://voice-agent-backend-cxce.onrender.com";
const API_URL = `${API_BASE_URL}/api/chat`;
const GENERATE_FILE_URL = `${API_BASE_URL}/api/generate-file`;
const TTS_URL = `${API_BASE_URL}/api/tts`;
const BRIDGE_URL = "http://127.0.0.1:4100";

const STORAGE_KEY = "voice_assistant_history_v1";
const TTS_PREF_KEY = "voice_assistant_tts_enabled_v1";
const BRIDGE_TOKEN_KEY = "bridgeToken";
const CONFIRM_ACTIONS_KEY = "confirmLocalActions";
const VOICE_GENDER_KEY = "voiceGender";
const SAFE_WORKSPACE_LABEL = "D:\\voice-agent\\workspace";
const CLIENT_TIMEOUT_MS = 35_000;
const GENERATE_FILE_TIMEOUT_MS = 20_000;
const BRIDGE_TIMEOUT_MS = 5_000;
const BANGLA_REGEX = /[\u0980-\u09FF]/;

const SpeechRecognition =
  window.SpeechRecognition || window.webkitSpeechRecognition;

const chatContainer = document.getElementById("chatContainer");
const messagesEl = document.getElementById("messages");
const emptyStateEl = document.getElementById("emptyState");
const statusTextEl = document.getElementById("statusText");
const interimBannerEl = document.getElementById("interimBanner");
const noticeBannerEl = document.getElementById("noticeBanner");
const micBtn = document.getElementById("micBtn");
const chatForm = document.getElementById("chatForm");
const messageInput = document.getElementById("messageInput");
const sendBtn = document.getElementById("sendBtn");
const clearBtn = document.getElementById("clearBtn");
const ttsToggleBtn = document.getElementById("ttsToggleBtn");
const ttsOnIcon = document.getElementById("ttsOnIcon");
const ttsOffIcon = document.getElementById("ttsOffIcon");
const bridgeSettingsBtn = document.getElementById("bridgeSettingsBtn");
const bridgePanel = document.getElementById("bridgePanel");
const bridgeTokenForm = document.getElementById("bridgeTokenForm");
const bridgeTokenInput = document.getElementById("bridgeTokenInput");
const bridgeClearBtn = document.getElementById("bridgeClearBtn");
const bridgeTokenStatus = document.getElementById("bridgeTokenStatus");
const confirmActionsToggle = document.getElementById("confirmActionsToggle");
const voiceGenderSelect = document.getElementById("voiceGenderSelect");
const permissionModal = document.getElementById("permissionModal");
const permActionEl = document.getElementById("permAction");
const permTargetEl = document.getElementById("permTarget");
const permEndpointEl = document.getElementById("permEndpoint");
const permPreviewRow = document.getElementById("permPreviewRow");
const permPreviewLabel = document.getElementById("permPreviewLabel");
const permPreviewEl = document.getElementById("permPreview");
const permCancelBtn = document.getElementById("permCancelBtn");
const permAllowBtn = document.getElementById("permAllowBtn");

let history = loadHistory();
let ttsEnabled = loadTtsPreference();
let confirmLocalActions = loadConfirmPreference();
let voiceGender = loadVoiceGenderPreference();
let recognition = null;
let isListening = false;
let isSending = false;
let typingBubbleEl = null;
let requestQueue = [];
let sessionId = 0;
let objectUrls = [];
let pendingPermissionResolver = null;
let currentAudio = null;

init();

function init() {
  updateTtsUI();
  initBridgeSettingsUI();
  renderAllMessages();
  setupSpeechRecognition();
  bindEvents();
}

function getBridgeToken() {
  try {
    return (localStorage.getItem(BRIDGE_TOKEN_KEY) || "").trim();
  } catch {
    return "";
  }
}

function loadConfirmPreference() {
  try {
    const raw = localStorage.getItem(CONFIRM_ACTIONS_KEY);
    return raw === null ? true : JSON.parse(raw) !== false;
  } catch {
    return true;
  }
}

function loadVoiceGenderPreference() {
  try {
    const raw = localStorage.getItem(VOICE_GENDER_KEY);
    return raw === "female" ? "female" : "male";
  } catch {
    return "male";
  }
}

function initBridgeSettingsUI() {
  const saved = getBridgeToken();
  bridgeTokenInput.value = saved;
  updateBridgeTokenStatus(Boolean(saved));
  if (confirmActionsToggle) {
    confirmActionsToggle.checked = confirmLocalActions;
  }
  if (voiceGenderSelect) {
    voiceGenderSelect.value = voiceGender;
  }
}

function resolvePermissionModal(allowed) {
  permissionModal.classList.add("hidden");
  const resolver = pendingPermissionResolver;
  pendingPermissionResolver = null;
  if (resolver) {
    resolver(allowed);
  }
}

function requestBridgePermission({
  actionLabel,
  target,
  endpoint,
  previewLabel = "Preview",
  previewText = "",
}) {
  if (!confirmLocalActions) {
    return Promise.resolve(true);
  }

  // Cancel any stale open modal before showing a new one.
  if (pendingPermissionResolver) {
    resolvePermissionModal(false);
  }

  permActionEl.textContent = actionLabel;
  permTargetEl.textContent = target;
  permEndpointEl.textContent = endpoint;

  if (previewText) {
    permPreviewLabel.textContent = previewLabel;
    permPreviewEl.textContent =
      previewText.length > 360 ? `${previewText.slice(0, 360)}…` : previewText;
    permPreviewRow.classList.remove("hidden");
  } else {
    permPreviewEl.textContent = "";
    permPreviewRow.classList.add("hidden");
  }

  permissionModal.classList.remove("hidden");
  permCancelBtn.focus();

  return new Promise((resolve) => {
    pendingPermissionResolver = resolve;
  });
}

function formatBytes(bytes) {
  if (typeof bytes !== "number" || Number.isNaN(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function describeBridgeAction(action) {
  if (action.type === "open_app") {
    return {
      actionLabel: "Open app",
      target: action.app,
      endpoint: "POST /open-app",
    };
  }
  if (action.type === "write_file") {
    return {
      actionLabel: "Write file",
      target: `${SAFE_WORKSPACE_LABEL}\\${action.filename}`,
      endpoint: "POST /write-file",
      previewLabel: "Content preview",
      previewText: action.content || "",
    };
  }
  if (action.type === "open_file") {
    return {
      actionLabel: "Open file",
      target: `${SAFE_WORKSPACE_LABEL}\\${action.filename}`,
      endpoint: "POST /open-file",
    };
  }
  if (action.type === "list_files") {
    return {
      actionLabel: "List workspace files",
      target: SAFE_WORKSPACE_LABEL,
      endpoint: "GET /files",
    };
  }
  return null;
}

function updateBridgeTokenStatus(isConfigured) {
  bridgeTokenStatus.textContent = isConfigured ? "Saved on device" : "Not set";
  bridgeTokenStatus.classList.toggle("configured", isConfigured);
}

function bindEvents() {
  micBtn.addEventListener("click", handleMicToggle);

  chatForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = messageInput.value.trim();
    if (!text) return;
    messageInput.value = "";
    sendMessage(text);
  });

  clearBtn.addEventListener("click", () => {
    sessionId += 1;
    requestQueue = [];
    if (pendingPermissionResolver) {
      resolvePermissionModal(false);
    }
    revokeAllObjectUrls();
    stopSpeaking();
    stopListening();
    hideTypingIndicator();
    history = [];
    saveHistory();
    renderAllMessages();
    hideNotice();
    sendBtn.disabled = false;
    if (recognition) micBtn.disabled = false;
    setStatus("Ready");
  });

  ttsToggleBtn.addEventListener("click", () => {
    ttsEnabled = !ttsEnabled;
    localStorage.setItem(TTS_PREF_KEY, JSON.stringify(ttsEnabled));
    if (!ttsEnabled) {
      stopSpeaking();
    }
    updateTtsUI();
  });

  bridgeSettingsBtn.addEventListener("click", () => {
    const isHidden = bridgePanel.classList.toggle("hidden");
    bridgeSettingsBtn.setAttribute("aria-expanded", String(!isHidden));
    if (!isHidden) {
      bridgeTokenInput.focus();
    }
  });

  bridgeTokenForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const token = bridgeTokenInput.value.trim();
    try {
      if (token) {
        localStorage.setItem(BRIDGE_TOKEN_KEY, token);
      } else {
        localStorage.removeItem(BRIDGE_TOKEN_KEY);
      }
      updateBridgeTokenStatus(Boolean(token));
      bridgePanel.classList.add("hidden");
      bridgeSettingsBtn.setAttribute("aria-expanded", "false");
    } catch {
      showNotice("Could not save bridge token to local storage.");
    }
  });

  bridgeClearBtn.addEventListener("click", () => {
    bridgeTokenInput.value = "";
    try {
      localStorage.removeItem(BRIDGE_TOKEN_KEY);
    } catch {
      // Ignore storage removal errors.
    }
    updateBridgeTokenStatus(false);
  });

  if (voiceGenderSelect) {
    voiceGenderSelect.addEventListener("change", () => {
      voiceGender = voiceGenderSelect.value === "female" ? "female" : "male";
      try {
        localStorage.setItem(VOICE_GENDER_KEY, voiceGender);
      } catch {
        // Ignore storage errors.
      }
    });
  }

  if (confirmActionsToggle) {
    confirmActionsToggle.addEventListener("change", () => {
      confirmLocalActions = confirmActionsToggle.checked;
      try {
        localStorage.setItem(
          CONFIRM_ACTIONS_KEY,
          JSON.stringify(confirmLocalActions)
        );
      } catch {
        // Ignore storage errors.
      }
    });
  }

  permAllowBtn.addEventListener("click", () => resolvePermissionModal(true));
  permCancelBtn.addEventListener("click", () => resolvePermissionModal(false));

  permissionModal.addEventListener("click", (event) => {
    if (event.target === permissionModal) {
      resolvePermissionModal(false);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && pendingPermissionResolver) {
      resolvePermissionModal(false);
    }
  });

  emptyStateEl.addEventListener("click", (event) => {
    const chip = event.target.closest(".suggestion-chip");
    if (!chip) return;
    const prompt = chip.dataset.prompt;
    if (prompt) {
      sendMessage(prompt);
    }
  });
}

function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(history));
  } catch {
    showNotice("Could not save chat history to local storage.");
  }
}

function loadTtsPreference() {
  try {
    const raw = localStorage.getItem(TTS_PREF_KEY);
    return raw === null ? true : JSON.parse(raw) !== false;
  } catch {
    return true;
  }
}

function updateTtsUI() {
  ttsToggleBtn.setAttribute("aria-pressed", String(ttsEnabled));
  ttsToggleBtn.title = ttsEnabled ? "Spoken replies on" : "Spoken replies muted";
  ttsOnIcon.classList.toggle("hidden", !ttsEnabled);
  ttsOffIcon.classList.toggle("hidden", ttsEnabled);
}

function setStatus(label, mode = "idle") {
  statusTextEl.textContent = label;
  statusTextEl.className = "status-text";
  if (mode !== "idle") {
    statusTextEl.classList.add(mode);
  }
}

function showNotice(message) {
  noticeBannerEl.textContent = message;
  noticeBannerEl.classList.remove("hidden");
}

function hideNotice() {
  noticeBannerEl.textContent = "";
  noticeBannerEl.classList.add("hidden");
}

function showInterim(text) {
  interimBannerEl.textContent = text;
  interimBannerEl.classList.remove("hidden");
}

function hideInterim() {
  interimBannerEl.textContent = "";
  interimBannerEl.classList.add("hidden");
}

function setupSpeechRecognition() {
  if (!SpeechRecognition) {
    micBtn.disabled = true;
    micBtn.setAttribute("aria-label", "Voice input not supported in this browser");
    showNotice(
      "Voice input isn't supported in this browser. Try Chrome, Edge, or Safari, or use the text box below."
    );
    return;
  }

  recognition = new SpeechRecognition();
  recognition.lang = navigator.language || "en-US";
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.maxAlternatives = 1;

  let finalTranscript = "";

  recognition.onstart = () => {
    isListening = true;
    finalTranscript = "";
    hideNotice();
    stopSpeaking();
    micBtn.classList.add("listening");
    micBtn.setAttribute("aria-pressed", "true");
    micBtn.setAttribute("aria-label", "Stop voice input");
    setStatus("Listening...", "listening");
  };

  recognition.onresult = (event) => {
    let interim = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      if (result.isFinal) {
        finalTranscript += result[0].transcript;
      } else {
        interim += result[0].transcript;
      }
    }

    const preview = (finalTranscript + interim).trim();
    if (preview) {
      showInterim(preview);
    }
  };

  recognition.onerror = (event) => {
    if (event.error === "no-speech") {
      showNotice("I didn't hear anything. Tap the mic and try again.");
    } else if (event.error === "not-allowed" || event.error === "service-not-allowed") {
      showNotice("Microphone access was blocked. Allow microphone permission to use voice.");
    } else if (event.error !== "aborted") {
      showNotice(`Voice input error: ${event.error}`);
    }
  };

  recognition.onend = () => {
    isListening = false;
    micBtn.classList.remove("listening");
    micBtn.setAttribute("aria-pressed", "false");
    micBtn.setAttribute("aria-label", "Start voice input");
    hideInterim();

    const text = finalTranscript.trim();
    finalTranscript = "";

    if (text) {
      sendMessage(text);
    } else if (!isSending) {
      setStatus("Ready");
    }
  };
}

function handleMicToggle() {
  if (!recognition) return;
  if (isSending) return;

  if (isListening) {
    stopListening();
  } else {
    try {
      stopSpeaking();
      recognition.start();
    } catch {
      showNotice("Could not start microphone. Please try again.");
    }
  }
}

function stopListening() {
  if (recognition && isListening) {
    try {
      recognition.stop();
    } catch {
      // Ignore stop errors if recognition already ended.
    }
  }
}

function renderAllMessages() {
  messagesEl.innerHTML = "";
  emptyStateEl.classList.toggle("hidden", history.length > 0);
  history.forEach((msg) => appendMessageElement(msg));
  scrollToBottom();
}

function appendMessageElement(msg) {
  emptyStateEl.classList.add("hidden");

  const row = document.createElement("div");
  const isError = msg.role === "error";
  const isNote = msg.role === "note";
  const roleClass =
    msg.role === "user"
      ? "user"
      : isError
      ? "assistant error"
      : isNote
      ? "assistant note"
      : "assistant";
  row.className = `message-row ${roleClass}`;

  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (isError) {
    bubble.setAttribute("role", "alert");
  }
  bubble.textContent = msg.content;
  row.appendChild(bubble);

  const meta = document.createElement("div");
  meta.className = "message-meta";

  if (msg.timestamp) {
    const time = document.createElement("span");
    time.textContent = formatTime(msg.timestamp);
    meta.appendChild(time);
  }

  if (
    msg.role === "assistant" &&
    ("speechSynthesis" in window || BANGLA_REGEX.test(msg.content))
  ) {
    const replayBtn = document.createElement("button");
    replayBtn.type = "button";
    replayBtn.className = "replay-btn";
    replayBtn.textContent = "Play";
    replayBtn.setAttribute("aria-label", "Read reply aloud");
    replayBtn.addEventListener("click", () => speak(msg.content));
    meta.appendChild(replayBtn);
  }

  row.appendChild(meta);
  // Keep any active typing indicator at the bottom of the chat list.
  if (typingBubbleEl && typingBubbleEl.parentNode === messagesEl) {
    messagesEl.insertBefore(row, typingBubbleEl);
  } else {
    messagesEl.appendChild(row);
  }
  scrollToBottom();
  return bubble;
}

function revokeAllObjectUrls() {
  objectUrls.forEach((url) => URL.revokeObjectURL(url));
  objectUrls = [];
}

function appendDownloadCard(bubbleEl, { url, filename, format }) {
  if (!bubbleEl) return;

  const card = document.createElement("div");
  card.className = "download-card";

  const info = document.createElement("div");
  info.className = "download-card-info";

  const badge = document.createElement("span");
  badge.className = "file-badge";
  badge.textContent = (format || "file").toUpperCase();

  const nameEl = document.createElement("span");
  nameEl.className = "download-filename";
  nameEl.textContent = filename;
  nameEl.title = filename;

  info.appendChild(badge);
  info.appendChild(nameEl);

  const link = document.createElement("a");
  link.className = "download-btn";
  link.href = url;
  link.download = filename;
  link.textContent = "Download";

  card.appendChild(info);
  card.appendChild(link);
  bubbleEl.appendChild(card);
  scrollToBottom();
}

function showTypingIndicator() {
  if (typingBubbleEl) return;
  const row = document.createElement("div");
  row.className = "message-row assistant";
  const bubble = document.createElement("div");
  bubble.className = "bubble typing-indicator";
  bubble.setAttribute("aria-label", "Assistant is thinking");
  bubble.innerHTML = "<span></span><span></span><span></span>";
  row.appendChild(bubble);
  typingBubbleEl = row;
  messagesEl.appendChild(row);
  scrollToBottom();
}

function hideTypingIndicator() {
  if (typingBubbleEl) {
    typingBubbleEl.remove();
    typingBubbleEl = null;
  }
}

function scrollToBottom() {
  chatContainer.scrollTop = chatContainer.scrollHeight;
}

function formatTime(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function sendMessage(text) {
  const trimmed = text.trim();
  if (!trimmed) return;

  hideNotice();
  stopSpeaking();

  const userMsg = {
    role: "user",
    content: trimmed,
    timestamp: new Date().toISOString(),
  };

  history.push(userMsg);
  saveHistory();
  appendMessageElement(userMsg);

  // Queue rapid messages so none are silently dropped or cancel earlier turns.
  requestQueue.push({ message: trimmed, activeSessionId: sessionId, userMsg });
  processQueue();
}

async function processQueue() {
  if (isSending || requestQueue.length === 0) return;

  isSending = true;
  if (recognition) micBtn.disabled = true;

  try {
    while (requestQueue.length > 0) {
      const { message, activeSessionId, userMsg } = requestQueue.shift();
      if (activeSessionId !== sessionId) continue;

      const userIndex = history.indexOf(userMsg);
      const historySlice = userIndex >= 0 ? history.slice(0, userIndex) : history;
      const priorHistory = historySlice
        .filter((entry) => entry.role === "user" || entry.role === "assistant")
        .slice(-6)
        .map(({ role, content }) => ({ role, content }));

      setStatus("Thinking...", "thinking");
      showTypingIndicator();

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);

      try {
        const response = await fetch(API_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message,
            history: priorHistory,
          }),
          signal: controller.signal,
        });

        const data = await response.json().catch(() => ({}));

        if (activeSessionId !== sessionId) continue;

        if (!response.ok) {
          throw new Error(data.error || `Request failed (${response.status})`);
        }

        const replyText = (data.reply || "").trim();
        if (!replyText) {
          throw new Error("Received an empty reply from the assistant.");
        }

        const assistantMsg = {
          role: "assistant",
          content: replyText,
          timestamp: new Date().toISOString(),
        };

        hideTypingIndicator();
        history.push(assistantMsg);
        saveHistory();
        const assistantBubbleEl = appendMessageElement(assistantMsg);

        if (ttsEnabled && requestQueue.length === 0) {
          speak(replyText);
        }

        if (data.action && typeof data.action === "object") {
          if (data.action.type === "generate_file") {
            await handleGenerateFileAction(
              data.action,
              assistantBubbleEl,
              activeSessionId
            );
          } else {
            await executeBridgeAction(data.action, activeSessionId);
          }
        }
      } catch (err) {
        if (activeSessionId !== sessionId) continue;

        hideTypingIndicator();
        const isAbort = err?.name === "AbortError";
        const errorText = isAbort
          ? "Request timed out. Please try sending your message again."
          : err?.message || "Could not reach the backend server.";

        showNotice(errorText);
        appendMessageElement({
          role: "error",
          content: errorText,
          timestamp: new Date().toISOString(),
        });
      } finally {
        clearTimeout(timeoutId);
      }
    }
  } finally {
    hideTypingIndicator();
    isSending = false;
    sendBtn.disabled = false;
    if (recognition) micBtn.disabled = false;
    if (!isListening && !(window.speechSynthesis && window.speechSynthesis.speaking)) {
      setStatus("Ready");
    }
  }
}

async function handleGenerateFileAction(
  action,
  assistantBubbleEl,
  activeSessionId
) {
  const pendingEl = document.createElement("div");
  pendingEl.className = "download-card";
  pendingEl.textContent = `Preparing ${String(action.format || "file").toUpperCase()}...`;
  if (assistantBubbleEl) {
    assistantBubbleEl.appendChild(pendingEl);
    scrollToBottom();
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    GENERATE_FILE_TIMEOUT_MS
  );

  try {
    const response = await fetch(GENERATE_FILE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        format: action.format,
        filename: action.filename,
        title: action.title,
        content: action.content,
      }),
      signal: controller.signal,
    });

    if (activeSessionId !== sessionId) return;

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(
        errData.error || `File generation failed (${response.status}).`
      );
    }

    const blob = await response.blob();
    if (activeSessionId !== sessionId) return;

    const url = URL.createObjectURL(blob);
    objectUrls.push(url);

    let downloadName = action.filename || `document.${action.format || "txt"}`;
    const disposition = response.headers.get("Content-Disposition") || "";
    const match = disposition.match(/filename="([^"]+)"/i);
    if (match && match[1]) {
      downloadName = match[1];
    }

    pendingEl.remove();
    appendDownloadCard(assistantBubbleEl, {
      url,
      filename: downloadName,
      format: action.format,
    });

    if (action.openAfterSave) {
      await saveAndOpenViaBridge(blob, downloadName, activeSessionId);
    }
  } catch (err) {
    pendingEl.remove();
    if (activeSessionId !== sessionId) return;
    const isAbort = err?.name === "AbortError";
    const errorText = isAbort
      ? "File generation timed out. Please try again."
      : err?.message || "Failed to generate downloadable file.";
    appendMessageElement({
      role: "error",
      content: errorText,
      timestamp: new Date().toISOString(),
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error("Failed to encode file as base64."));
    reader.readAsDataURL(blob);
  });
}

async function saveAndOpenViaBridge(blob, filename, activeSessionId) {
  const token = getBridgeToken();
  if (!token) {
    appendMessageElement({
      role: "note",
      content:
        "Download is ready. Add your Local Bridge Token in Settings to save and open it on your laptop.",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const sizeLabel = formatBytes(blob?.size);
  const allowed = await requestBridgePermission({
    actionLabel: "Save & open generated file",
    target: `${SAFE_WORKSPACE_LABEL}\\${filename}`,
    endpoint: "POST /save-base64 → POST /open-file",
    previewLabel: "File details",
    previewText: sizeLabel ? `Generated file (${sizeLabel})` : "",
  });

  if (activeSessionId !== sessionId) return;
  if (!allowed) {
    appendMessageElement({
      role: "note",
      content: "Action cancelled.",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), BRIDGE_TIMEOUT_MS);

  try {
    const contentBase64 = await blobToBase64(blob);
    if (activeSessionId !== sessionId) return;

    const saveResp = await fetch(`${BRIDGE_URL}/save-base64`, {
      method: "POST",
      headers: {
        "X-Bridge-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ filename, contentBase64 }),
      signal: controller.signal,
    });

    const saveResult = await saveResp.json().catch(() => ({}));
    if (activeSessionId !== sessionId) return;

    if (!saveResp.ok) {
      const msg =
        saveResp.status === 401
          ? "Local bridge rejected the token (401). Check your Bridge Token in Settings."
          : saveResult.error || `Failed to save file on bridge (${saveResp.status}).`;
      appendMessageElement({
        role: "note",
        content: msg,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const savedFilename = saveResult.file || filename;

    const openResp = await fetch(`${BRIDGE_URL}/open-file`, {
      method: "POST",
      headers: {
        "X-Bridge-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ filename: savedFilename }),
      signal: controller.signal,
    });

    const openResult = await openResp.json().catch(() => ({}));
    if (activeSessionId !== sessionId) return;

    if (!openResp.ok) {
      appendMessageElement({
        role: "note",
        content:
          openResult.error ||
          `Saved ${savedFilename}, but failed to open it (${openResp.status}).`,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    appendMessageElement({
      role: "note",
      content: `Saved & opened ${openResult.file || savedFilename}.`,
      timestamp: new Date().toISOString(),
    });
  } catch {
    if (activeSessionId !== sessionId) return;
    appendMessageElement({
      role: "note",
      content: "Local bridge is offline on this device. Use the Download button above.",
      timestamp: new Date().toISOString(),
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function executeBridgeAction(action, activeSessionId) {
  const details = describeBridgeAction(action);
  if (!details) return;

  const token = getBridgeToken();
  if (!token) {
    appendMessageElement({
      role: "note",
      content: "Local bridge token is not set on this device. Open Settings to add it.",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const allowed = await requestBridgePermission(details);
  if (activeSessionId !== sessionId) return;
  if (!allowed) {
    appendMessageElement({
      role: "note",
      content: "Action cancelled.",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const headers = {
    "X-Bridge-Token": token,
    "Content-Type": "application/json",
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), BRIDGE_TIMEOUT_MS);

  try {
    let response;
    if (action.type === "open_app") {
      response = await fetch(`${BRIDGE_URL}/open-app`, {
        method: "POST",
        headers,
        body: JSON.stringify({ app: action.app }),
        signal: controller.signal,
      });
    } else if (action.type === "write_file") {
      response = await fetch(`${BRIDGE_URL}/write-file`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          filename: action.filename,
          content: action.content,
        }),
        signal: controller.signal,
      });
    } else if (action.type === "list_files") {
      response = await fetch(`${BRIDGE_URL}/files`, {
        method: "GET",
        headers: { "X-Bridge-Token": token },
        signal: controller.signal,
      });
    } else if (action.type === "open_file") {
      response = await fetch(`${BRIDGE_URL}/open-file`, {
        method: "POST",
        headers,
        body: JSON.stringify({ filename: action.filename }),
        signal: controller.signal,
      });
    } else {
      return;
    }

    const result = await response.json().catch(() => ({}));
    if (activeSessionId !== sessionId) return;

    if (!response.ok) {
      const msg =
        response.status === 401
          ? "Local bridge rejected the token (401). Check your Bridge Token in Settings."
          : result.error || `Local bridge error (${response.status}).`;
      appendMessageElement({
        role: "note",
        content: msg,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (action.type === "open_app") {
      appendMessageElement({
        role: "note",
        content: `Opened ${result.app || action.app}.`,
        timestamp: new Date().toISOString(),
      });
    } else if (action.type === "write_file") {
      appendMessageElement({
        role: "note",
        content: `Saved ${result.file || action.filename} in workspace.`,
        timestamp: new Date().toISOString(),
      });
    } else if (action.type === "open_file") {
      appendMessageElement({
        role: "note",
        content: `Opened ${result.file || action.filename}.`,
        timestamp: new Date().toISOString(),
      });
    } else if (action.type === "list_files") {
      const entries = Array.isArray(result.files) ? result.files : [];
      const listing =
        entries.length === 0
          ? "Your workspace folder is empty."
          : "Workspace files:\n" +
            entries
              .map((entry) =>
                entry.type === "directory" ? `${entry.name}/` : entry.name
              )
              .join("\n");

      const listMsg = {
        role: "assistant",
        content: listing,
        timestamp: new Date().toISOString(),
      };
      history.push(listMsg);
      saveHistory();
      appendMessageElement(listMsg);
    }
  } catch {
    if (activeSessionId !== sessionId) return;
    appendMessageElement({
      role: "note",
      content: "Local bridge is offline on this device.",
      timestamp: new Date().toISOString(),
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

function findBengaliVoice() {
  if (!("speechSynthesis" in window)) return null;
  const voices = window.speechSynthesis.getVoices();
  const normalizeLang = (lang = "") => lang.replace("_", "-").toLowerCase();
  return (
    voices.find((v) => normalizeLang(v.lang) === "bn-bd") ||
    voices.find((v) => normalizeLang(v.lang) === "bn-in") ||
    voices.find((v) => normalizeLang(v.lang).startsWith("bn")) ||
    null
  );
}

function playBackendTts(text, lang = "bn") {
  const url = `${TTS_URL}?lang=${encodeURIComponent(lang)}&voice=${encodeURIComponent(voiceGender)}&text=${encodeURIComponent(text)}`;
  const audio = new Audio(url);
  currentAudio = audio;

  audio.addEventListener("playing", () => {
    if (currentAudio === audio) {
      setStatus("Speaking...", "speaking");
    }
  });

  const cleanup = () => {
    if (currentAudio === audio) {
      currentAudio = null;
      if (!isListening && !isSending) setStatus("Ready");
    }
  };

  audio.addEventListener("ended", cleanup);
  audio.addEventListener("error", cleanup);

  audio.play().catch(() => {
    cleanup();
  });
}

function speak(text) {
  stopSpeaking();

  const hasBangla = BANGLA_REGEX.test(text);
  const bnVoice = hasBangla ? findBengaliVoice() : null;

  if (hasBangla && !bnVoice) {
    playBackendTts(text, "bn");
    return;
  }

  if (!("speechSynthesis" in window)) return;

  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = hasBangla ? "bn-BD" : "en-US";
  utterance.rate = 1;
  utterance.pitch = 1;

  const voices = window.speechSynthesis.getVoices();
  const normalizeLang = (lang = "") => lang.replace("_", "-").toLowerCase();

  let preferredVoice = bnVoice;
  if (!hasBangla) {
    preferredVoice =
      voices.find((v) => normalizeLang(v.lang) === "en-us" && v.localService) ||
      voices.find((v) => normalizeLang(v.lang).startsWith("en") && v.localService) ||
      voices.find((v) => normalizeLang(v.lang).startsWith("en"));
  }

  if (preferredVoice) {
    utterance.voice = preferredVoice;
  }

  utterance.onstart = () => setStatus("Speaking...", "speaking");
  utterance.onend = () => {
    if (!isListening && !isSending) setStatus("Ready");
  };
  utterance.onerror = () => {
    if (!isListening && !isSending) setStatus("Ready");
  };

  window.speechSynthesis.speak(utterance);
}

function stopSpeaking() {
  if ("speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
  if (currentAudio) {
    const audio = currentAudio;
    currentAudio = null;
    try {
      audio.pause();
      audio.currentTime = 0;
      audio.removeAttribute("src");
      audio.load();
    } catch {
      // Ignore audio cleanup errors.
    }
  }
}
