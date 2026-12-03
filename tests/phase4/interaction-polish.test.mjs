import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
function compile(file, dependencies = {}) {
  const exports = {};
  const js = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  runInNewContext(js, { exports, setTimeout, clearTimeout, require: name => name in dependencies ? dependencies[name] : require(name) });
  return exports;
}

test("menu typeahead cycles matches, refines prefixes and handles empty menus", () => {
  const { findMenuMatch } = compile("src/shared/hooks/useMenuTypeahead.ts");
  const labels = ["Play now", "Play next", "Add to queue", "Add to playlist"];
  assert.equal(findMenuMatch(labels, 0, "a"), 2);
  assert.equal(findMenuMatch(labels, 2, "a"), 3);
  assert.equal(findMenuMatch(labels, 3, "a"), 2);
  assert.equal(findMenuMatch(labels, 2, "add to p"), 3);
  assert.equal(findMenuMatch(labels, 1, "PLAY N"), 1);
  assert.equal(findMenuMatch(labels, 0, "missing"), -1);
  assert.equal(findMenuMatch([], -1, "a"), -1);
});

test("shared icon buttons retain names, form safety and disabled semantics", () => {
  const appearance = compile("src/shared/appearance/appearance.tsx", {
    "../../vendor/liquid-glass/localtify-optics": compile("src/vendor/liquid-glass/localtify-optics.ts"),
  });
  const glassButton = compile("src/vendor/liquid-glass/glass-button.tsx", {
    "@ui-sdk/react/button": { Button: props => React.createElement("button", props) },
    "./glass-layer-slot": { GlassLayerSlot: () => null },
  });
  const opticalButton = compile("src/shared/appearance/OpticalButton.tsx", {
    "./appearance": appearance,
    "../../vendor/liquid-glass/glass-button": glassButton,
  });
  const { IconButton } = compile("src/shared/ui/IconButton.tsx", { "./icon-button.css": {}, "../appearance/OpticalButton": opticalButton });
  const html = renderToStaticMarkup(React.createElement(IconButton, { "aria-label": "Shuffle", "aria-pressed": true, disabled: true, className: "transport" }));
  assert.match(html, /type="button"/);
  assert.match(html, /aria-label="Shuffle"/);
  assert.match(html, /title="Shuffle"/);
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /ltIconButton transport/);
});

test("import progress reflects the combined picker and import operation without claiming rollback", () => {
  const { ImportProgress } = compile("src/features/library/ImportProgress.tsx", {
    "../covers/Cover": { Cover: () => null },
    "../../shared/ui/LocaltifyViewUi": { MascotStateArt: () => null },
    "../../shared/appearance/OpticalCard": { OpticalCard: props => React.createElement("div", props) },
    "./import-progress.css": {}
  });
  const state = { active: true, phase: "scanning", message: "Choose audio files to add to your library.", count: 0, preview: [] };
  const render = patch => renderToStaticMarkup(React.createElement(ImportProgress, { state: { ...state, ...patch } }));
  assert.doesNotMatch(render({ active: false }), /importPanel|Choose audio files/);
  assert.match(render({}), /Import music/);
  assert.match(render({}), /Choose audio files/);
  assert.match(render({}), /<progress[^>]*aria-label="Importing music"/);
  assert.match(render({ phase: "success", count: 1, message: "" }), /Import complete/);
  assert.match(render({ phase: "success", message: "" }), /No tracks added/);
  const error = render({ phase: "error", message: "Could not read the folder" });
  assert.match(error, /Couldn’t import music/);
  assert.match(error, /Could not read the folder/);
  assert.doesNotMatch(error, /safe rollback/);
});

test("failed or aborted GPU compilation releases the registered view", async () => {
  const {compileGlassView}=compile("src/vendor/liquid-glass/controls/glass/viewCompilation.ts");
  let releases=0;
  const release=()=>{ releases++; };
  const failure=new AbortController();
  await assert.rejects(compileGlassView(async()=>{throw new Error("shader failed");},release,failure.signal),/shader failed/);
  assert.equal(releases,1);
  const cancelled=new AbortController();
  const pending=compileGlassView(()=>new Promise(()=>{}),release,cancelled.signal);
  cancelled.abort();
  await assert.rejects(pending,/cancelled/);
  assert.equal(releases,2);
  await compileGlassView(async()=>{},release,new AbortController().signal);
  assert.equal(releases,2,"successful views remain registered until their owner releases them");
});

test("library track rows play on single click, ignore inner controls/double-clicks, and respect selection mode", () => {
  const noop = () => null;
  const { shouldIgnoreTrackRowClick, handleTrackRowActivate, SongRowItem } = compile("src/features/library/components/SongRows.tsx", {
    "./trackPointerSession": { trackReorderDirection: () => null },
    "./TrackRow": {
      TrackRow: ({ children, ...props }) => React.createElement("article", props, children),
      TrackIndex: noop,
      TrackLike: noop,
      TrackAdd: noop,
      TrackDuration: ({ formatted }) => React.createElement("span", null, formatted)
    },
    "lucide-react": { GripVertical: noop },
    "../../../shared/hooks/usePageVirtualizer": { usePageVirtualizer: () => ({}) },
    "../../covers/Cover": { Cover: noop },
    "../../../shared/ui/LocaltifyViewUi": { MascotStateArt: noop },
    "../../../shared/utils/format": { formatTime: () => "3:20" },
    "../TrackMetadata": { TrackMetadata: noop }
  });

  const makeTarget = (matchedSelector = "") => ({
    closest: (selector) => (matchedSelector && selector.includes(matchedSelector) ? {} : null)
  });

  // Single left click on non-interactive row content (e.g., duration span / row surface) triggers play
  assert.equal(shouldIgnoreTrackRowClick({ button: 0, detail: 1, defaultPrevented: false, target: makeTarget("") }), false);
  // Double click or non-primary button or interactive child is ignored
  assert.equal(shouldIgnoreTrackRowClick({ button: 0, detail: 2, defaultPrevented: false, target: makeTarget("") }), true);
  assert.equal(shouldIgnoreTrackRowClick({ button: 2, detail: 1, defaultPrevented: false, target: makeTarget("") }), true);
  assert.equal(shouldIgnoreTrackRowClick({ button: 0, detail: 1, defaultPrevented: true, target: makeTarget("") }), true);
  for (const selector of ["button", "input", '[role="menuitem"]', '[role="checkbox"]', ".songRowDragHandle"]) {
    assert.equal(shouldIgnoreTrackRowClick({ button: 0, detail: 1, defaultPrevented: false, target: makeTarget(selector) }), true);
  }

  const calls = [];
  handleTrackRowActivate("song-1", (id, play) => calls.push(["play", id, play]));
  handleTrackRowActivate("song-1", (id, play) => calls.push(["play", id, play]), (id) => calls.push(["toggle", id]));
  assert.deepEqual(calls, [["play", "song-1", true], ["toggle", "song-1"]]);

  const played = [];
  const rowEl = SongRowItem.type({
    song: { id: "song-42", title: "Track 42", artist: "Artist", duration: 200, fileExists: true },
    index: 0,
    active: false,
    isPlaying: false,
    isDragging: false,
    isDropTarget: false,
    libraryDropSide: "before",
    draggedSongTitle: "",
    onSelectSong: (id, shouldPlay) => played.push([id, shouldPlay]),
    onToggleLike: noop,
    onOpenPlaylistPicker: noop,
    onStartSongDrag: noop,
    onDragOverSong: noop,
    onDragLeaveSong: noop,
    onDropSong: noop,
    onDragEnd: noop
  });
  rowEl.props.onClick({ button: 0, detail: 1, defaultPrevented: false, target: makeTarget("") });
  rowEl.props.onClick({ button: 0, detail: 2, defaultPrevented: false, target: makeTarget("") });
  rowEl.props.onClick({ button: 0, detail: 1, defaultPrevented: false, target: makeTarget("button") });
  assert.deepEqual(played, [["song-42", true]]);

  const app = fs.readFileSync("src/App.tsx", "utf8");
  const selectFn = app.slice(app.indexOf("async function selectSong("), app.indexOf("function requestLibraryGridSongSelect("));
  assert.match(selectFn, /if \(!audio\.ended && \(!audio\.paused \|\| pendingPlayRef\.current\)\) \{\s*return;\s*\}/);
  assert.match(selectFn, /if \(audio\.ended\) \{[\s\S]*audio\.currentTime = 0;/);
});
