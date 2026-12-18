import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

dotenv.config();

const HOST = "127.0.0.1";
const PORT = Number(process.env.BRIDGE_PORT) || 4100;
const ALLOWED_ORIGINS = new Set([
  "http://localhost:56176",
  "https://superlative-kulfi-944be3.netlify.app",
  "https://voice.diplomamate.online",
]);
const SAFE_DIR = path.resolve(
  process.env.SAFE_DIR?.trim() || "D:\\voice-agent\\workspace"
);
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN?.trim() || "";

if (!BRIDGE_TOKEN) {
  console.warn(
    "WARNING: BRIDGE_TOKEN is empty. Set BRIDGE_TOKEN in local-bridge/.env — all protected endpoints will return 401 until configured."
  );
}

const app = express();
app.use(express.json({ limit: "15mb" }));

// Strict CORS: allow only configured origins (and non-browser requests with no Origin header).
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || ALLOWED_ORIGINS.has(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Origin not allowed by CORS"));
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "X-Bridge-Token"],
  })
);

// Convert CORS rejection into a clean 403 JSON response.
app.use((err, _req, res, next) => {
  if (err && err.message === "Origin not allowed by CORS") {
    return res.status(403).json({ error: "CORS origin denied." });
  }
  return next(err);
});

function resolveFirstExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

const ALLOWED_APPS = Object.freeze({
  notepad: () => ({ command: "notepad.exe", args: [] }),
  calculator: () => ({ command: "calc.exe", args: [] }),
  explorer: () => ({ command: "explorer.exe", args: [] }),
  vscode: () => {
    const exe = resolveFirstExisting([
      path.join(
        process.env.LOCALAPPDATA || "",
        "Programs",
        "Microsoft VS Code",
        "Code.exe"
      ),
      path.join(process.env.ProgramFiles || "", "Microsoft VS Code", "Code.exe"),
      path.join(
        process.env["ProgramFiles(x86)"] || "",
        "Microsoft VS Code",
        "Code.exe"
      ),
    ]);
    return exe ? { command: exe, args: [] } : null;
  },
  chrome: () => {
    const exe = resolveFirstExisting([
      path.join(
        process.env.ProgramFiles || "",
        "Google",
        "Chrome",
        "Application",
        "chrome.exe"
      ),
      path.join(
        process.env["ProgramFiles(x86)"] || "",
        "Google",
        "Chrome",
        "Application",
        "chrome.exe"
      ),
      path.join(
        process.env.LOCALAPPDATA || "",
        "Google",
        "Chrome",
        "Application",
        "chrome.exe"
      ),
    ]);
    return exe ? { command: exe, args: [] } : null;
  },
});

function requireBridgeToken(req, res, next) {
  if (!BRIDGE_TOKEN) {
    return res.status(401).json({
      error: "Unauthorized: BRIDGE_TOKEN is not configured on the bridge.",
    });
  }

  const provided = req.get("X-Bridge-Token");
  if (typeof provided !== "string" || provided.length === 0) {
    return res.status(401).json({ error: "Unauthorized: missing X-Bridge-Token." });
  }

  const expectedBuf = Buffer.from(BRIDGE_TOKEN, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return res.status(401).json({ error: "Unauthorized: invalid X-Bridge-Token." });
  }

  return next();
}

function getSafePath(relativeName) {
  if (typeof relativeName !== "string") {
    throw new Error("Filename must be a string.");
  }

  const cleaned = relativeName.trim();
  if (!cleaned || cleaned.includes("\0")) {
    throw new Error("Invalid filename.");
  }

  if (
    path.isAbsolute(cleaned) ||
    /^[a-zA-Z]:/.test(cleaned) ||
    cleaned.startsWith("\\") ||
    cleaned.startsWith("/")
  ) {
    throw new Error("Absolute paths are not allowed.");
  }

  const targetPath = path.resolve(SAFE_DIR, cleaned);
  const rel = path.relative(SAFE_DIR, targetPath);

  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Path traversal outside SAFE_DIR is blocked.");
  }

  return { targetPath, relativePath: rel.replace(/\\/g, "/") };
}

async function ensureSafeDir() {
  await fsp.mkdir(SAFE_DIR, { recursive: true });
}

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

// Require X-Bridge-Token for all endpoints below.
app.use(requireBridgeToken);

app.post("/open-app", (req, res) => {
  const rawApp = req.body?.app;
  if (typeof rawApp !== "string" || !rawApp.trim()) {
    return res.status(400).json({ error: "Field 'app' is required." });
  }

  const key = rawApp.trim().toLowerCase();
  if (!Object.hasOwn(ALLOWED_APPS, key)) {
    return res.status(403).json({
      error: `App '${key}' is not allowlisted.`,
      allowed: Object.keys(ALLOWED_APPS),
    });
  }

  const spec = ALLOWED_APPS[key]();
  if (!spec) {
    return res.status(404).json({
      error: `Executable for '${key}' could not be found on this machine.`,
    });
  }

  try {
    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: false,
    });

    let responded = false;
    child.on("error", (err) => {
      console.error(`Failed to launch ${key}:`, err?.message || err);
      if (!responded && !res.headersSent) {
        responded = true;
        res.status(500).json({ error: `Failed to launch '${key}'.` });
      }
    });

    child.once("spawn", () => {
      child.unref();
      if (!responded && !res.headersSent) {
        responded = true;
        res.json({ status: "ok", app: key });
      }
    });
  } catch (err) {
    console.error(`Spawn error for ${key}:`, err?.message || err);
    return res.status(500).json({ error: `Failed to launch '${key}'.` });
  }
});

app.post("/open-file", async (req, res) => {
  let resolved;
  try {
    resolved = getSafePath(req.body?.filename);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  if (!fs.existsSync(resolved.targetPath)) {
    return res.status(404).json({
      error: `File '${resolved.relativePath}' was not found in SAFE_DIR.`,
    });
  }

  let realTarget;
  try {
    const realSafeDir = await fsp.realpath(SAFE_DIR);
    realTarget = await fsp.realpath(resolved.targetPath);
    const rel = path.relative(realSafeDir, realTarget);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return res.status(400).json({ error: "Resolved file escapes SAFE_DIR." });
    }

    const stat = await fsp.stat(realTarget);
    if (!stat.isFile()) {
      return res.status(400).json({ error: "Target path is not a file." });
    }
  } catch (err) {
    console.error("Failed to inspect file:", err?.message || err);
    return res.status(500).json({ error: "Failed to verify file." });
  }

  // Reject cmd.exe metacharacters so `start` cannot interpret injected commands.
  if (/[&|^%!<>()"\r\n]/.test(realTarget)) {
    return res.status(400).json({
      error: "Filename contains unsafe characters and cannot be opened.",
    });
  }

  try {
    const child = spawn("cmd.exe", ["/c", "start", "", realTarget], {
      detached: true,
      stdio: "ignore",
      shell: false,
    });

    let responded = false;
    child.on("error", (err) => {
      console.error(`Failed to open ${resolved.relativePath}:`, err?.message || err);
      if (!responded && !res.headersSent) {
        responded = true;
        res.status(500).json({ error: `Failed to open '${resolved.relativePath}'.` });
      }
    });

    child.once("spawn", () => {
      child.unref();
      if (!responded && !res.headersSent) {
        responded = true;
        res.json({ status: "ok", file: resolved.relativePath });
      }
    });
  } catch (err) {
    console.error(`Open-file error for ${resolved.relativePath}:`, err?.message || err);
    return res.status(500).json({ error: `Failed to open '${resolved.relativePath}'.` });
  }
});

app.get("/files", async (_req, res) => {
  try {
    await ensureSafeDir();
    const entries = await fsp.readdir(SAFE_DIR, { withFileTypes: true });
    const files = await Promise.all(
      entries.map(async (entry) => {
        const fullPath = path.join(SAFE_DIR, entry.name);
        const stat = await fsp.stat(fullPath).catch(() => null);
        return {
          name: entry.name,
          type: entry.isDirectory() ? "directory" : "file",
          size: stat?.isFile() ? stat.size : null,
          modifiedAt: stat ? stat.mtime.toISOString() : null,
        };
      })
    );

    return res.json({ safeDir: SAFE_DIR, files });
  } catch (err) {
    console.error("Failed to list files:", err?.message || err);
    return res.status(500).json({ error: "Failed to list files in SAFE_DIR." });
  }
});

app.post("/save-base64", async (req, res) => {
  const { filename, contentBase64 } = req.body ?? {};
  if (typeof contentBase64 !== "string" || !contentBase64.trim()) {
    return res
      .status(400)
      .json({ error: "Field 'contentBase64' must be a non-empty string." });
  }

  let resolved;
  try {
    resolved = getSafePath(filename);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const rawBase64 = contentBase64
    .trim()
    .replace(/^data:[^;]+;base64,/i, "")
    .replace(/\s+/g, "");
  if (!rawBase64 || !/^[A-Za-z0-9+/=]+$/.test(rawBase64)) {
    return res.status(400).json({ error: "Invalid base64 payload." });
  }

  const fileBuffer = Buffer.from(rawBase64, "base64");
  if (fileBuffer.length === 0) {
    return res.status(400).json({ error: "Decoded file content is empty." });
  }

  try {
    await ensureSafeDir();
    const parentDir = path.dirname(resolved.targetPath);
    await fsp.mkdir(parentDir, { recursive: true });

    // Guard against pre-existing symlinks/junctions escaping SAFE_DIR.
    const realSafeDir = await fsp.realpath(SAFE_DIR);
    const realParent = await fsp.realpath(parentDir);
    const parentRel = path.relative(realSafeDir, realParent);
    if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
      return res.status(400).json({
        error: "Resolved directory escapes SAFE_DIR.",
      });
    }

    await fsp.writeFile(resolved.targetPath, fileBuffer);
    return res.json({
      status: "ok",
      file: resolved.relativePath,
      bytes: fileBuffer.length,
    });
  } catch (err) {
    console.error("Failed to save base64 file:", err?.message || err);
    return res.status(500).json({ error: "Failed to save file." });
  }
});

app.post("/write-file", async (req, res) => {
  const { filename, content } = req.body ?? {};
  if (typeof content !== "string") {
    return res.status(400).json({ error: "Field 'content' must be a string." });
  }

  let resolved;
  try {
    resolved = getSafePath(filename);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    await ensureSafeDir();
    const parentDir = path.dirname(resolved.targetPath);
    await fsp.mkdir(parentDir, { recursive: true });

    // Guard against pre-existing symlinks/junctions escaping SAFE_DIR.
    const realSafeDir = await fsp.realpath(SAFE_DIR);
    const realParent = await fsp.realpath(parentDir);
    const parentRel = path.relative(realSafeDir, realParent);
    if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
      return res.status(400).json({
        error: "Resolved directory escapes SAFE_DIR.",
      });
    }

    await fsp.writeFile(resolved.targetPath, content, "utf8");
    const bytes = Buffer.byteLength(content, "utf8");

    return res.json({
      status: "ok",
      file: resolved.relativePath,
      bytes,
    });
  } catch (err) {
    console.error("Failed to write file:", err?.message || err);
    return res.status(500).json({ error: "Failed to write file." });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`Local bridge listening strictly on http://${HOST}:${PORT}`);
  console.log(`Allowed CORS origins: ${[...ALLOWED_ORIGINS].join(", ")}`);
  console.log(`Sandboxed directory: ${SAFE_DIR}`);
});
