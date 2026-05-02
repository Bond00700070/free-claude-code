// Free Claude Code chat UI.
//
// Calls the same FastAPI proxy that serves Claude Code:
//   - GET  /v1/models  to populate the model picker
//   - POST /v1/messages with stream=true and parses Anthropic SSE deltas
//
// No build step, no framework. Vanilla ES modules.

const STORAGE_KEYS = {
  apiKey: "fcc.apiKey",
  model: "fcc.model",
  systemPrompt: "fcc.systemPrompt",
  maxTokens: "fcc.maxTokens",
  temperature: "fcc.temperature",
};

const els = {
  status: document.getElementById("status"),
  sidebar: document.getElementById("sidebar"),
  toggleSidebar: document.getElementById("toggle-sidebar"),
  newChat: document.getElementById("new-chat"),
  modelSelect: document.getElementById("model-select"),
  apiKey: document.getElementById("api-key"),
  systemPrompt: document.getElementById("system-prompt"),
  maxTokens: document.getElementById("max-tokens"),
  temperature: document.getElementById("temperature"),
  messages: document.getElementById("messages"),
  composer: document.getElementById("composer"),
  prompt: document.getElementById("prompt"),
  send: document.getElementById("send"),
  stop: document.getElementById("stop"),
  activeModel: document.getElementById("active-model"),
};

/** @type {{role: "user"|"assistant", content: string}[]} */
let conversation = [];
/** @type {AbortController|null} */
let activeController = null;

// --- persistence ----------------------------------------------------------
function restoreSettings() {
  els.apiKey.value = localStorage.getItem(STORAGE_KEYS.apiKey) ?? "";
  els.systemPrompt.value =
    localStorage.getItem(STORAGE_KEYS.systemPrompt) ?? "";
  els.maxTokens.value = localStorage.getItem(STORAGE_KEYS.maxTokens) ?? "4096";
  els.temperature.value =
    localStorage.getItem(STORAGE_KEYS.temperature) ?? "0.7";
}

function persistSetting(key, value) {
  if (value === "" || value == null) {
    localStorage.removeItem(key);
  } else {
    localStorage.setItem(key, String(value));
  }
}

// --- helpers --------------------------------------------------------------
function setStatus(text, isError = false) {
  els.status.textContent = text;
  els.status.classList.toggle("error", isError);
}

function clearEmptyState() {
  const empty = els.messages.querySelector(".empty-state");
  if (empty) empty.remove();
}

function authHeaders() {
  const headers = { "Content-Type": "application/json" };
  const key = els.apiKey.value.trim();
  if (key) headers["x-api-key"] = key;
  return headers;
}

function autosizeTextarea(ta) {
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 14 * 16) + "px";
}

function appendMessage(role, text = "") {
  clearEmptyState();
  const wrap = document.createElement("article");
  wrap.className = `message ${role}`;
  const label = document.createElement("div");
  label.className = "role";
  label.textContent = role === "user" ? "You" : "Assistant";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  wrap.append(label, bubble);
  els.messages.append(wrap);
  els.messages.scrollTop = els.messages.scrollHeight;
  return bubble;
}

function appendErrorBubble(message) {
  clearEmptyState();
  const wrap = document.createElement("article");
  wrap.className = "message assistant";
  const label = document.createElement("div");
  label.className = "role";
  label.textContent = "Error";
  const bubble = document.createElement("div");
  bubble.className = "bubble error";
  bubble.textContent = message;
  wrap.append(label, bubble);
  els.messages.append(wrap);
  els.messages.scrollTop = els.messages.scrollHeight;
}

function setSending(isSending) {
  els.send.disabled = isSending;
  els.stop.hidden = !isSending;
  els.prompt.disabled = isSending;
}

// --- /v1/models -----------------------------------------------------------
async function loadModels() {
  setStatus("loading models…");
  try {
    const resp = await fetch("/v1/models", { headers: authHeaders() });
    if (resp.status === 401) {
      setStatus("API key required (set it in the sidebar)", true);
      return;
    }
    if (!resp.ok) {
      setStatus(`models error: ${resp.status}`, true);
      return;
    }
    const data = await resp.json();
    const models = Array.isArray(data?.data) ? data.data : [];
    if (!models.length) {
      setStatus("no models advertised by proxy", true);
      return;
    }
    const previous =
      localStorage.getItem(STORAGE_KEYS.model) ?? els.modelSelect.value;
    els.modelSelect.replaceChildren();
    for (const model of models) {
      const option = document.createElement("option");
      option.value = model.id;
      option.textContent = model.display_name || model.id;
      els.modelSelect.append(option);
    }
    if (previous && models.some((m) => m.id === previous)) {
      els.modelSelect.value = previous;
    }
    updateActiveModelLabel();
    setStatus(`ready · ${models.length} model${models.length === 1 ? "" : "s"}`);
  } catch (err) {
    console.error(err);
    setStatus(`network error: ${err.message ?? err}`, true);
  }
}

function updateActiveModelLabel() {
  els.activeModel.textContent = els.modelSelect.value || "no model selected";
}

// --- SSE streaming --------------------------------------------------------
function parseSseEvent(raw) {
  const lines = raw.split("\n");
  let event = "message";
  const dataLines = [];
  for (const line of lines) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (!dataLines.length) return null;
  const data = dataLines.join("\n");
  if (data === "[DONE]") return { event, payload: null, done: true };
  try {
    return { event, payload: JSON.parse(data), done: false };
  } catch (err) {
    console.warn("sse parse error", err, data);
    return null;
  }
}

async function streamMessage({ payload, signal }) {
  const resp = await fetch("/v1/messages", {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload),
    signal,
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(
      `HTTP ${resp.status}${text ? `: ${text.slice(0, 400)}` : ""}`,
    );
  }
  if (!resp.body) {
    throw new Error("Empty response body");
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let bubble = null;
  let assistantText = "";
  const blockTypes = new Map();

  const ensureBubble = () => {
    if (!bubble) {
      bubble = appendMessage("assistant", "");
      bubble.classList.add("streaming");
    }
    return bubble;
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (!raw.trim()) continue;
      const parsed = parseSseEvent(raw);
      if (!parsed || !parsed.payload) continue;
      const { event, payload: data } = parsed;
      if (event === "content_block_start") {
        const block = data?.content_block;
        if (block?.type) blockTypes.set(data.index, block.type);
        continue;
      }
      if (event === "content_block_delta") {
        const blockType = blockTypes.get(data.index);
        const delta = data?.delta ?? {};
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          assistantText += delta.text;
          ensureBubble().textContent = assistantText;
          els.messages.scrollTop = els.messages.scrollHeight;
        } else if (
          delta.type === "thinking_delta" &&
          typeof delta.thinking === "string"
        ) {
          // Skip rendering thinking text inline; keep the visible bubble for
          // the final answer only. We still consume the event so the parser
          // stays in sync.
          void blockType;
        }
        continue;
      }
      if (event === "message_stop") {
        break;
      }
      if (event === "error") {
        throw new Error(data?.error?.message ?? "Stream error");
      }
    }
  }

  if (bubble) bubble.classList.remove("streaming");
  return assistantText;
}

// --- send flow ------------------------------------------------------------
async function send() {
  const text = els.prompt.value.trim();
  if (!text) return;
  if (!els.modelSelect.value) {
    setStatus("pick a model first", true);
    return;
  }

  els.prompt.value = "";
  autosizeTextarea(els.prompt);
  appendMessage("user", text);
  conversation.push({ role: "user", content: text });

  const system = els.systemPrompt.value.trim() || undefined;
  const maxTokens = Number.parseInt(els.maxTokens.value, 10) || 4096;
  const temperature = Number.parseFloat(els.temperature.value);
  const payload = {
    model: els.modelSelect.value,
    messages: conversation.map((m) => ({ role: m.role, content: m.content })),
    max_tokens: maxTokens,
    stream: true,
  };
  if (system) payload.system = system;
  if (Number.isFinite(temperature)) payload.temperature = temperature;

  activeController = new AbortController();
  setSending(true);
  setStatus("streaming…");
  try {
    const reply = await streamMessage({
      payload,
      signal: activeController.signal,
    });
    if (reply) {
      conversation.push({ role: "assistant", content: reply });
    }
    setStatus(`ready · ${els.modelSelect.value}`);
  } catch (err) {
    if (err.name === "AbortError") {
      setStatus("stopped");
    } else {
      console.error(err);
      appendErrorBubble(err.message ?? String(err));
      setStatus(`error: ${err.message ?? err}`, true);
    }
    // Roll back the optimistic user message so retry doesn't double up if the
    // request never reached the server.
    if (err.name !== "AbortError") {
      const last = conversation[conversation.length - 1];
      if (last && last.role === "user") conversation.pop();
    }
  } finally {
    setSending(false);
    activeController = null;
  }
}

// --- wiring ---------------------------------------------------------------
function newChat() {
  conversation = [];
  els.messages.replaceChildren();
  const empty = document.createElement("div");
  empty.className = "empty-state";
  empty.innerHTML =
    "<h2>Start a conversation</h2><p>Pick a model, optionally set a system prompt, then send a message below.</p>";
  els.messages.append(empty);
  els.prompt.focus();
}

function bind() {
  restoreSettings();

  els.composer.addEventListener("submit", (event) => {
    event.preventDefault();
    void send();
  });

  els.prompt.addEventListener("input", () => autosizeTextarea(els.prompt));
  els.prompt.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void send();
    }
  });

  els.stop.addEventListener("click", () => activeController?.abort());
  els.newChat.addEventListener("click", newChat);

  els.toggleSidebar.addEventListener("click", () => {
    document.body.classList.toggle("sidebar-collapsed");
  });

  els.modelSelect.addEventListener("change", () => {
    persistSetting(STORAGE_KEYS.model, els.modelSelect.value);
    updateActiveModelLabel();
  });

  els.apiKey.addEventListener("change", () => {
    persistSetting(STORAGE_KEYS.apiKey, els.apiKey.value);
    void loadModels();
  });
  els.systemPrompt.addEventListener("change", () =>
    persistSetting(STORAGE_KEYS.systemPrompt, els.systemPrompt.value),
  );
  els.maxTokens.addEventListener("change", () =>
    persistSetting(STORAGE_KEYS.maxTokens, els.maxTokens.value),
  );
  els.temperature.addEventListener("change", () =>
    persistSetting(STORAGE_KEYS.temperature, els.temperature.value),
  );
}

bind();
void loadModels();
