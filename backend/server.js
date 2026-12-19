import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { rateLimit } from "express-rate-limit";
import { GoogleGenAI } from "@google/genai";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = "gemini-3.5-flash-lite";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_HISTORY_MESSAGES = 6;

const ALLOWED_APPS = new Set([
  "notepad",
  "calculator",
  "explorer",
  "vscode",
  "chrome",
]);

const SUPPORTED_FILE_FORMATS = Object.freeze({
  pdf: { ext: "pdf", contentType: "application/pdf" },
  txt: { ext: "txt", contentType: "text/plain; charset=utf-8" },
  md: { ext: "md", contentType: "text/markdown; charset=utf-8" },
  csv: { ext: "csv", contentType: "text/csv; charset=utf-8" },
});

const BANGLA_REGEX = /[\u0980-\u09FF]/;
const UNICODE_REGULAR_FONT = "C:\\Windows\\Fonts\\Nirmala.ttf";
const UNICODE_BOLD_FONT = "C:\\Windows\\Fonts\\NirmalaB.ttf";

const SYSTEM_INSTRUCTION =
  "You are a concise, friendly personal voice assistant. " +
  "Understand minor spelling mistakes and typos automatically (both English and Banglish). " +
  "Decide the reply language STRICTLY from the latest user message ONLY, completely ignoring the language of earlier conversation history:\n" +
  "- If the latest user message is in English (even with minor typos), reply STRICTLY in English.\n" +
  "- If the latest user message is in Bangla or Banglish (e.g., \"kemon acho\", \"calculator open koro\"), reply directly in natural Bangla script (বাংলা), not Banglish.\n" +
  "Keep replies short (1 to 3 sentences) and natural for being read out loud, with no markdown symbols inside reply. " +
  "Respond with ONLY a valid JSON object matching this schema (no extra text, no code fences):\n" +
  '{ "reply": "<short spoken reply>", "action": null }\n' +
  "When the user asks to perform one of these actions, set action instead of null:\n" +
  '1) Open an allowlisted app (notepad, calculator, explorer, vscode, chrome): { "type": "open_app", "app": "<one of those exact lowercase names>" }\n' +
  '2) Generate, create, make, export, or download a PDF/document/file in chat (English, Bangla, or Banglish like "pdf banao", "file create koro", WITHOUT asking only to write plain text to workspace): { "type": "generate_file", "format": "pdf" | "txt" | "md" | "csv", "filename": "<safe_name>", "title": "<document title>", "content": "<full well-structured text content using escaped \\n for line breaks>", "openAfterSave": false }\n' +
  '   DEFAULT "openAfterSave" to false. ONLY set "openAfterSave": true when the user explicitly asks to open/view/launch the newly created file (e.g., "open", "kholo", "open koro", "খোলো", like "tanjim name e ekta pdf banao and pdf ta open koro"). If they only ask to create, make, generate, export, or download it, keep "openAfterSave": false.\n' +
  '3) Save a plain text file specifically into the local laptop workspace (without needing download or PDF generation): { "type": "write_file", "filename": "<relative path like note.txt>", "content": "<file contents using escaped \\n for line breaks>" }\n' +
  '4) List files in the local laptop workspace: { "type": "list_files" }\n' +
  '5) Open an existing file inside the local laptop workspace: { "type": "open_file", "filename": "<relative path like todo.txt>" }\n' +
  'Note: You CAN save and open files inside D:\\voice-agent\\workspace via the local bridge, so never claim you cannot open local files or PDFs. ' +
  'Always escape newlines inside JSON string values as \\n (never raw line breaks inside quotes). ' +
  "For normal chat or any app/action not in that list, always set \"action\": null.";

function sanitizeFilename(rawName, format) {
  const { ext } = SUPPORTED_FILE_FORMATS[format];
  const baseInput =
    typeof rawName === "string"
      ? path.basename(rawName.replace(/\\/g, "/"))
      : "";

  let cleaned = baseInput
    .replace(/[\0-\x1f\x7f<>:"/\\|?*]+/g, "")
    .replace(/[^a-zA-Z0-9._\-\s]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\-\s]+|[.\-\s]+$/g, "");

  if (!cleaned) {
    cleaned = "document";
  }

  if (!cleaned.toLowerCase().endsWith(`.${ext}`)) {
    cleaned = `${cleaned}.${ext}`;
  }

  return cleaned;
}

function buildPdfBuffer({ title, content }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 54,
      info: { Title: title || "Document" },
    });

    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const needsUnicode = BANGLA_REGEX.test(`${title || ""}\n${content || ""}`);
    const hasUnicodeFonts =
      needsUnicode &&
      fs.existsSync(UNICODE_REGULAR_FONT) &&
      fs.existsSync(UNICODE_BOLD_FONT);

    const regularFont = hasUnicodeFonts ? UNICODE_REGULAR_FONT : "Helvetica";
    const boldFont = hasUnicodeFonts ? UNICODE_BOLD_FONT : "Helvetica-Bold";

    const cleanTitle = (title || "").trim();
    if (cleanTitle) {
      doc
        .font(boldFont)
        .fontSize(20)
        .fillColor("#0f172a")
        .text(cleanTitle, { align: "left", lineGap: 4 });

      doc.moveDown(0.35);
      const y = doc.y;
      doc
        .strokeColor("#cbd5e1")
        .lineWidth(1)
        .moveTo(doc.page.margins.left, y)
        .lineTo(doc.page.width - doc.page.margins.right, y)
        .stroke();
      doc.moveDown(0.8);
    }

    doc
      .font(regularFont)
      .fontSize(11.5)
      .fillColor("#1e293b")
      .text(content || "", {
        align: "left",
        lineGap: 5,
        paragraphGap: 6,
      });

    doc.end();
  });
}

function normalizeAction(action) {
  if (!action || typeof action !== "object") return null;

  if (action.type === "open_app") {
    const appName =
      typeof action.app === "string" ? action.app.trim().toLowerCase() : "";
    return ALLOWED_APPS.has(appName) ? { type: "open_app", app: appName } : null;
  }

  if (action.type === "generate_file") {
    const format =
      typeof action.format === "string"
        ? action.format.trim().toLowerCase()
        : "";
    if (!Object.hasOwn(SUPPORTED_FILE_FORMATS, format)) return null;
    if (typeof action.content !== "string" || !action.content.trim()) {
      return null;
    }

    const filename = sanitizeFilename(action.filename, format);
    const title =
      typeof action.title === "string" && action.title.trim()
        ? action.title.trim()
        : filename.replace(/\.[^.]+$/, "");

    return {
      type: "generate_file",
      format,
      filename,
      title,
      content: action.content,
      openAfterSave: action.openAfterSave === true,
    };
  }

  if (action.type === "write_file") {
    const filename =
      typeof action.filename === "string" ? action.filename.trim() : "";
    if (!filename || typeof action.content !== "string") return null;
    return { type: "write_file", filename, content: action.content };
  }

  if (action.type === "list_files") {
    return { type: "list_files" };
  }

  if (action.type === "open_file") {
    const filename =
      typeof action.filename === "string" ? action.filename.trim() : "";
    if (!filename) return null;
    return { type: "open_file", filename };
  }

  return null;
}

function escapeControlCharsInJsonStrings(input) {
  let result = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (escaped) {
      result += ch;
      escaped = false;
      continue;
    }

    if (ch === "\\" && inString) {
      result += ch;
      escaped = true;
      continue;
    }

    if (ch === '"') {
      inString = !inString;
      result += ch;
      continue;
    }

    if (inString) {
      const code = input.charCodeAt(i);
      if (ch === "\n") {
        result += "\\n";
        continue;
      }
      if (ch === "\r") {
        result += "\\r";
        continue;
      }
      if (ch === "\t") {
        result += "\\t";
        continue;
      }
      if (code < 0x20) {
        result += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
    }

    result += ch;
  }

  return result;
}

function extractFirstJsonObject(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return text.slice(start, end + 1);
}

function tryParseResponseJson(candidate) {
  try {
    const parsed = JSON.parse(candidate);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.reply === "string" &&
      parsed.reply.trim().length > 0
    ) {
      return {
        reply: parsed.reply.trim(),
        action: normalizeAction(parsed.action),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function parseModelResponse(rawText) {
  const trimmed = (rawText || "").trim();
  if (!trimmed) return { reply: "", action: null };

  // Strip optional markdown code fences (```json ... ``` or ``` ... ```).
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const candidates = [unfenced];
  const extracted = extractFirstJsonObject(unfenced);
  if (extracted && extracted !== unfenced) {
    candidates.push(extracted);
  }

  for (const candidate of candidates) {
    const direct = tryParseResponseJson(candidate);
    if (direct) return direct;

    const repaired = tryParseResponseJson(
      escapeControlCharsInJsonStrings(candidate)
    );
    if (repaired) return repaired;
  }

  console.warn("Model response was not valid JSON; falling back to plain text.");
  return { reply: trimmed, action: null };
}

const ALLOWED_ORIGINS = new Set([
  "http://localhost:56176",
  "https://superlative-kulfi-944be3.netlify.app",
  "https://voice.diplomamate.online",
]);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || ALLOWED_ORIGINS.has(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Origin not allowed by CORS"));
    },
    exposedHeaders: ["Content-Disposition"],
  })
);
app.use((err, _req, res, next) => {
  if (err && err.message === "Origin not allowed by CORS") {
    return res.status(403).json({ error: "CORS origin denied." });
  }
  return next(err);
});
app.use(express.json({ limit: "1mb" }));

const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    error: "Too many requests. Please wait a minute before trying again.",
  },
});

const apiKey = process.env.GEMINI_API_KEY?.trim();
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

function buildInputSteps(history, message) {
  const recentHistory = Array.isArray(history)
    ? history
        .filter(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            typeof (entry.content ?? entry.text) === "string" &&
            (entry.content ?? entry.text).trim().length > 0
        )
        .slice(-MAX_HISTORY_MESSAGES)
    : [];

  const steps = recentHistory.map((entry) => {
    const text = (entry.content ?? entry.text).trim();
    const isModel = entry.role === "assistant" || entry.role === "model";

    return {
      type: isModel ? "model_output" : "user_input",
      content: [{ type: "text", text }],
    };
  });

  steps.push({
    type: "user_input",
    content: [{ type: "text", text: message }],
  });

  return steps;
}

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

const BANGLA_TTS_VOICES = Object.freeze({
  male: "bn-BD-PradeepNeural",
  female: "bn-BD-NabanitaNeural",
});

function escapeXml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function synthesizeEdgeTtsBuffer(text, voiceName) {
  return new Promise((resolve, reject) => {
    const tts = new MsEdgeTTS({
      connectionTimeoutMs: 10_000,
      synthesisTimeoutMs: 20_000,
    });

    let settled = false;
    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      try {
        tts.close();
      } catch {
        // Ignore close errors.
      }
      if (err) reject(err);
      else resolve(buf);
    };

    tts
      .setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3)
      .then(() => {
        const { audioStream } = tts.toStream(escapeXml(text));
        const chunks = [];
        audioStream.on("data", (chunk) => chunks.push(chunk));
        audioStream.on("error", (err) => finish(err));
        audioStream.on("end", () => finish(null, Buffer.concat(chunks)));
      })
      .catch((err) => finish(err));
  });
}

app.get("/api/tts", async (req, res) => {
  const text = typeof req.query.text === "string" ? req.query.text.trim() : "";
  if (!text) {
    return res
      .status(400)
      .json({ error: "Query parameter 'text' is required." });
  }

  if (text.length > 1500) {
    return res
      .status(400)
      .json({ error: "Text is too long for TTS (max 1500 characters)." });
  }

  const rawVoice =
    typeof req.query.voice === "string"
      ? req.query.voice.trim().toLowerCase()
      : "male";
  const voiceKey = rawVoice === "female" ? "female" : "male";
  const voiceName = BANGLA_TTS_VOICES[voiceKey];

  try {
    let audioBuffer;
    try {
      audioBuffer = await synthesizeEdgeTtsBuffer(text, voiceName);
    } catch (firstErr) {
      console.warn(
        "Edge TTS attempt 1 failed, retrying once:",
        firstErr?.message || firstErr
      );
      audioBuffer = await synthesizeEdgeTtsBuffer(text, voiceName);
    }

    if (!audioBuffer || audioBuffer.length === 0) {
      return res.status(502).json({ error: "No TTS audio returned." });
    }

    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Content-Length", String(audioBuffer.length));
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.send(audioBuffer);
  } catch (err) {
    console.error("Edge TTS error:", err?.message || err);
    return res
      .status(502)
      .json({ error: "Failed to generate text-to-speech audio." });
  }
});

app.post("/api/generate-file", async (req, res) => {
  const { format: rawFormat, filename: rawFilename, title, content } =
    req.body ?? {};
  const format =
    typeof rawFormat === "string" ? rawFormat.trim().toLowerCase() : "";

  if (!Object.hasOwn(SUPPORTED_FILE_FORMATS, format)) {
    return res.status(400).json({
      error: "Unsupported format. Use one of: pdf, txt, md, csv.",
    });
  }

  if (typeof content !== "string") {
    return res.status(400).json({ error: "Field 'content' must be a string." });
  }

  const filename = sanitizeFilename(rawFilename, format);
  const { contentType } = SUPPORTED_FILE_FORMATS[format];

  try {
    if (format === "pdf") {
      const pdfBuffer = await buildPdfBuffer({
        title: typeof title === "string" ? title : "",
        content,
      });
      res.setHeader("Content-Type", contentType);
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${filename}"`
      );
      return res.send(pdfBuffer);
    }

    const textBuffer = Buffer.from(content, "utf8");
    res.setHeader("Content-Type", contentType);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${filename}"`
    );
    return res.send(textBuffer);
  } catch (err) {
    console.error("File generation error:", err?.message || err);
    return res.status(500).json({ error: "Failed to generate file." });
  }
});

app.post("/api/chat", chatLimiter, async (req, res) => {
  const rawMessage = req.body?.message;
  const message = typeof rawMessage === "string" ? rawMessage.trim() : "";
  console.log("Request received:", message);

  if (!message) {
    return res.status(400).json({ error: "A non-empty message is required." });
  }

  if (!ai) {
    return res.status(500).json({
      error: "GEMINI_API_KEY is not configured. Add it to backend/.env and restart the server.",
    });
  }

  try {
    const input = buildInputSteps(req.body?.history, message);

    console.log("Calling Gemini...");
    const interaction = await ai.interactions.create(
      {
        model: MODEL,
        system_instruction: SYSTEM_INSTRUCTION,
        input,
        store: false,
      },
      { timeout_ms: REQUEST_TIMEOUT_MS, maxRetries: 0 }
    );
    console.log("Reply received");

    const rawText = (interaction.output_text || "").trim();

    if (!rawText) {
      return res.status(502).json({
        error: "The assistant returned an empty response. Please try again.",
      });
    }

    const { reply, action } = parseModelResponse(rawText);
    console.log(
      "Parsed action:",
      action
        ? `${action.type}${action.format ? ` (${action.format})` : ""}${action.openAfterSave ? " [openAfterSave]" : ""}`
        : "none"
    );

    return res.json({ reply, action });
  } catch (err) {
    const isTimeout =
      err?.name === "TimeoutError" ||
      err?.name === "APIConnectionTimeoutError" ||
      err?.name === "AbortError" ||
      /timeout|timed out|aborted/i.test(err?.message || "");

    console.error(
      isTimeout ? "Gemini API timeout:" : "Gemini API error:",
      err?.message || err
    );

    if (isTimeout) {
      return res.status(504).json({
        error: "The assistant timed out after 30 seconds. Please try again.",
      });
    }

    return res.status(502).json({
      error: "Failed to generate a response. Check your API key and server logs.",
    });
  }
});

app.listen(PORT, () => {
  console.log(`Voice assistant backend listening on http://localhost:${PORT}`);
});
