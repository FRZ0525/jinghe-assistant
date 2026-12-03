"use strict";

const { execFileSync } = require("node:child_process");
const { cpSync, existsSync, mkdtempSync, rmSync, statSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");

const root = resolve(__dirname, "..");
const outZip = resolve(root, "..", "jinghe-self-host.zip");
const includeFiles = [
  ".dockerignore",
  ".env.example",
  ".gitignore",
  "Caddyfile",
  "Dockerfile",
  "README.md",
  "app.js",
  "compose.yaml",
  "features.js",
  "index.html",
  "manifest.webmanifest",
  "market-client.js",
  "market-quotes.js",
  "package.json",
  "recovery.js",
  "roster-import.js",
  "roster-layout.js",
  "roster-ocr.js",
  "server.js",
  "styles.css",
  "sw.js",
  "sync-client.js",
  "sync-merge.js",
  "tracker.js",
  "vision-ocr.js",
  "assets",
  "ocr",
];

const stage = mkdtempSync(join(tmpdir(), "jinghe-pack-"));
try {
  for (const item of includeFiles) {
    const src = join(root, item);
    if (!existsSync(src)) throw new Error("Missing runtime file: " + item);
    cpSync(src, join(stage, item), { recursive: true });
  }
  if (existsSync(outZip)) rmSync(outZip, { force: true });

  if (process.platform === "win32") {
    const psStage = stage.replace(/'/g, "''");
    const psOut = outZip.replace(/'/g, "''");
    execFileSync("powershell", [
      "-NoProfile",
      "-Command",
      `$ProgressPreference = 'SilentlyContinue'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${psStage}', '${psOut}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`,
    ], { stdio: "inherit" });
  } else {
    execFileSync("zip", ["-rq", outZip, "."], { cwd: stage, stdio: "inherit" });
  }
  if (!existsSync(outZip) || statSync(outZip).size === 0) {
    throw new Error("Failed to create archive: " + outZip);
  }
  console.log("Packed:", outZip, "(" + statSync(outZip).size + " bytes)");
} finally {
  rmSync(stage, { recursive: true, force: true });
}
