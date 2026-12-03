"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const DEFAULT_COMMAND_TIMEOUT_MS = 4000;
const DEFAULT_READY_TIMEOUT_MS = 5000;
const SHUTDOWN_GRACE_MS = 600;
const TIME_POS_THROTTLE_MS = 90;

function mpvBinaryName(platform = process.platform) {
  return platform === "win32" ? "mpv.exe" : "mpv";
}

function resolveDefaultMpvPath({
  env = process.env,
  resourcesPath = process.resourcesPath || "",
  appRoot = path.resolve(__dirname, "..", ".."),
  platform = process.platform,
  arch = process.arch,
  fileExists = fs.existsSync
} = {}) {
  const binName = mpvBinaryName(platform);
  const envOverride = String(env?.LOCALTIFY_MPV_PATH || "").trim();
  if (envOverride) {
    if (fileExists(envOverride)) {
      return { path: envOverride, source: "env" };
    }
    return { path: "", source: "env-missing", configuredPath: envOverride };
  }

  const candidates = [];
  if (resourcesPath) {
    candidates.push({ path: path.join(resourcesPath, "mpv", binName), source: "resources" });
  }
  candidates.push({
    path: path.join(appRoot, "build", "mpv", `${platform}-${arch}`, binName),
    source: "staged"
  });

  for (const item of candidates) {
    if (item.path && fileExists(item.path)) {
      return item;
    }
  }

  const rawPath = String(env?.PATH || "");
  for (const entry of rawPath.split(path.delimiter)) {
    const cleanDir = entry.trim().replace(/^"+|"+$/g, "");
    if (!cleanDir) continue;
    const candidate = path.join(cleanDir, binName);
    if (fileExists(candidate)) {
      return { path: candidate, source: "path" };
    }
  }

  return { path: "", source: "missing" };
}

function clampSpeed(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 1.0;
  return Math.max(0.25, Math.min(4.0, numeric));
}

function clampVolumePercent(fraction) {
  const numeric = Number(fraction);
  if (!Number.isFinite(numeric)) return 100;
  return Math.max(0, Math.min(100, Math.round(numeric * 1000) / 10));
}

function createIpcEndpoint(platform = process.platform) {
  const token = crypto.randomBytes(12).toString("hex");
  if (platform === "win32") {
    return {
      endpoint: `\\\\.\\pipe\\localtify-mpv-${process.pid}-${token}`,
      cleanupDir: ""
    };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "localtify-mpv-"));
  try { fs.chmodSync(dir, 0o700); } catch {}
  return {
    endpoint: path.join(dir, `ipc-${token}.sock`),
    cleanupDir: dir
  };
}

function removeIpcEndpoint(endpointInfo) {
  if (!endpointInfo || !endpointInfo.cleanupDir) return;
  try {
    fs.rmSync(endpointInfo.cleanupDir, { recursive: true, force: true });
  } catch {}
}

function createMpvPlaybackEngine({
  resolveBinaryPath = () => resolveDefaultMpvPath(),
  fileExists = fs.existsSync,
  isAudioFile = () => true,
  onEvent = () => undefined,
  extraArgs = [],
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS
} = {}) {
  let child = null;
  let socket = null;
  let endpointInfo = null;
  let startPromise = null;
  let shuttingDown = false;
  let started = false;
  let nextRequestId = 1;
  let generationCounter = 0;
  let lineBuffer = "";
  let stderrTail = "";
  let lastTimePosEmitAt = 0;

  let activeTrack = null; // { trackId, filePath, generation, entryId }
  let nextTrack = null;   // { trackId, filePath, generation, entryId }
  let currentSpeed = 1.0;
  let currentPreservesPitch = true;
  let currentVolumeFraction = 1.0;
  let currentMuted = false;
  let currentAudioDevice = "";
  let currentDuration = 0;
  let desiredPaused = true;
  let currentLoopFile = false;

  const pendingRequests = new Map();

  function emit(event) {
    try {
      onEvent(event);
    } catch {}
  }

  function rejectPendingRequests(message) {
    for (const [id, entry] of pendingRequests) {
      pendingRequests.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
  }

  function cleanupTransport() {
    if (socket) {
      try { socket.removeAllListeners(); } catch {}
      try { socket.destroy(); } catch {}
      socket = null;
    }
    lineBuffer = "";
    started = false;
    rejectPendingRequests("mpv IPC disconnected");
    removeIpcEndpoint(endpointInfo);
    endpointInfo = null;
  }

  function sendCommand(command, timeout = commandTimeoutMs) {
    if (!socket || socket.destroyed || !started) {
      return Promise.reject(new Error("mpv IPC is not connected"));
    }
    const requestId = nextRequestId++;
    const payload = JSON.stringify({ command, request_id: requestId }) + "\n";

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingRequests.has(requestId)) return;
        pendingRequests.delete(requestId);
        reject(new Error(`mpv IPC command timeout: ${String(command[0] || "unknown")}`));
      }, Math.max(200, Number(timeout) || DEFAULT_COMMAND_TIMEOUT_MS));
      timer.unref?.();

      pendingRequests.set(requestId, { resolve, reject, timer });
      try {
        socket.write(payload, "utf8", (err) => {
          if (!err) return;
          const pending = pendingRequests.get(requestId);
          if (!pending) return;
          pendingRequests.delete(requestId);
          clearTimeout(pending.timer);
          pending.reject(err);
        });
      } catch (err) {
        const pending = pendingRequests.get(requestId);
        if (pending) {
          pendingRequests.delete(requestId);
          clearTimeout(pending.timer);
        }
        reject(err);
      }
    });
  }

  async function trimTrailingPlaylist() {
    try {
      await sendCommand(["playlist-clear"]);
    } catch {}
  }

  function handleMpvMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if (typeof msg.request_id === "number" && msg.request_id > 0) {
      const pending = pendingRequests.get(msg.request_id);
      if (pending) {
        pendingRequests.delete(msg.request_id);
        clearTimeout(pending.timer);
        if (msg.error && msg.error !== "success") {
          pending.reject(new Error(`mpv error (${msg.error})`));
        } else {
          pending.resolve(msg.data);
        }
      }
      return;
    }

    const eventName = String(msg.event || "");
    if (!eventName) return;

    if (eventName === "start-file") {
      const entryId = Number(msg.playlist_entry_id || 0);
      if (nextTrack && entryId > 0 && nextTrack.entryId === entryId && activeTrack) {
        // Defer promotion confirmation until file-loaded or treat this as incoming next entry
        nextTrack.starting = true;
      } else if (activeTrack && entryId > 0 && !activeTrack.entryId) {
        activeTrack.entryId = entryId;
      }
      return;
    }

    if (eventName === "file-loaded") {
      if (nextTrack && nextTrack.starting) {
        const fromTrackId = activeTrack ? activeTrack.trackId : "";
        const promoted = nextTrack;
        activeTrack = {
          trackId: promoted.trackId,
          filePath: promoted.filePath,
          generation: promoted.generation,
          entryId: promoted.entryId,
          loaded: true,
          pendingSeek: null
        };
        nextTrack = null;
        lastTimePosEmitAt = 0;
        currentDuration = 0;
        void trimTrailingPlaylist();
        void sendCommand(["set_property", "speed", currentSpeed]).catch(() => undefined);
        void sendCommand(["set_property", "audio-pitch-correction", currentPreservesPitch ? "yes" : "no"]).catch(() => undefined);
        emit({
          type: "gapless-advance",
          fromTrackId,
          toTrackId: activeTrack.trackId,
          trackId: activeTrack.trackId,
          generation: activeTrack.generation,
          filePath: activeTrack.filePath
        });
        return;
      }

      if (activeTrack) {
        activeTrack.loaded = true;
        const loadedSnap = activeTrack;
        if (typeof loadedSnap.pendingSeek === "number") {
          const deferredTarget = loadedSnap.pendingSeek;
          loadedSnap.pendingSeek = null;
          void sendCommand(["seek", deferredTarget, "absolute"])
            .then(() => {
              if (activeTrack?.generation === loadedSnap.generation) {
                emit({ type: "seeked", trackId: loadedSnap.trackId, generation: loadedSnap.generation, value: deferredTarget });
              }
            })
            .catch(() => undefined);
        }
        emit({
          type: "loaded",
          trackId: activeTrack.trackId,
          generation: activeTrack.generation,
          duration: currentDuration
        });
      }
      return;
    }

    if (eventName === "end-file") {
      if (!activeTrack) return;
      const reason = String(msg.reason || "");
      const entryId = Number(msg.playlist_entry_id || 0);

      // Ignore stale end-file events from replaced/stopped playlist entries
      if (entryId > 0 && activeTrack.entryId && entryId !== activeTrack.entryId) {
        if (nextTrack && entryId === nextTrack.entryId && reason === "error") {
          const brokenNext = nextTrack;
          nextTrack = null;
          if (brokenNext.starting) {
            emit({
              type: "error",
              trackId: brokenNext.trackId,
              generation: brokenNext.generation,
              message: String(msg.file_error || "mpv could not decode next audio file")
            });
          }
        }
        return;
      }

      if (reason === "eof") {
        if (nextTrack) {
          // mpv is advancing into the preloaded playlist entry automatically; keep active until file-loaded
          nextTrack.starting = true;
          return;
        }
        const snap = activeTrack;
        snap.ended = true;
        emit({
          type: "ended",
          trackId: snap.trackId,
          generation: snap.generation
        });
        return;
      }

      if (reason === "error") {
        const snap = activeTrack;
        emit({
          type: "error",
          trackId: snap.trackId,
          generation: snap.generation,
          message: String(msg.file_error || "mpv could not decode audio file")
        });
      }
      return;
    }

    if (eventName === "property-change") {
      if (!activeTrack) return;
      const prop = String(msg.name || "");
      const snap = activeTrack;
      if (prop === "time-pos") {
        if (typeof msg.data !== "number" || !Number.isFinite(msg.data)) return;
        const now = Date.now();
        if (now - lastTimePosEmitAt < TIME_POS_THROTTLE_MS && msg.data > 0.25) return;
        lastTimePosEmitAt = now;
        emit({ type: "time-pos", trackId: snap.trackId, generation: snap.generation, value: Math.max(0, msg.data) });
      } else if (prop === "duration") {
        if (typeof msg.data !== "number" || !Number.isFinite(msg.data) || msg.data <= 0) return;
        currentDuration = msg.data;
        emit({ type: "duration", trackId: snap.trackId, generation: snap.generation, value: msg.data });
      } else if (prop === "pause") {
        if (typeof msg.data !== "boolean") return;
        if (msg.data !== desiredPaused) return;
        emit({ type: "pause", trackId: snap.trackId, generation: snap.generation, value: msg.data });
      } else if (prop === "speed") {
        if (typeof msg.data !== "number" || !Number.isFinite(msg.data)) return;
        emit({ type: "speed", trackId: snap.trackId, generation: snap.generation, value: msg.data });
      } else if (prop === "volume") {
        if (typeof msg.data !== "number" || !Number.isFinite(msg.data)) return;
        emit({ type: "volume", trackId: snap.trackId, generation: snap.generation, value: Math.max(0, Math.min(1, msg.data / 100)) });
      } else if (prop === "current-ao") {
        currentAudioDevice = typeof msg.data === "string" ? msg.data : "";
        emit({ type: "audio-device", trackId: snap.trackId, generation: snap.generation, value: currentAudioDevice });
      } else if (prop === "playlist-pos") {
        if (msg.data === 1 && nextTrack) {
          nextTrack.starting = true;
        }
      }
    }
  }

  function handleSocketChunk(chunk) {
    lineBuffer += chunk.toString("utf8");
    let nlIndex = lineBuffer.indexOf("\n");
    while (nlIndex !== -1) {
      const line = lineBuffer.slice(0, nlIndex).trim();
      lineBuffer = lineBuffer.slice(nlIndex + 1);
      if (line) {
        try {
          handleMpvMessage(JSON.parse(line));
        } catch {}
      }
      nlIndex = lineBuffer.indexOf("\n");
    }
  }

  async function connectWithRetry(endpoint, proc, deadline) {
    while (!shuttingDown && proc.exitCode === null) {
      try {
        const conn = await new Promise((resolve, reject) => {
          const s = net.createConnection(endpoint);
          const onError = (err) => {
            s.removeListener("connect", onConnect);
            s.destroy();
            reject(err);
          };
          const onConnect = () => {
            s.removeListener("error", onError);
            resolve(s);
          };
          s.once("error", onError);
          s.once("connect", onConnect);
        });
        return conn;
      } catch (err) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for mpv JSON IPC readiness: ${err?.message || err}`);
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    throw new Error(`mpv exited before IPC became ready (code ${proc.exitCode ?? "unknown"})`);
  }

  async function ensureStarted() {
    if (shuttingDown) {
      throw new Error("mpv engine is shutting down");
    }
    if (started && child && child.exitCode === null && socket && !socket.destroyed) {
      return;
    }
    if (startPromise) return startPromise;

    startPromise = (async () => {
      const resolved = resolveBinaryPath();
      if (!resolved?.path || !fileExists(resolved.path)) {
        throw new Error(resolved?.configuredPath
          ? `Configured mpv binary not found: ${resolved.configuredPath}`
          : "mpv binary unavailable");
      }

      const info = createIpcEndpoint(process.platform);
      endpointInfo = info;
      stderrTail = "";

      const args = [
        "--no-config",
        "--load-scripts=no",
        "--no-osc",
        "--no-terminal",
        "--msg-level=all=warn",
        "--vid=no",
        "--audio-display=no",
        "--idle=yes",
        "--force-window=no",
        "--keep-open=no",
        "--gapless-audio=yes",
        `--audio-pitch-correction=${currentPreservesPitch ? "yes" : "no"}`,
        "--volume-max=100",
        `--input-ipc-server=${info.endpoint}`,
        ...extraArgs
      ];

      const proc = spawn(resolved.path, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"]
      });
      child = proc;

      let spawnError = null;
      proc.once("error", (err) => {
        spawnError = err;
      });
      proc.stderr?.on("data", (data) => {
        stderrTail = (stderrTail + data.toString("utf8")).slice(-4096);
      });

      proc.once("exit", (code, signal) => {
        const unexpected = !shuttingDown && child === proc;
        if (child === proc) child = null;
        cleanupTransport();
        if (unexpected) {
          const reason = spawnError?.message || stderrTail.trim() || `mpv exited unexpectedly (${signal || code})`;
          activeTrack = null;
          nextTrack = null;
          emit({ type: "crashed", reason });
        }
      });

      const deadline = Date.now() + Math.max(500, Number(readyTimeoutMs) || DEFAULT_READY_TIMEOUT_MS);
      const conn = await connectWithRetry(info.endpoint, proc, deadline);
      if (spawnError) throw spawnError;

      socket = conn;
      started = true;
      conn.on("data", handleSocketChunk);
      conn.once("close", () => {
        if (socket === conn) {
          cleanupTransport();
          if (!shuttingDown && child) {
            try { child.kill(); } catch {}
          }
        }
      });
      conn.on("error", () => undefined);

      await Promise.all([
        sendCommand(["observe_property", 1, "time-pos"]),
        sendCommand(["observe_property", 2, "duration"]),
        sendCommand(["observe_property", 3, "pause"]),
        sendCommand(["observe_property", 4, "speed"]),
        sendCommand(["observe_property", 5, "volume"]),
        sendCommand(["observe_property", 6, "current-ao"]),
        sendCommand(["observe_property", 7, "playlist-pos"])
      ]);
    })()
      .catch((error) => {
        if (child) {
          try { child.kill(); } catch {}
          child = null;
        }
        cleanupTransport();
        throw error;
      })
      .finally(() => {
        startPromise = null;
      });

    return startPromise;
  }

  function validateAudioPath(filePath) {
    const cleanPath = String(filePath || "").trim();
    if (!cleanPath || !path.isAbsolute(cleanPath)) {
      return { ok: false, error: "invalid audio file path" };
    }
    if (!fileExists(cleanPath)) {
      return { ok: false, fileExists: false, error: "audio file not found" };
    }
    if (!isAudioFile(cleanPath)) {
      return { ok: false, fileExists: true, error: "unsupported audio file type" };
    }
    return { ok: true, filePath: cleanPath };
  }

  function getStatus() {
    const resolved = resolveBinaryPath();
    const available = Boolean(resolved?.path && fileExists(resolved.path));
    return {
      ok: true,
      engine: "mpv",
      available,
      running: Boolean(started && child && child.exitCode === null),
      source: resolved?.source || "missing",
      audioDevice: currentAudioDevice,
      reason: available ? "" : (resolved?.configuredPath ? `Configured mpv missing: ${resolved.configuredPath}` : "mpv binary unavailable")
    };
  }

  async function load({
    trackId,
    filePath,
    startSeconds = 0,
    paused = false,
    volume = currentVolumeFraction,
    muted = currentMuted,
    speed = 1.0,
    preservesPitch = true,
    loopFile = currentLoopFile
  } = {}) {
    const check = validateAudioPath(filePath);
    if (!check.ok) return { ok: false, ...check };

    const safeTrackId = String(trackId || check.filePath);
    const safeSpeed = clampSpeed(speed);
    const safeVolume = Math.max(0, Math.min(1, Number.isFinite(Number(volume)) ? Number(volume) : 1));
    const safeMuted = Boolean(muted);
    const safePitch = preservesPitch !== false;
    const safeStart = Number.isFinite(Number(startSeconds)) && Number(startSeconds) > 0 ? Number(startSeconds) : 0;

    currentSpeed = safeSpeed;
    currentPreservesPitch = safePitch;
    currentVolumeFraction = safeVolume;
    currentMuted = safeMuted;
    currentDuration = 0;
    lastTimePosEmitAt = 0;
    desiredPaused = Boolean(paused);
    currentLoopFile = Boolean(loopFile);

    const generation = ++generationCounter;
    nextTrack = null;
    activeTrack = { trackId: safeTrackId, filePath: check.filePath, generation, entryId: 0, loaded: false, pendingSeek: null };

    await ensureStarted();
    await Promise.all([
      sendCommand(["set_property", "pause", Boolean(paused)]),
      sendCommand(["set_property", "loop-file", currentLoopFile ? "inf" : "no"]),
      sendCommand(["set_property", "speed", safeSpeed]),
      sendCommand(["set_property", "audio-pitch-correction", safePitch ? "yes" : "no"]),
      sendCommand(["set_property", "volume", clampVolumePercent(safeVolume)]),
      sendCommand(["set_property", "mute", safeMuted])
    ]);

    const loadArgs = ["loadfile", check.filePath, "replace"];
    if (safeStart > 0) {
      loadArgs.push(-1, `start=${safeStart.toFixed(3)}`);
    }
    const result = await sendCommand(loadArgs);
    if (activeTrack && activeTrack.generation === generation && result && typeof result.playlist_entry_id === "number") {
      activeTrack.entryId = result.playlist_entry_id;
    }
    return {
      ok: true,
      trackId: safeTrackId,
      generation,
      speed: safeSpeed
    };
  }

  async function preloadNext({ trackId, filePath } = {}) {
    if (currentLoopFile) return { ok: false, error: "repeat-one active" };
    const check = validateAudioPath(filePath);
    if (!check.ok) return { ok: false, ...check };
    if (!activeTrack || activeTrack.ended || !started) return { ok: false, error: "no active track to gapless-queue after" };

    const safeTrackId = String(trackId || check.filePath);
    if (nextTrack && nextTrack.trackId === safeTrackId && nextTrack.filePath === check.filePath) {
      return { ok: true, trackId: safeTrackId, generation: nextTrack.generation };
    }

    await trimTrailingPlaylist();
    const generation = ++generationCounter;
    nextTrack = { trackId: safeTrackId, filePath: check.filePath, generation, entryId: 0, starting: false };
    const result = await sendCommand(["loadfile", check.filePath, "append"]);
    if (nextTrack && nextTrack.generation === generation && result && typeof result.playlist_entry_id === "number") {
      nextTrack.entryId = result.playlist_entry_id;
    }
    return { ok: true, trackId: safeTrackId, generation };
  }

  async function clearNext() {
    nextTrack = null;
    if (!started) return { ok: true };
    await trimTrailingPlaylist();
    return { ok: true };
  }

  async function setLoopFile(enabled) {
    currentLoopFile = Boolean(enabled);
    if (currentLoopFile) {
      nextTrack = null;
      if (started) await trimTrailingPlaylist();
    }
    if (started) {
      await sendCommand(["set_property", "loop-file", currentLoopFile ? "inf" : "no"]);
    }
    return { ok: true, loopFile: currentLoopFile };
  }

  async function play() {
    desiredPaused = false;
    await ensureStarted();
    await sendCommand(["set_property", "pause", false]);
    return { ok: true };
  }

  async function pause() {
    desiredPaused = true;
    if (!started) return { ok: true };
    await sendCommand(["set_property", "pause", true]);
    return { ok: true };
  }

  async function seek(seconds) {
    if (!started || !activeTrack) return { ok: false, error: "no active track" };
    const snap = activeTrack;
    const target = Math.max(0, Number.isFinite(Number(seconds)) ? Number(seconds) : 0);
    if (!snap.loaded) {
      snap.pendingSeek = target;
      emit({ type: "seeked", trackId: snap.trackId, generation: snap.generation, value: target });
      return { ok: true, position: target, deferred: true };
    }
    try {
      await sendCommand(["seek", target, "absolute"]);
      emit({ type: "seeked", trackId: snap.trackId, generation: snap.generation, value: target });
      return { ok: true, position: target };
    } catch (error) {
      return { ok: false, error: error?.message || "mpv seek failed" };
    }
  }

  async function setVolume(volumeFraction) {
    const safe = Math.max(0, Math.min(1, Number.isFinite(Number(volumeFraction)) ? Number(volumeFraction) : 1));
    currentVolumeFraction = safe;
    if (!started) return { ok: true };
    await sendCommand(["set_property", "volume", clampVolumePercent(safe)]);
    return { ok: true };
  }

  async function setMuted(muted) {
    currentMuted = Boolean(muted);
    if (!started) return { ok: true };
    await sendCommand(["set_property", "mute", currentMuted]);
    return { ok: true };
  }

  async function setSpeed(speed, preservesPitch = true) {
    currentSpeed = clampSpeed(speed);
    currentPreservesPitch = preservesPitch !== false;
    if (!started) return { ok: true, speed: currentSpeed };
    await Promise.all([
      sendCommand(["set_property", "speed", currentSpeed]),
      sendCommand(["set_property", "audio-pitch-correction", currentPreservesPitch ? "yes" : "no"])
    ]);
    return { ok: true, speed: currentSpeed };
  }

  async function stop() {
    ++generationCounter;
    activeTrack = null;
    nextTrack = null;
    currentDuration = 0;
    desiredPaused = true;
    if (!started) return { ok: true };
    await sendCommand(["stop"]).catch(() => undefined);
    await trimTrailingPlaylist();
    return { ok: true };
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    ++generationCounter;
    activeTrack = null;
    nextTrack = null;
    const proc = child;
    if (started && proc && proc.exitCode === null) {
      await sendCommand(["quit"], 500).catch(() => undefined);
      await new Promise((resolve) => {
        if (!proc || proc.exitCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, SHUTDOWN_GRACE_MS);
        timer.unref?.();
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (proc && proc.exitCode === null) {
      try { proc.kill("SIGKILL"); } catch {}
    }
    child = null;
    cleanupTransport();
  }

  return {
    getStatus,
    ensureStarted,
    load,
    preloadNext,
    clearNext,
    setLoopFile,
    play,
    pause,
    seek,
    setVolume,
    setMuted,
    setSpeed,
    stop,
    shutdown,
    sendCommandForTest: sendCommand,
    getActiveGeneration: () => activeTrack?.generation || 0,
    getActiveTrackId: () => activeTrack?.trackId || "",
    hasRunningProcess: () => Boolean(child && child.exitCode === null),
    hasIpcConnection: () => Boolean(socket && !socket.destroyed && started)
  };
}

module.exports = {
  resolveDefaultMpvPath,
  createMpvPlaybackEngine
};
