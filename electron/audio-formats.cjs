"use strict";

const path = require("node:path");

const DIRECT_AUDIO_EXTENSIONS = new Set([
  ".mp3", ".flac", ".fla", ".wav", ".ogg", ".oga", ".opus",
  ".m4a", ".m4b", ".m4r", ".aac", ".webm"
]);

const ALWAYS_TRANSCODE_EXTENSIONS = new Set([
  ".aiff", ".aif", ".aifc",
  ".ape", ".wv", ".mpc", ".mp+", ".mpp", ".tta", ".tak", ".alac",
  ".wma", ".asf", ".dsf", ".dff", ".mka",
  ".ac3", ".eac3", ".dts",
  ".mp2", ".mp1", ".mpa", ".spx",
  ".caf", ".au", ".snd", ".amr", ".3ga",
  ".w64", ".rf64", ".bwf", ".shn"
]);

const PROBE_CONTAINER_EXTENSIONS = new Set([
  ".m4a", ".m4b", ".m4r", ".wav", ".ogg", ".oga", ".webm"
]);

const AUDIO_EXTENSIONS = new Set([
  ...DIRECT_AUDIO_EXTENSIONS,
  ...ALWAYS_TRANSCODE_EXTENSIONS
]);

const AUDIO_PICKER_EXTENSIONS = [...AUDIO_EXTENSIONS].map((ext) => ext.slice(1));

const MIME_BY_EXTENSION = Object.freeze({
  ".mp3": "audio/mpeg",
  ".mp1": "audio/mpeg",
  ".mp2": "audio/mpeg",
  ".mpa": "audio/mpeg",
  ".wav": "audio/wav",
  ".w64": "audio/wav",
  ".rf64": "audio/wav",
  ".bwf": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".spx": "audio/ogg",
  ".flac": "audio/flac",
  ".fla": "audio/flac",
  ".m4a": "audio/mp4",
  ".m4b": "audio/mp4",
  ".m4r": "audio/mp4",
  ".aac": "audio/aac",
  ".alac": "audio/mp4",
  ".webm": "audio/webm",
  ".mka": "audio/x-matroska",
  ".aiff": "audio/aiff",
  ".aif": "audio/aiff",
  ".aifc": "audio/aiff",
  ".wma": "audio/x-ms-wma",
  ".asf": "audio/x-ms-asf",
  ".ape": "audio/x-ape",
  ".wv": "audio/x-wavpack",
  ".mpc": "audio/x-musepack",
  ".mp+": "audio/x-musepack",
  ".mpp": "audio/x-musepack",
  ".tta": "audio/x-tta",
  ".tak": "audio/x-tak",
  ".dsf": "audio/x-dsf",
  ".dff": "audio/x-dff",
  ".ac3": "audio/ac3",
  ".eac3": "audio/eac3",
  ".dts": "audio/vnd.dts",
  ".caf": "audio/x-caf",
  ".au": "audio/basic",
  ".snd": "audio/basic",
  ".amr": "audio/amr",
  ".3ga": "audio/3gpp",
  ".shn": "audio/x-shorten"
});

function extensionOf(filePath) {
  return path.extname(String(filePath || "")).toLowerCase();
}

function isAudioFilePath(filePath) {
  return AUDIO_EXTENSIONS.has(extensionOf(filePath));
}

function needsAlwaysTranscode(filePath) {
  return ALWAYS_TRANSCODE_EXTENSIONS.has(extensionOf(filePath));
}

function needsContainerProbe(filePath) {
  return PROBE_CONTAINER_EXTENSIONS.has(extensionOf(filePath));
}

function audioContentTypeForExtension(ext) {
  return MIME_BY_EXTENSION[String(ext || "").toLowerCase()] || "application/octet-stream";
}

module.exports = {
  DIRECT_AUDIO_EXTENSIONS,
  ALWAYS_TRANSCODE_EXTENSIONS,
  PROBE_CONTAINER_EXTENSIONS,
  AUDIO_EXTENSIONS,
  AUDIO_PICKER_EXTENSIONS,
  isAudioFilePath,
  needsAlwaysTranscode,
  needsContainerProbe,
  audioContentTypeForExtension
};
