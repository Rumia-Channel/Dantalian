import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const engineSource = await readFile(new URL("../../static/js/player/engine.js", import.meta.url), "utf8");
const mediaSessionSource = await readFile(new URL("../../static/js/player/media-session.js", import.meta.url), "utf8");
const audiobookProgressSource = await readFile(new URL("../../static/js/player/audiobook-progress.js", import.meta.url), "utf8");
const runtimeSource = await readFile(new URL("../../static/js/player/runtime.js", import.meta.url), "utf8");
const queueSnapshotSource = await readFile(new URL("../../static/js/player/queue-snapshot.js", import.meta.url), "utf8");

async function flush(rounds = 3) {
  for (let i = 0; i < rounds; i += 1) await new Promise(setImmediate);
}

function makeTracks(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    title: `Track ${i + 1}`,
    file_hash: `track-${i + 1}.wav`,
    disc_number: 1,
    track_number: i + 1,
  }));
}

function makePrefetchManager({ resolved = new Map(), fallback = null } = {}) {
  return {
    scheduleCalls: [],
    takeResolvedCalls: [],
    fallbackCalls: [],
    invalidated: 0,
    disposed: false,
    schedule(entries) { this.scheduleCalls.push(entries.map((entry) => entry.track.id)); },
    takeResolved(entry) {
      this.takeResolvedCalls.push(entry.track.id);
      const value = resolved.get(entry.track.id);
      return typeof value === "function" ? value(entry) : (value || null);
    },
    resolveSyncFallback(entry) {
      this.fallbackCalls.push(entry.track.id);
      return typeof fallback === "function" ? fallback(entry) : fallback;
    },
    invalidateAll() { this.invalidated += 1; },
    invalidateFileHash() {},
    dispose() { this.disposed = true; },
  };
}

function createRuntimePage({
  hidden = false,
  initiallyBuffered = true,
  audioSourceSelection,
  audioSourceSelectionSync,
  audioSourceCandidates,
  getCachedAudioSource,
  releaseCachedAudioSource,
  prefetchManager = null,
  engineOptions = {},
  mediaSession = false,
  localStorage = null,
  // "player": queue-snapshot.js + runtime.js を sandbox へ読み込む (最終キュー snapshot のテスト用)。
  // "runtime": runtime.js だけを読み込む (PlayerQueueSnapshot グローバルが無い環境のテスト用)。
  runtimeScripts = null,
} = {}) {
  const ops = [];
  const elements = [];
  const timers = [];
  const diagnostics = [];
  let nextTimerId = 1;
  let rejectPlayCount = 0;

  const fakeSetTimeout = (fn, ms) => {
    const timer = { id: nextTimerId++, fn, ms, cleared: false };
    timers.push(timer);
    return timer.id;
  };
  const fakeClearTimeout = (id) => {
    const timer = timers.find((entry) => entry.id === id);
    if (timer) timer.cleared = true;
  };

  class TestAudio extends EventTarget {
    constructor() {
      super();
      this._src = "";
      this.currentSrc = "";
      this.crossOrigin = null;
      this.preload = "metadata";
      this.paused = true;
      this.ended = false;
      this.muted = false;
      this.currentTime = 0;
      this.duration = 30;
      this.playbackRate = 1;
      this.error = null;
      this.volume = 1;
      this.readyState = initiallyBuffered ? 4 : 0;
      this.buffered = initiallyBuffered
        ? { length: 1, start: () => 0, end: () => 30 }
        : { length: 0, start: () => 0, end: () => 0 };
      elements.push(this);
    }
    get src() { return this._src; }
    set src(value) {
      this._src = String(value || "");
      this.currentSrc = this._src;
      this.error = null;
      ops.push(`src:${this._src}`);
      this.ended = false;
      this.readyState = initiallyBuffered ? 4 : 0;
      this.buffered = initiallyBuffered
        ? { length: 1, start: () => 0, end: () => 30 }
        : { length: 0, start: () => 0, end: () => 0 };
    }
    load() { ops.push("load"); }
    removeAttribute(name) {
      if (name !== "src") return;
      ops.push("removeSrc");
      this._src = "";
      this.currentSrc = "";
    }
    pause() {
      ops.push("pause");
      if (!this.paused || !this.ended) {
        this.paused = true;
        queueMicrotask(() => this.dispatchEvent(new Event("pause")));
      } else {
        this.paused = true;
      }
    }
    play() {
      ops.push("play");
      if (rejectPlayCount > 0) {
        rejectPlayCount -= 1;
        return Promise.reject(Object.assign(new Error("play rejected"), { name: "NotAllowedError" }));
      }
      this.paused = false;
      this.ended = false;
      queueMicrotask(() => {
        if (!this.paused && !this.error) {
          this.dispatchEvent(new Event("play"));
          this.dispatchEvent(new Event("playing"));
        }
      });
      return Promise.resolve();
    }
    end() {
      ops.push("end");
      this.ended = true;
      this.paused = true;
      this.dispatchEvent(new Event("ended"));
    }
    emitError() {
      this.error = { code: 4 };
      this.dispatchEvent(new Event("error"));
    }
    emitCanPlay(seconds = 30) {
      this.readyState = 4;
      this.buffered = { length: 1, start: () => 0, end: () => seconds };
      this.dispatchEvent(new Event("canplay"));
    }
  }

  const documentTarget = new EventTarget();
  let documentHidden = hidden;
  Object.defineProperty(documentTarget, "hidden", { get: () => documentHidden });
  Object.defineProperty(documentTarget, "visibilityState", { get: () => (documentHidden ? "hidden" : "visible") });
  const windowTarget = new EventTarget();
  windowTarget.location = { href: "https://library.test/music/" };

  const mediaSessionStub = mediaSession ? {
    metadata: null,
    playbackState: "none",
    handlers: new Map(),
    positionStates: [],
    setActionHandler(action, handler) { this.handlers.set(action, handler); },
    setPositionState(value) { this.positionStates.push(value); },
  } : undefined;
  const navigatorStub = {
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
    platform: "Linux x86_64",
    maxTouchPoints: 0,
    userActivation: { isActive: false },
  };
  if (mediaSessionStub) navigatorStub.mediaSession = mediaSessionStub;

  class MediaMetadataStub {
    constructor(init) { Object.assign(this, init); }
  }

  const diagnosticsSink = {
    record(event, fields) {
      diagnostics.push({ event, fields: fields && typeof fields === "object" ? { ...fields } : fields });
    },
  };

  const sandbox = vm.createContext({
    Audio: TestAudio,
    URL,
    Event,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    queueMicrotask,
    document: documentTarget,
    window: windowTarget,
    location: windowTarget.location,
    navigator: navigatorStub,
    MediaMetadata: MediaMetadataStub,
    localStorage,
    audioSourceSelection,
    audioSourceSelectionSync,
    audioSourceCandidates,
    getCachedAudioSource,
    releaseCachedAudioSource,
  });
  sandbox.__engineOptions = {
    diagnostics: diagnosticsSink,
    prefetchManager,
    ...engineOptions,
  };
  vm.runInContext(engineSource, sandbox, { filename: "static/js/player/engine.js" });
  const engine = vm.runInContext("new PlayerEngine(__engineOptions)", sandbox);
  if (mediaSessionSource) {
    vm.runInContext(mediaSessionSource, sandbox, { filename: "static/js/player/media-session.js" });
    vm.runInContext(audiobookProgressSource, sandbox, { filename: "static/js/player/audiobook-progress.js" });
  }
  if (runtimeScripts === "player" || runtimeScripts === "runtime") {
    if (runtimeScripts === "player") {
      vm.runInContext(queueSnapshotSource, sandbox, { filename: "static/js/player/queue-snapshot.js" });
    }
    vm.runInContext(runtimeSource, sandbox, { filename: "static/js/player/runtime.js" });
  }

  return {
    engine,
    sandbox,
    ops,
    elements,
    timers,
    diagnostics,
    audio: elements[0],
    documentTarget,
    windowTarget,
    mediaSessionStub,
    setHidden(value) {
      documentHidden = Boolean(value);
      documentTarget.dispatchEvent(new Event("visibilitychange"));
    },
    rejectNextPlays(count = 1) { rejectPlayCount += count; },
    timerCount() { return timers.filter((timer) => !timer.cleared).length; },
    createMediaSessionController(options = {}) {
      sandbox.__engine = engine;
      sandbox.__controllerOptions = options;
      return vm.runInContext("new MediaSessionController(__engine, __controllerOptions)", sandbox);
    },
    createAudiobookProgress(options = {}) {
      sandbox.__engine = engine;
      sandbox.__progressOptions = options;
      return vm.runInContext("new AudiobookProgressManager(__engine, __progressOptions)", sandbox);
    },
  };
}

function eventNames(diagnostics) {
  return diagnostics.map((entry) => entry.event);
}

test("constructor defaults, state machine payload, on unsubscribe and off", async () => {
  const page = createRuntimePage();
  const { engine } = page;
  assert.equal(engine.state, "idle");
  assert.equal(engine.outputMode, "native");
  assert.equal(engine.effectiveOutputMode, "native");
  assert.equal(engine.playRequested, false);
  assert.equal(engine.userPaused, false);

  const stateEvents = [];
  const unsubscribe = engine.on("statechange", (event) => stateEvents.push(event));
  engine.loadQueue(makeTracks(2));
  await flush();
  assert.ok(stateEvents.length >= 2);
  assert.deepEqual(Object.keys(stateEvents[0]).sort(), ["index", "playRequested", "previousState", "state", "track"]);
  assert.equal(stateEvents.at(-1).state, "paused");

  unsubscribe();
  const before = stateEvents.length;
  engine.play();
  await flush();
  assert.equal(stateEvents.length, before, "unsubscribed listener must not run");

  const queueEvents = [];
  const listener = (event) => queueEvents.push(event);
  engine.on("queuechange", listener);
  engine.off("queuechange", listener);
  engine.loadQueue(makeTracks(1));
  assert.equal(queueEvents.length, 0, "off must remove the listener");
});

test("ended advance consumes a prefetched source synchronously without pause, await, or timer", async () => {
  const resolved = new Map([
    [2, { urls: ["blob:prefetched-next", "/fallback/track-2"], sizes: [100, 200], cachedUrl: "blob:prefetched-next", cachedFormat: "opus" }],
  ]);
  const prefetchManager = makePrefetchManager({ resolved });
  let apiCalls = 0;
  let idbCalls = 0;
  const page = createRuntimePage({
    prefetchManager,
    audioSourceSelection: async () => { apiCalls += 1; return { urls: ["/api-track"], sizes: [] }; },
    getCachedAudioSource: async () => { idbCalls += 1; return null; },
  });
  const { engine, audio } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  assert.equal(engine.state, "playing");

  page.ops.length = 0;
  apiCalls = 0;
  idbCalls = 0;
  const timerCount = page.timers.length;
  audio.end();

  assert.equal(engine.index, 1, "advance happens in the ended event's synchronous turn");
  assert.equal(audio.src, "blob:prefetched-next");
  assert.deepEqual(page.ops, ["end", "src:blob:prefetched-next", "load", "play"], "critical path swaps src, re-arms the media element with load(), then calls play without pause or timer");
  assert.equal(apiCalls, 0, "no playability API await in the critical path");
  assert.equal(idbCalls, 0, "no IndexedDB await in the critical path");
  assert.equal(page.timers.length, timerCount, "no deadline timer is needed for the synchronous switch");
  assert.deepEqual(prefetchManager.takeResolvedCalls.at(-1), 2);
  assert.ok(prefetchManager.scheduleCalls.at(-1).length > 0, "multi-track prefetch is scheduled after play");
  assert.ok(eventNames(page.diagnostics).includes("prefetch_hit"));
  assert.ok(eventNames(page.diagnostics).includes("auto_advance"));

  await flush();
  assert.equal(engine.state, "playing");
});

test("hidden ended advance uses the synchronous fallback when nothing was prefetched", async () => {
  let fallbackCalls = 0;
  let apiCalls = 0;
  const page = createRuntimePage({
    audioSourceSelection: async () => { apiCalls += 1; return { urls: ["/async-never-critical"], sizes: [] }; },
    audioSourceCandidates: (track) => { fallbackCalls += 1; return [`/sync/${track.file_hash}`]; },
  });
  const { engine, audio } = page;
  engine.loadQueue(makeTracks(2));
  engine.play();
  await flush();
  page.setHidden(true);

  page.ops.length = 0;
  apiCalls = 0;
  fallbackCalls = 0;
  audio.end();

  assert.equal(engine.index, 1);
  assert.equal(audio.src, "/sync/track-2.wav");
  assert.equal(fallbackCalls, 1);
  assert.equal(apiCalls, 0, "hidden critical path must not wait for the API");
  assert.ok(!page.ops.includes("pause"));
  assert.ok(eventNames(page.diagnostics).includes("fallback_sync"));
});

test("hidden manual next/prev/playQueueIndex switch synchronously and reload the media element", async () => {
  const page = createRuntimePage({
    audioSourceCandidates: (track) => [`/sync/${track.file_hash}`],
  });
  const { engine, audio } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  page.setHidden(true);

  page.ops.length = 0;
  assert.equal(engine.next(), true);
  assert.equal(engine.index, 1);
  assert.equal(audio.src, "/sync/track-2.wav");
  assert.deepEqual(page.ops, ["src:/sync/track-2.wav", "load", "play"]);

  page.ops.length = 0;
  assert.equal(engine.prev(), true);
  assert.equal(engine.index, 0);
  assert.equal(audio.src, "/sync/track-1.wav");
  assert.deepEqual(page.ops, ["src:/sync/track-1.wav", "load", "play"]);

  page.ops.length = 0;
  assert.equal(engine.playQueueIndex(2), true);
  assert.equal(engine.index, 2);
  assert.equal(audio.src, "/sync/track-3.wav");
  assert.deepEqual(page.ops, ["src:/sync/track-3.wav", "load", "play"]);
});

test("five tracks advance autonomously in order and the final track ends the queue", async () => {
  const page = createRuntimePage();
  const { engine, audio } = page;
  const queueEnds = [];
  engine.on("queueend", (entry) => queueEnds.push(entry));
  engine.loadQueue(makeTracks(5));
  engine.play();
  await flush();

  const expected = [0, 1, 2, 3, 4];
  for (let round = 0; round < 4; round += 1) {
    audio.end();
    assert.equal(engine.index, expected[round + 1], `advanced to index ${expected[round + 1]}`);
    assert.equal(engine.current().id, round + 2);
  }
  assert.equal(queueEnds.length, 0);
  audio.end();
  assert.equal(engine.state, "ended");
  assert.equal(queueEnds.length, 1);
});

test("shuffle plus queue repeat uses the precomputed next cycle order at wrap", async () => {
  const page = createRuntimePage();
  const { engine, audio } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  engine.setShuffle(true);
  engine.setRepeatMode("queue");

  // Deterministically place the current track at the end of the current cycle and
  // precompute the cycle the ended transition must adopt without shuffling in the critical path.
  engine.playOrder = [2, 0, 1];
  engine.index = 1;
  engine._nextCycleOrder = [1, 2, 0];
  audio.end();

  assert.equal(engine.index, 2, "wrap picks the next entry from _nextCycleOrder");
  assert.deepEqual(Array.from(engine.playOrder), [1, 2, 0], "the precomputed cycle becomes the live cycle");
  assert.equal(engine.current().id, 3);
  assert.ok(eventNames(page.diagnostics).includes("auto_advance"));
});

test("track repeat restarts the same element without resolving another source", async () => {
  const prefetchManager = makePrefetchManager();
  const page = createRuntimePage({ prefetchManager });
  const { engine, audio } = page;
  engine.loadQueue(makeTracks(2));
  engine.play();
  await flush();
  engine.setRepeatMode("track");
  const src = audio.src;
  const takeCount = prefetchManager.takeResolvedCalls.length;
  audio.currentTime = 29.5;
  page.ops.length = 0;

  audio.end();
  assert.equal(engine.index, 0);
  assert.equal(audio.src, src);
  assert.equal(audio.currentTime, 0);
  assert.deepEqual(page.ops, ["end", "play"]);
  assert.equal(prefetchManager.takeResolvedCalls.length, takeCount, "repeat does not resolve a different track");
});

test("queue edits keep the play order, index, and prefetch schedule coherent", async () => {
  const prefetchManager = makePrefetchManager();
  const page = createRuntimePage({ prefetchManager });
  const { engine } = page;
  const tracks = makeTracks(5);
  engine.loadQueue(tracks.slice(0, 3));
  engine.play();
  await flush();

  engine.appendQueue(tracks.slice(3));
  assert.equal(engine.queue.length, 5);
  assert.deepEqual(engine.playOrder, [0, 1, 2, 3, 4]);
  assert.ok(prefetchManager.scheduleCalls.length > 0);

  assert.equal(engine.removeQueueIndex(0), true, "removing the current track selects the replacement at the same position");
  assert.equal(engine.index, 0);
  assert.equal(engine.current().id, 2);
  assert.deepEqual(engine.queue.map((entry) => entry.track.id), [2, 3, 4, 5]);
  await flush();

  assert.equal(engine.removeQueueIndex(0), true, "removing before the current index shifts the index left");
  assert.equal(engine.current().id, 3);
  assert.equal(engine.index, 0);
  assert.deepEqual(engine.playOrder, [...Array(engine.queue.length).keys()]);
});

test("source error falls back to the next candidate synchronously, then skips the track by microtask when visible", async () => {
  const page = createRuntimePage({
    audioSourceSelection: async (track) => ({
      urls: [`/bad-a/${track.file_hash}`, `/bad-b/${track.file_hash}`],
      sizes: [1, 1],
    }),
  });
  const { engine, audio } = page;
  engine.loadQueue(makeTracks(2));
  engine.play();
  await flush();
  assert.equal(audio.src, "/bad-a/track-1.wav");

  audio.emitError();
  assert.equal(audio.src, "/bad-b/track-2.wav".replace("track-2", "track-1"), "remaining candidate is tried synchronously");
  assert.equal(engine.index, 0);
  assert.ok(eventNames(page.diagnostics).includes("source_switch"));

  audio.emitError();
  assert.equal(engine.index, 0, "visible error skip is deferred only to a microtask, not a 300ms timer");
  await flush(1);
  assert.equal(engine.index, 1, "the failed track is skipped without a 300ms timeout");
  assert.equal(engine.state, "playing");
  assert.ok(!eventNames(page.diagnostics).includes("queueerror"));
});

test("bounded consecutive error guard stops a repeating queue and emits queueerror", async () => {
  const page = createRuntimePage({
    audioSourceCandidates: (track) => [`/bad/${track.file_hash}`],
  });
  const { engine, audio } = page;
  const queueErrors = [];
  engine.on("queueerror", (event) => queueErrors.push(event));
  engine.loadQueue(makeTracks(2));
  engine.setRepeatMode("queue");
  engine.play();
  await flush();

  audio.emitError();
  // Advance happens on microtask; trigger second error before the broken track can ever fire "playing".
  await Promise.resolve();
  assert.equal(engine.index, 1, "first failed track is skipped");
  audio.emitError();
  await flush(2);

  assert.equal(queueErrors.length, 1, "second consecutive failure exhausts Math.min(queue.length, 5)");
  assert.equal(engine.state, "error");
  assert.equal(engine.playRequested, false);
  assert.equal(queueErrors[0].consecutiveErrors, 2);
  const indexAfterError = engine.index;
  audio.emitError();
  await flush();
  assert.equal(engine.index, indexAfterError, "the guard prevents an endless error loop");
});

test("manual pause prevents visibilitychange recovery while playRequested and unpaused state allow it", async () => {
  const page = createRuntimePage();
  const { engine, audio } = page;
  engine.loadQueue(makeTracks(1));
  engine.play();
  await flush();
  assert.equal(engine.state, "playing");

  engine.pause();
  await flush();
  assert.equal(engine.userPaused, true);
  assert.equal(engine.playRequested, false);
  assert.equal(engine.state, "paused");
  page.ops.length = 0;
  page.setHidden(true);
  page.setHidden(false);
  assert.ok(!page.ops.includes("play"), "visibilitychange never resumes a manual pause");

  engine.play();
  await flush();
  assert.equal(engine.userPaused, false);
  engine.audio.paused = true;
  engine.state = "interrupted";
  page.ops.length = 0;
  page.setHidden(true);
  page.setHidden(false);
  assert.ok(page.ops.includes("play"), "non-user interruption may resume when playback is still requested");
  assert.equal(engine.playRequested, true);
});

test("visibilitychange to hidden completes an event-driven buffer wait immediately", async () => {
  const page = createRuntimePage({ initiallyBuffered: false });
  const { engine } = page;
  engine.loadQueue(makeTracks(1));
  engine.play();
  await flush();

  assert.equal(engine.state, "buffering");
  assert.equal(page.timerCount(), 1, "buffer wait uses a single deadline timer");
  assert.ok(!page.ops.includes("play"), "visible buffering waits for media events");

  page.setHidden(true);
  assert.ok(page.ops.includes("play"), "hidden visibilitychange starts playback immediately");
  assert.equal(page.timerCount(), 0, "the single deadline timer is cleaned up");
  await flush();
  assert.equal(engine.state, "playing");
});

test("media events, not polling, complete a visible buffer wait", async () => {
  const page = createRuntimePage({ initiallyBuffered: false });
  const { engine, audio } = page;
  engine.loadQueue(makeTracks(1));
  engine.play();
  await flush();
  assert.equal(engine.state, "buffering");
  assert.ok(!page.ops.includes("play"));

  audio.emitCanPlay(30);
  assert.ok(page.ops.includes("play"), "canplay completes the wait synchronously");
  assert.equal(page.timerCount(), 0);
  await flush();
  assert.equal(engine.state, "playing");
});

test("hidden advance ignores delayed playability API and IndexedDB resolution", async () => {
  let apiStarted = 0;
  let idbStarted = 0;
  const never = () => new Promise(() => {});
  const page = createRuntimePage({
    audioSourceSelection: () => { apiStarted += 1; return never(); },
    getCachedAudioSource: () => { idbStarted += 1; return never(); },
    audioSourceCandidates: (track) => [`/sync-critical/${track.file_hash}`],
  });
  const { engine, audio } = page;

  // Initial visible loading may use the asynchronous path; make it finish through the sync global
  // by starting hidden only after the first track is already playing.
  page.engine.loadQueue(makeTracks(2));
  page.engine.play();
  await flush(1);
  assert.equal(engine.index, 0);
  page.setHidden(true);
  apiStarted = 0;
  idbStarted = 0;

  audio.end();
  assert.equal(engine.index, 1, "the hidden transition does not wait for either promise");
  assert.equal(audio.src, "/sync-critical/track-2.wav");
  assert.equal(apiStarted, 0, "playability API is not started in the hidden critical path");
  assert.equal(idbStarted, 0, "IndexedDB lookup is not started in the hidden critical path");
});

test("play() rejection is observed, diagnosed, and leaves the engine interrupted rather than throwing", async () => {
  const page = createRuntimePage();
  const { engine } = page;
  const playStates = [];
  engine.on("playstate", (playing) => playStates.push(playing));
  engine.loadQueue(makeTracks(1));
  await flush();
  page.rejectNextPlays(1);
  engine.play();
  await flush();

  assert.equal(engine.state, "interrupted");
  assert.ok(playStates.includes(false));
  assert.ok(eventNames(page.diagnostics).includes("audio_play_reject"));
});

test("cached Blob URL ownership is released when playback leaves the prefetched track", async () => {
  const released = [];
  const resolved = new Map([
    [2, { urls: ["blob:cached-two"], sizes: [10], cachedUrl: "blob:cached-two", cachedFormat: "opus" }],
  ]);
  const prefetchManager = makePrefetchManager({ resolved });
  const page = createRuntimePage({
    prefetchManager,
    releaseCachedAudioSource: (url) => released.push(url),
  });
  const { engine, audio } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();

  audio.end();
  assert.equal(audio.src, "blob:cached-two");
  assert.ok(!released.includes("blob:cached-two"), "active Blob URL remains valid");

  audio.end();
  assert.ok(released.includes("blob:cached-two"), "leaving the track releases the owned Blob URL");
});

test("MediaSession and AudiobookProgress integrate with the engine without UI objects", async () => {
  const storageData = new Map();
  const storage = {
    getItem(key) { return storageData.has(key) ? storageData.get(key) : null; },
    setItem(key, value) { storageData.set(key, String(value)); },
    removeItem(key) { storageData.delete(key); },
  };
  const page = createRuntimePage({ mediaSession: true, localStorage: storage });
  const { engine } = page;
  const album = {
    id: 42,
    title: "Audiobook",
    artist_name: "Narrator",
    cover_url: "/images/cover.webp",
    media_type: "audiobook",
  };
  const entries = makeTracks(2).map((track) => ({ track, album }));
  const controller = page.createMediaSessionController();
  const progress = page.createAudiobookProgress({ storage });

  engine.loadQueue(entries);
  engine.play();
  await flush();

  assert.equal(page.mediaSessionStub.playbackState, "playing");
  assert.equal(page.mediaSessionStub.metadata.title, "Track 1");
  assert.equal(page.mediaSessionStub.metadata.artist, "Narrator");
  assert.equal(typeof page.mediaSessionStub.handlers.get("nexttrack"), "function");

  engine.setPosition(12);
  engine.pause();
  await flush();
  const saved = JSON.parse(storageData.get("dantalian_audiobook_progress_v1"));
  assert.equal(saved["42"].trackId, 1);
  assert.equal(saved["42"].position, 12);

  progress.dispose();
  controller.dispose();
  assert.equal(page.mediaSessionStub.playbackState, "none");
});

test("runtime saves the queue snapshot on queuechange and trackchange after the 2s trailing throttle", async () => {
  const storageData = new Map();
  const storage = {
    getItem(key) { return storageData.has(key) ? storageData.get(key) : null; },
    setItem(key, value) { storageData.set(key, String(value)); },
    removeItem(key) { storageData.delete(key); },
  };
  const page = createRuntimePage({ localStorage: storage, runtimeScripts: "player" });
  const runtime = vm.runInContext("getAudioRuntime()", page.sandbox);
  runtime.ensure();
  const engine = runtime.engine;
  assert.ok(engine, "the runtime lazily creates its own engine");
  assert.ok(!storageData.has("dantalian_player_queue_v1"), "nothing is written before any event");

  const fired = new Set();
  const pendingThrottles = () => page.timers.filter(
    (timer) => !timer.cleared && timer.ms === 2000 && !fired.has(timer),
  );
  const flushThrottle = () => {
    const [timer] = pendingThrottles();
    assert.ok(timer, "a 2s trailing throttle timer is scheduled");
    fired.add(timer);
    timer.fn();
  };

  engine.loadQueue(makeTracks(3));
  assert.ok(!storageData.has("dantalian_player_queue_v1"), "queuechange does not write synchronously");
  assert.equal(pendingThrottles().length, 1, "queuechange schedules one trailing timer");
  await flush();
  assert.equal(pendingThrottles().length, 1, "trackchange while pending does not schedule a second timer");

  flushThrottle();
  const snapshot = JSON.parse(storageData.get("dantalian_player_queue_v1"));
  assert.equal(snapshot.entries.length, 3);
  assert.equal(snapshot.index, 0);
  assert.deepEqual(Object.keys(snapshot.entries[0].track).sort(),
    ["disc_number", "file_hash", "id", "title", "track_number"]);

  engine.appendQueue([{ track: { id: 99, title: "Extra", file_hash: "extra.wav", disc_number: 2, track_number: 99 } }]);
  flushThrottle();
  assert.equal(JSON.parse(storageData.get("dantalian_player_queue_v1")).entries.length, 4,
    "the flush captures the latest queue");
});

test("runtime flushes the pending queue snapshot on pagehide and hidden visibilitychange", async () => {
  const storageData = new Map();
  const storage = {
    getItem(key) { return storageData.has(key) ? storageData.get(key) : null; },
    setItem(key, value) { storageData.set(key, String(value)); },
    removeItem(key) { storageData.delete(key); },
  };
  const page = createRuntimePage({ localStorage: storage, runtimeScripts: "player" });
  const runtime = vm.runInContext("getAudioRuntime()", page.sandbox);
  runtime.ensure();
  const engine = runtime.engine;

  engine.loadQueue(makeTracks(2));
  page.windowTarget.dispatchEvent(new Event("pagehide"));
  assert.equal(JSON.parse(storageData.get("dantalian_player_queue_v1")).entries.length, 2,
    "pagehide flushes without waiting for the throttle");

  engine.appendQueue([{ track: { id: 99, title: "Extra", file_hash: "extra.wav", disc_number: 2, track_number: 99 } }]);
  assert.equal(JSON.parse(storageData.get("dantalian_player_queue_v1")).entries.length, 2,
    "the throttled write has not happened yet");
  page.setHidden(true);
  assert.equal(JSON.parse(storageData.get("dantalian_player_queue_v1")).entries.length, 3,
    "visibilitychange to hidden flushes the pending snapshot");

  engine.loadQueue([]);
  page.windowTarget.dispatchEvent(new Event("pagehide"));
  assert.equal(JSON.parse(storageData.get("dantalian_player_queue_v1")).entries.length, 3,
    "an empty queue never overwrites the snapshot");
});

test("the runtime engine works unchanged when the PlayerQueueSnapshot global is absent", async () => {
  const storageData = new Map();
  const storage = {
    getItem(key) { return storageData.has(key) ? storageData.get(key) : null; },
    setItem(key, value) { storageData.set(key, String(value)); },
    removeItem(key) { storageData.delete(key); },
  };
  const page = createRuntimePage({ localStorage: storage, runtimeScripts: "runtime" });
  const runtime = vm.runInContext("getAudioRuntime()", page.sandbox);
  runtime.ensure();
  const engine = runtime.engine;
  assert.ok(engine);

  engine.loadQueue(makeTracks(2));
  await flush();
  assert.equal(page.timers.filter((timer) => !timer.cleared && timer.ms === 2000).length, 0,
    "no snapshot timer is scheduled");
  page.windowTarget.dispatchEvent(new Event("pagehide"));
  page.setHidden(true);
  assert.equal(storageData.size, 0, "nothing is written without the snapshot module");
});
