"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const MPV_PIN = {
  platform: "win32",
  arch: "x64",
  releaseTag: "20261111",
  upstreamVersion: "v0.42.0-git-bcde6b93cc",
  assetName: "mpv-x86_64-20261111-git-bcde6b93cc.7z",
  url: "https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/20261111/mpv-x86_64-20261111-git-bcde6b93cc.7z",
  sha256: "f259b5fd4b5c395617c948a4fadcdf55bba1c5282fb7c13e88626b3f71072baf"
};

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

async function downloadFile(url, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temp = `${destination}.part`;
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} downloading ${url}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(temp, buffer);
  fs.renameSync(temp, destination);
}

function findSevenZipExtractor() {
  const local7z = path.join(ROOT, "node_modules", "electron-winstaller", "vendor", "7z-x64.exe");
  if (fs.existsSync(local7z)) return { type: "7z", bin: local7z };
  const localApp = process.env.LOCALAPPDATA || "";
  if (localApp) {
    const cacheDir = path.join(localApp, "electron-builder", "Cache");
    if (fs.existsSync(cacheDir)) {
      const stack = [cacheDir];
      while (stack.length) {
        const dir = stack.pop();
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else if (/^7za?\.exe$/i.test(entry.name)) return { type: "7z", bin: full };
        }
      }
    }
  }
  const tarExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  if (fs.existsSync(tarExe)) return { type: "tar", bin: tarExe };
  throw new Error("No 7z/tar archive extractor found for .7z archive");
}

function extractArchive(archivePath, targetDir) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  const extractor = findSevenZipExtractor();
  if (extractor.type === "7z") {
    execFileSync(extractor.bin, ["x", "-y", `-o${targetDir}`, archivePath, "mpv.exe", "*.dll"], {
      stdio: "inherit",
      windowsHide: true
    });
  } else {
    execFileSync(extractor.bin, ["-xf", archivePath, "-C", targetDir, "mpv.exe"], {
      stdio: "inherit",
      windowsHide: true
    });
  }
}

async function main() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    console.log(`[mpv:fetch] Skipping Windows x64 download on ${process.platform}/${process.arch}; provide system mpv or LOCALTIFY_MPV_PATH.`);
    return;
  }

  const outDir = path.join(ROOT, "build", "mpv", "win32-x64");
  const targetExe = path.join(outDir, "mpv.exe");
  const cacheArchive = path.join(ROOT, "build", "mpv", "cache", MPV_PIN.assetName);

  if (fs.existsSync(targetExe)) {
    try {
      const out = execFileSync(targetExe, ["--version"], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/)[0];
      if (out) {
        console.log(`[mpv:fetch] Existing staged binary verified: ${out}`);
        return;
      }
    } catch {}
  }

  if (!fs.existsSync(cacheArchive) || sha256File(cacheArchive) !== MPV_PIN.sha256) {
    console.log(`[mpv:fetch] Downloading pinned ${MPV_PIN.assetName}...`);
    await downloadFile(MPV_PIN.url, cacheArchive);
  }

  const digest = sha256File(cacheArchive);
  if (digest !== MPV_PIN.sha256) {
    fs.rmSync(cacheArchive, { force: true });
    throw new Error(`SHA-256 mismatch for ${MPV_PIN.assetName}: expected ${MPV_PIN.sha256}, got ${digest}`);
  }
  console.log(`[mpv:fetch] Verified SHA-256: ${digest}`);

  extractArchive(cacheArchive, outDir);
  if (!fs.existsSync(targetExe)) {
    throw new Error(`Extraction succeeded but ${targetExe} was not found`);
  }

  const versionLine = execFileSync(targetExe, ["--version"], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/)[0];
  console.log(`[mpv:fetch] Ready at ${path.relative(ROOT, targetExe)}: ${versionLine}`);
}

main().catch((error) => {
  console.error("[mpv:fetch] Failed:", error?.message || error);
  process.exit(1);
});
