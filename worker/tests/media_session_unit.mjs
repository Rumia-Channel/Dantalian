import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import vm from "node:vm";

const sourceUrl = new URL("../../static/js/player/media-session.js", import.meta.url);
const source = await readFile(sourceUrl, "utf8");

// The file must stay a classic script: no ES module syntax anywhere.
test("media-session.js is a classic script", () => {
  assert.doesNotMatch(source, /^\s*(import|export)\b/m, "no top-level import/export");
  assert.doesNotMatch(source, /\bexport\s+(default|const|function|class|\{)/, "no inline export");
});

// A small engine double with the same event contract as PlayerEngine.
function createEngine(initial = {}) {
  const listeners = new Map();
  const calls = [];
  const state = {
    track: initial.track === undefined ? { id: 1, title: "Song" } : initial.track,
    album: initial.album === undefined
      ? { id: 9, title: "Album Title", artist_name: "Artist Name", cover_url: "/images/cover.webp" }
      : initial.album,
    duration: initial.duration ?? 300,
    position: initial.position ?? 0,
    playing: initial.playing ?? false,
  };
  const engine = {
    calls,
    state,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    off(event, fn) {
      const list = listeners.get(event) || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    listenerCount(event) {
      return (listeners.get(event) || []).length;
    },
    emit(event, payload) {
      for (const fn of [...(listeners.get(event) || [])]) fn(payload);
    },
    currentEntry() {
      return state.track ? { track: state.track, album: state.album } : null;
    },
    current() { return state.track; },
    get isPlaying() { return state.playing; },
    getDuration() { return state.duration; },
    getPosition() { return state.position; },
    play() { calls.push("play"); state.playing = true; engine.emit("playstate", true); },
    pause() { calls.push("pause"); state.playing = false; engine.emit("playstate", false); },
    next() { calls.push("next"); return true; },
    prev() { calls.push("prev"); return true; },
    setPosition(seconds) {
      calls.push(["setPosition", seconds]);
      state.position = seconds;
      return true;
    },
  };
  return engine;
}

async function createPage({
  supportedActions = ["play", "pause", "stop", "nexttrack", "previoustrack", "seekto", "seekbackward", "seekforward"],
  withPositionState = true,
  withMediaSession = true,
  href = "https://library.test/music/",
  failActions = [],
} = {}) {
  const handlerCalls = [];
  const attempted = [];
  const positionCalls = [];
  const diagnostics = [];
  const metadataConstructions = [];
  const metadataAssignments = [];
  let metadataValue = null;
  const session = {
    get metadata() { return metadataValue; },
    set metadata(value) { metadataAssignments.push(value); metadataValue = value; },
    playbackState: "none",
    setActionHandler(action, handler) {
      // Like the browser: clearing (null) always works, unsupported actions throw (handler not stored),
      // and actions listed in failActions throw even though they are nominally supported.
      if (handler !== null && (!supportedActions.includes(action) || failActions.includes(action))) {
        attempted.push(action);
        throw new TypeError(`unsupported action ${action}`);
      }
      attempted.push(action);
      handlerCalls.push({ action, handler });
    },
  };
  if (withPositionState) {
    session.setPositionState = (value) => { positionCalls.push({ ...value }); };
  }
  const navigatorStub = { userAgent: "test" };
  if (withMediaSession) navigatorStub.mediaSession = session;

  class MediaMetadataStub {
    constructor(init) {
      metadataConstructions.push(this);
      Object.assign(this, init);
    }
  }

  const sandbox = vm.createContext({
    console,
    URL,
    location: { href },
    navigator: navigatorStub,
    MediaMetadata: MediaMetadataStub,
  });
  vm.runInContext(source, sandbox, { filename: "static/js/player/media-session.js" });

  const call = (expression) => vm.runInContext(expression, sandbox);
  const controllers = [];
  // Returns { controller, engine }; engine is the double the loaded copy is bound to.
  const create = (engine, options) => {
    sandbox.__engine = engine;
    sandbox.__options = options || {};
    const controller = call("new MediaSessionController(__engine, __options)");
    controllers.push(controller);
    return controller;
  };
  const handlerFor = (action) => {
    const entries = handlerCalls.filter((entry) => entry.action === action && entry.handler !== null);
    return entries.length ? entries[entries.length - 1].handler : undefined;
  };
  const clearedActions = () => handlerCalls.filter((entry) => entry.handler === null).map((entry) => entry.action);
  const setup = (engineInitial, options) => {
    const engine = createEngine(engineInitial);
    const controller = create(engine, options);
    return { controller, engine };
  };
  const artifacts = (metadata) => JSON.parse(JSON.stringify(metadata && metadata.artwork));
  return {
    sandbox, call, setup, session, handlerCalls, attempted, positionCalls, diagnostics, handlerFor, clearedActions, artifacts,
    metadataConstructions, metadataAssignments,
  };
}

test("exports the class on the global object and through CommonJS module.exports", async () => {
  const page = await createPage();
  assert.equal(typeof page.call("MediaSessionController"), "function");
  assert.equal(typeof page.sandbox.MediaSessionController, "function");
  assert.equal(typeof page.call("mediaSessionArtworkType"), "function");

  const require = createRequire(import.meta.url);
  const filePath = sourceUrl.pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const loaded = require(filePath);
  assert.equal(typeof loaded.MediaSessionController, "function");
  assert.equal(typeof loaded.mediaSessionArtworkType, "function");
  assert.equal(loaded.mediaSessionArtworkType("/a/b.SVG"), "image/svg+xml");
});

test("registers every action handler individually and survives unsupported actions", async () => {
  const page = await createPage({ supportedActions: ["play", "pause", "nexttrack", "previoustrack", "seekto"] });
  page.setup({}, { diagnostics: (message) => page.diagnostics.push(message) });
  const attempted = page.attempted;
  for (const action of ["play", "pause", "stop", "nexttrack", "previoustrack", "seekto", "seekbackward", "seekforward"]) {
    assert.ok(attempted.includes(action), `${action} was attempted`);
  }
  assert.ok(page.diagnostics.length >= 3, "unsupported actions were reported");
  for (const action of ["play", "pause", "nexttrack", "previoustrack", "seekto"]) {
    assert.equal(typeof page.handlerFor(action), "function", `${action} is wired`);
  }
  assert.equal(page.handlerFor("seekforward"), undefined, "the unsupported action was not registered");
});

test("an action whose registration throws never breaks the remaining ones", async () => {
  const page = await createPage({ failActions: ["stop", "seekbackward"] });
  const { engine } = page.setup({}, { diagnostics: (message) => page.diagnostics.push(message) });
  assert.ok(page.diagnostics.some((message) => message.includes("stop")));
  assert.ok(page.diagnostics.some((message) => message.includes("seekbackward")));
  assert.equal(typeof page.handlerFor("seekforward"), "function");
  page.handlerFor("pause")();
  assert.deepEqual(engine.calls, ["pause"]);
});

test("action handlers drive the engine", async () => {
  const page = await createPage();
  const { engine } = page.setup({ position: 50, duration: 300 });
  page.handlerFor("play")();
  page.handlerFor("nexttrack")();
  page.handlerFor("previoustrack")();
  page.handlerFor("seekto")({ seekTime: 120 });
  page.handlerFor("seekforward")({ seekOffset: 10 });
  page.handlerFor("seekbackward")({ seekOffset: 30 });
  assert.deepEqual(engine.calls, [
    "play", "next", "prev", ["setPosition", 120], ["setPosition", 130], ["setPosition", 100],
  ]);
});

test("seekto clamps to the duration and ignores invalid details", async () => {
  const page = await createPage();
  const { engine } = page.setup({ duration: 200, position: 10 });
  page.handlerFor("seekto")({ seekTime: 9999 });
  page.handlerFor("seekto")({ seekTime: Number.NaN });
  page.handlerFor("seekto")(null);
  page.handlerFor("seekbackward")({ seekOffset: -5 });
  page.handlerFor("seekforward")({ seekOffset: Number.POSITIVE_INFINITY });
  assert.deepEqual(engine.calls, [["setPosition", 200]], "seekTime Infinity/NaN and negative offsets are ignored");
});

test("seekforward/seekbackward use a 10 second fallback only when seekOffset is omitted", async () => {
  const page = await createPage();
  const { engine } = page.setup({ duration: 300, position: 50 });
  page.handlerFor("seekforward")();
  page.handlerFor("seekbackward")();
  page.handlerFor("seekforward")({});
  page.handlerFor("seekbackward")({ seekOffset: undefined });
  page.handlerFor("seekforward")({ seekOffset: null });
  page.handlerFor("seekbackward")(null);
  assert.deepEqual(engine.calls, [
    ["setPosition", 60], ["setPosition", 50],
    ["setPosition", 60], ["setPosition", 50],
    ["setPosition", 60], ["setPosition", 50],
  ]);

  engine.state.position = 295;
  page.handlerFor("seekforward")();
  engine.state.position = 4;
  page.handlerFor("seekbackward")();
  assert.deepEqual(engine.calls.slice(-2), [["setPosition", 300], ["setPosition", 0]]);
});

test("stop pauses and rewinds when the engine has no stop()", async () => {
  const page = await createPage();
  const { engine } = page.setup({ position: 42, duration: 300, playing: true });
  page.handlerFor("stop")();
  assert.deepEqual(engine.calls, ["pause", ["setPosition", 0]]);
});

test("trackchange publishes metadata with an absolute URL and inferred MIME type", async () => {
  const page = await createPage();
  const { engine } = page.setup();
  const metadata = page.session.metadata;
  assert.equal(metadata.title, "Song");
  assert.equal(metadata.artist, "Artist Name");
  assert.equal(metadata.album, "Album Title");
  assert.deepEqual(page.artifacts(metadata), [
    { src: "https://library.test/images/cover.webp", type: "image/webp" },
  ]);
  page.session.metadata = null;
  engine.state.track = { id: 2, title: "Other" };
  engine.emit("trackchange", { id: 2, title: "Other" });
  assert.equal(page.session.metadata.title, "Other");
});

test("metadata is reused across state transitions and only recreated when its content changes", async () => {
  const page = await createPage();
  const { controller, engine } = page.setup();
  const initialMetadata = page.session.metadata;
  const constructed = page.metadataConstructions.length;
  const assigned = page.metadataAssignments.length;
  const assertReused = (message) => {
    assert.equal(page.metadataConstructions.length, constructed, `${message}: no new MediaMetadata`);
    assert.equal(page.metadataAssignments.length, assigned, `${message}: no metadata reassignment`);
    assert.equal(page.session.metadata, initialMetadata, `${message}: the original instance stays installed`);
  };

  engine.state.playing = true;
  engine.emit("playstate", true);
  engine.emit("statechange", { state: "playing", previousState: "paused", playRequested: true });
  engine.emit("statechange", { state: "buffering", previousState: "playing", playRequested: true });
  controller.sync();
  engine.emit("trackchange", engine.state.track);
  assertReused("same track across state transitions");

  engine.state.track = { id: 2, title: "Other" };
  engine.emit("trackchange", engine.state.track);
  assert.equal(page.metadataConstructions.length, constructed + 1, "a new track constructs one new metadata object");
  assert.equal(page.metadataAssignments.length, assigned + 1, "the new metadata is assigned once");
  assert.notEqual(page.session.metadata, initialMetadata);
  assert.equal(page.session.metadata.title, "Other");

  const changedMetadata = page.session.metadata;
  engine.emit("playstate", false);
  controller.sync();
  assert.equal(page.metadataConstructions.length, constructed + 1);
  assert.equal(page.metadataAssignments.length, assigned + 1);
  assert.equal(page.session.metadata, changedMetadata);

  engine.state.album.cover_url = "/images/other-cover.png";
  engine.emit("trackchange", engine.state.track);
  assert.equal(page.metadataConstructions.length, constructed + 2, "changed artwork refreshes metadata");
  assert.deepEqual(page.artifacts(page.session.metadata), [
    { src: "https://library.test/images/other-cover.png", type: "image/png" },
  ]);
});

test("getArtistName / getCoverUrl overrides and MIME inference per extension", async () => {
  const cases = [
    ["cover.png", "image/png"],
    ["cover.webp", "image/webp"],
    ["cover.svg", "image/svg+xml"],
    ["cover.jpeg", "image/jpeg"],
    ["cover.jpg", "image/jpeg"],
    ["cover.unknown", undefined],
    ["no-extension", undefined],
  ];
  for (const [file, type] of cases) {
    const page = await createPage({ href: "https://library.test/music/player?x=1" });
    page.setup({}, {
      getArtistName: (album) => `${album.title} / custom`,
      getCoverUrl: () => `/images/${file}`,
    });
    assert.equal(page.session.metadata.artist, "Album Title / custom");
    assert.deepEqual(page.artifacts(page.session.metadata), [
      { src: `https://library.test/images/${file}`, ...(type ? { type } : {}) },
    ]);
  }
});

test("no cover produces an empty artwork list", async () => {
  const page = await createPage();
  page.setup({ album: { id: 1, title: "No Art" } });
  assert.deepEqual(page.artifacts(page.session.metadata), []);
  assert.equal(page.session.metadata.album, "No Art");
});

test("playstate drives playbackState and empty resets it", async () => {
  const page = await createPage();
  const { engine } = page.setup();
  assert.equal(page.session.playbackState, "paused");
  engine.emit("playstate", true);
  assert.equal(page.session.playbackState, "playing");
  engine.emit("playstate", false);
  assert.equal(page.session.playbackState, "paused");
  engine.state.track = null;
  engine.state.album = null;
  engine.emit("empty", true);
  assert.equal(page.session.metadata, null);
  assert.equal(page.session.playbackState, "none");
  engine.emit("playstate", true);
  assert.equal(page.session.playbackState, "none", "no track means none, never playing");
});

test("infinite duration is never published", async () => {
  const page = await createPage();
  const { engine } = page.setup({ duration: 300, position: 20 });
  const before = page.positionCalls.length;
  engine.state.duration = Number.POSITIVE_INFINITY;
  engine.emit("duration", Number.POSITIVE_INFINITY);
  assert.equal(page.positionCalls.length, before);
});

test("position state guards NaN, unknown and out-of-range values", async () => {
  const page = await createPage();
  const { engine } = page.setup({ duration: 300, position: 20 });
  const start = page.positionCalls.length;

  engine.state.duration = 0;
  engine.state.position = 10;
  engine.emit("duration", 0);
  assert.equal(page.positionCalls.length, start, "duration <= 0 is skipped");

  engine.state.duration = 300;
  engine.state.position = Number.NaN;
  engine.emit("duration", 300);
  assert.equal(page.positionCalls.length, start + 1);
  assert.equal(page.positionCalls.at(-1).duration, 300);
  assert.equal(page.positionCalls.at(-1).position, 0, "NaN position falls back to 0");

  engine.state.position = 500;
  engine.emit("time", 500);
  assert.equal(page.positionCalls.at(-1).position, 300, "position is clamped to the duration");
});

test("time events are throttled but duration and playstate are immediate", async () => {
  const page = await createPage();
  const { engine } = page.setup({ duration: 300, position: 0 });
  const offset = () => page.positionCalls.length - start;
  const start = page.positionCalls.length;
  engine.state.position = 1;
  engine.emit("time", 1);
  assert.equal(offset(), 1, "the first time tick is always published");
  assert.equal(page.positionCalls.at(-1).position, 1);
  engine.state.position = 2;
  engine.emit("time", 2);
  assert.equal(offset(), 1, "a second tick inside the 1s window is throttled");
  engine.emit("duration", 300);
  assert.equal(offset(), 2, "duration bypasses throttling");
  engine.emit("playstate", true);
  assert.equal(offset(), 3, "playstate bypasses throttling");
});

test("sync() updates state without recreating metadata or re-registering handlers", async () => {
  const page = await createPage();
  const { controller, engine } = page.setup();
  const initialMetadata = page.session.metadata;
  const constructed = page.metadataConstructions.length;
  const assigned = page.metadataAssignments.length;
  const registrations = page.handlerCalls.length;
  engine.state.position = 61;
  engine.state.playing = true;
  controller.sync();
  assert.equal(page.session.metadata, initialMetadata, "the installed metadata instance is kept");
  assert.equal(page.metadataConstructions.length, constructed, "sync() does not construct MediaMetadata");
  assert.equal(page.metadataAssignments.length, assigned, "sync() does not reassign metadata");
  assert.equal(page.handlerCalls.length, registrations, "no duplicate registrations");
  assert.equal(page.positionCalls.at(-1).position, 61);
  assert.equal(page.session.playbackState, "playing");
});

test("dispose() unsubscribes engine listeners and clears every handler", async () => {
  const page = await createPage();
  const { controller, engine } = page.setup();
  const events = ["trackchange", "playstate", "statechange", "duration", "time", "empty"];
  for (const event of events) assert.equal(engine.listenerCount(event), 1, `${event} subscribed`);
  controller.dispose();
  for (const event of events) assert.equal(engine.listenerCount(event), 0, `${event} unsubscribed`);
  assert.deepEqual(
    page.clearedActions().sort(),
    ["nexttrack", "pause", "play", "previoustrack", "seekbackward", "seekforward", "seekto", "stop"],
  );
  assert.equal(page.session.metadata, null);
  assert.equal(page.session.playbackState, "none");
  const before = page.positionCalls.length;
  engine.emit("playstate", true);
  controller.dispose();
  assert.equal(page.positionCalls.length, before, "further events and dispose() are ignored");
});

test("works without navigator.mediaSession", async () => {
  const page = await createPage({ withMediaSession: false });
  const { controller, engine } = page.setup();
  assert.equal(engine.listenerCount("time"), 1, "still subscribed while active");
  controller.sync();
  assert.deepEqual(engine.calls, [], "no action handlers exist without mediaSession");
  controller.dispose();
  assert.equal(engine.listenerCount("time"), 0, "dispose unsubscribes");
});

test("degrades gracefully when setPositionState is missing", async () => {
  const page = await createPage({ withPositionState: false });
  const { controller, engine } = page.setup();
  page.handlerFor("seekto")({ seekTime: 30 });
  assert.deepEqual(engine.calls, [["setPosition", 30]]);
  assert.equal(page.positionCalls.length, 0);
  controller.dispose();
});

test("engine and option callbacks that throw never break the controller", async () => {
  const page = await createPage();
  const diagnostics = (message) => page.diagnostics.push(message);
  const engine = createEngine();
  engine.getDuration = () => { throw new Error("duration exploded"); };
  page.setup(engine, {
    diagnostics,
    getArtistName: () => { throw new Error("artist exploded"); },
    getCoverUrl: () => { throw new Error("cover exploded"); },
  });
  // The album still provides the artist fallback, and the artwork is absent rather than fatal.
  assert.equal(page.session.metadata.artist, "Artist Name");
  assert.deepEqual(page.artifacts(page.session.metadata), []);
  page.handlerFor("seekto")({ seekTime: 30 });
  assert.ok(page.diagnostics.length >= 2, "each failure was reported");
});
// The 1s throttle is module-local timing, so verify it in isolation with a controlled clock. The
// controller loads into its own vm context (which has its own `performance`), and the time ticks are
// delivered through the subscriber list the controller registered on the double.
test("time ticks inside the 1s window are throttled", async () => {
  let clock = 0;
  const positions = [];
  const timeListeners = [];
  const session = { setActionHandler() {}, setPositionState(value) { positions.push(value.position); } };
  const engine = {
    position: 0,
    on(event, fn) { if (event === "time") timeListeners.push(fn); },
    currentEntry() { return { track: { title: "S" }, album: { title: "A" } }; },
    current() { return { title: "S" }; },
    isPlaying: false,
    getDuration() { return 300; },
    getPosition() { return this.position; },
    setPosition(value) { this.position = value; },
  };
  const sandbox = vm.createContext({
    URL,
    location: { href: "https://library.test/" },
    navigator: { mediaSession: session },
    performance: { now: () => clock },
    MediaMetadata: class { constructor(init) { Object.assign(this, init); } },
  });
  vm.runInContext(source, sandbox, { filename: "static/js/player/media-session.js" });
  sandbox.__engine = engine;
  vm.runInContext("new MediaSessionController(__engine)", sandbox);
  assert.equal(timeListeners.length, 1, "the controller subscribed to time");
  const afterCtor = positions.length;

  clock = 1000;
  engine.position = 1;
  timeListeners[0](1);
  assert.equal(positions.length, afterCtor + 1, "the first tick is published");
  assert.equal(positions.at(-1), 1);

  clock = 1400;
  engine.position = 1.4;
  timeListeners[0](1.4);
  assert.equal(positions.length, afterCtor + 1, "a tick 400ms later is throttled");

  clock = 2100;
  engine.position = 2.1;
  timeListeners[0](2.1);
  assert.equal(positions.length, afterCtor + 2, "a tick more than a second later is published");
  assert.equal(positions.at(-1), 2.1);
});
