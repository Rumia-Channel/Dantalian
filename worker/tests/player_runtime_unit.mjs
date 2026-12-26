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
  withAudioContext = false,
  audioContextInitiallyRunning = true,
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
      this.networkState = 1;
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
      this.currentTime = 0;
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
      this.currentTime = 0;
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
  if (withAudioContext) {
    navigatorStub.userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1";
    navigatorStub.platform = "iPhone";
    navigatorStub.maxTouchPoints = 5;
  }
  if (mediaSessionStub) navigatorStub.mediaSession = mediaSessionStub;

  const audioContexts = [];
  class TestAudioNode {
    connect(destination) { this.destination = destination; return destination; }
    disconnect() { this.destination = null; }
  }
  class TestAudioContext extends EventTarget {
    constructor() {
      super();
      this.state = audioContextInitiallyRunning ? "running" : "suspended";
      this.destination = new TestAudioNode();
      this.resumeCalls = 0;
      this.closeCalls = 0;
      audioContexts.push(this);
    }
    createMediaElementSource(audio) {
      const source = new TestAudioNode();
      source.context = this;
      source.audio = audio;
      audio.sourceNode = source;
      return source;
    }
    createGain() {
      const gain = new TestAudioNode();
      gain.gain = { value: 1 };
      gain.context = this;
      return gain;
    }
    resume() {
      this.resumeCalls += 1;
      if (this.state !== "running") {
        this.state = "running";
        queueMicrotask(() => this.dispatchEvent(new Event("statechange")));
      }
      return Promise.resolve();
    }
    close() {
      this.closeCalls += 1;
      this.state = "closed";
      return Promise.resolve();
    }
  }
  if (withAudioContext) windowTarget.AudioContext = TestAudioContext;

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
    AudioContext: withAudioContext ? TestAudioContext : undefined,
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
    get audio() { return engine.audio; },
    documentTarget,
    windowTarget,
    mediaSessionStub,
    audioContexts,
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

function pendingTimer(page, ms) {
  return page.timers.find((timer) => !timer.cleared && (ms === undefined || timer.ms === ms));
}

async function fireTimer(page, ms) {
  const timer = pendingTimer(page, ms);
  assert.ok(timer, `expected an active ${ms}ms timer`);
  timer.cleared = true;
  timer.fn();
  await flush();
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

test("ended advance reloads the existing audio element with a prefetched body synchronously", async () => {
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
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  assert.equal(engine.state, "playing");
  assert.equal(page.elements.length, 1, "playback uses a single user-activated Audio element");
  const firstAudio = engine.audio;

  page.ops.length = 0;
  apiCalls = 0;
  idbCalls = 0;
  const timerCount = page.timers.length;
  firstAudio.end();

  assert.equal(engine.index, 1, "advance happens in the ended event's synchronous turn");
  assert.equal(engine.audio, firstAudio, "the original Audio element is preserved for OS audio-session continuity");
  assert.equal(page.elements.length, 1, "no standby Audio element is created");
  assert.equal(engine.audio.src, "blob:prefetched-next");
  assert.deepEqual(page.ops, ["end", "src:blob:prefetched-next", "load", "play"],
    "the same element swaps to the prefetched body, calls load(), then play() without awaiting");
  assert.equal(apiCalls, 0, "no playability API await in the critical path");
  assert.equal(idbCalls, 0, "no IndexedDB await in the critical path");
  assert.equal(page.timers.length, timerCount, "no deadline timer is needed for the synchronous switch");
  assert.deepEqual(prefetchManager.takeResolvedCalls.at(-1), 2);
  assert.ok(prefetchManager.scheduleCalls.at(-1).length > 0, "multi-track prefetch is scheduled after play");
  assert.ok(eventNames(page.diagnostics).includes("prefetch_hit"));
  assert.ok(eventNames(page.diagnostics).includes("audio_source_reload"));
  assert.ok(eventNames(page.diagnostics).includes("auto_advance"));

  await flush();
  assert.equal(engine.state, "playing");
});

test("hidden ended advance uses the synchronous fallback on the same element without waiting for the API", async () => {
  let fallbackCalls = 0;
  let apiCalls = 0;
  const page = createRuntimePage({
    audioSourceSelection: async () => { apiCalls += 1; return { urls: ["/async-never-critical"], sizes: [] }; },
    audioSourceCandidates: (track) => { fallbackCalls += 1; return [`/sync/${track.file_hash}`]; },
  });
  const { engine } = page;
  const firstAudio = engine.audio;
  engine.loadQueue(makeTracks(2));
  engine.play();
  await flush();
  page.setHidden(true);

  page.ops.length = 0;
  apiCalls = 0;
  fallbackCalls = 0;
  firstAudio.end();

  assert.equal(engine.index, 1);
  assert.equal(engine.audio, firstAudio);
  assert.equal(engine.audio.src, "/sync/track-2.wav");
  assert.deepEqual(page.ops, ["end", "src:/sync/track-2.wav", "load", "play"]);
  assert.equal(fallbackCalls, 1);
  assert.equal(apiCalls, 0, "hidden critical path must not wait for the API");
  assert.ok(!page.ops.includes("pause"));
  assert.ok(eventNames(page.diagnostics).includes("fallback_sync"));
});

test("hidden manual next/prev/playQueueIndex switch the existing media element synchronously", async () => {
  const page = createRuntimePage({
    audioSourceCandidates: (track) => [`/sync/${track.file_hash}`],
  });
  const { engine } = page;
  const firstAudio = engine.audio;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  page.setHidden(true);

  page.ops.length = 0;
  assert.equal(engine.next(), true);
  assert.equal(engine.index, 1);
  assert.equal(engine.audio, firstAudio);
  assert.equal(engine.audio.src, "/sync/track-2.wav");
  assert.deepEqual(page.ops, ["src:/sync/track-2.wav", "load", "play"]);

  page.ops.length = 0;
  assert.equal(engine.prev(), true);
  assert.equal(engine.index, 0);
  assert.equal(engine.audio, firstAudio);
  assert.equal(engine.audio.src, "/sync/track-1.wav");
  assert.deepEqual(page.ops, ["src:/sync/track-1.wav", "load", "play"]);

  page.ops.length = 0;
  assert.equal(engine.playQueueIndex(2), true);
  assert.equal(engine.index, 2);
  assert.equal(engine.audio, firstAudio);
  assert.equal(engine.audio.src, "/sync/track-3.wav");
  assert.deepEqual(page.ops, ["src:/sync/track-3.wav", "load", "play"]);
  assert.equal(page.elements.length, 1, "manual navigation also preserves the single media element");
});

test("hidden manual next raises the playback request before transitioning and never reports paused", async () => {
  const page = createRuntimePage({
    mediaSession: true,
    audioSourceCandidates: (track) => [`/sync/${track.file_hash}`],
  });
  const controller = page.createMediaSessionController();
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  engine.pause();
  await flush();
  assert.equal(page.mediaSessionStub.playbackState, "paused");
  page.setHidden(true);

  const stateEvents = [];
  const playStates = [];
  engine.on("statechange", (event) => stateEvents.push({ ...event }));
  engine.on("playstate", (playing) => playStates.push(playing));
  page.ops.length = 0;

  assert.equal(engine.next(), true);
  assert.equal(stateEvents[0].state, "transitioning");
  assert.equal(stateEvents[0].previousState, "paused");
  assert.equal(stateEvents[0].playRequested, true, "listeners see the new request, not the stale paused state");
  assert.equal(stateEvents[0].track.id, 2);
  assert.equal(engine.playRequested, true);
  assert.equal(engine.userPaused, false);
  assert.equal(page.mediaSessionStub.playbackState, "playing", "Media Session switches directly from paused to playing");
  assert.equal(page.ops.includes("pause"), false, "the synchronous handoff still does not pause the element");

  await flush();
  assert.equal(engine.state, "playing");
  assert.equal(page.mediaSessionStub.playbackState, "playing");
  assert.deepEqual(playStates, [true]);
  controller.dispose();
});

test("hidden next publishes playstate(true) when play() resolves without re-firing a play event", async () => {
  const page = createRuntimePage({
    mediaSession: true,
    audioSourceCandidates: (track) => [`/sync/${track.file_hash}`],
  });
  const controller = page.createMediaSessionController();
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  engine.pause();
  await flush();
  page.setHidden(true);

  const audio = engine.audio;
  let playCalls = 0;
  audio.play = function playWithoutMediaEvents() {
    playCalls += 1;
    this.paused = false;
    this.ended = false;
    return Promise.resolve();
  };
  const playStates = [];
  engine.on("playstate", (playing) => playStates.push(playing));

  assert.equal(engine.next(), true);
  assert.equal(playCalls, 1, "the synchronous handoff requests play without waiting for a microtask");
  await flush();
  assert.equal(engine.state, "playing", "a resolved play() leaves buffering even without media events");
  assert.equal(engine.isPlaying, true);
  assert.deepEqual(playStates, [true], "subscribers are notified of the resolved playback start");
  assert.equal(page.mediaSessionStub.playbackState, "playing");
  controller.dispose();
});

test("five tracks advance autonomously in order and the final track ends the queue", async () => {
  const page = createRuntimePage();
  const { engine } = page;
  const queueEnds = [];
  engine.on("queueend", (entry) => queueEnds.push(entry));
  engine.loadQueue(makeTracks(5));
  engine.play();
  await flush();

  const expected = [0, 1, 2, 3, 4];
  for (let round = 0; round < 4; round += 1) {
    engine.audio.end();
    assert.equal(engine.index, expected[round + 1], `advanced to index ${expected[round + 1]}`);
    assert.equal(engine.current().id, round + 2);
  }
  assert.equal(queueEnds.length, 0);
  engine.audio.end();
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

  engine.audio.emitError();
  // Advance happens on microtask; trigger second error before the broken track can ever fire "playing".
  await Promise.resolve();
  assert.equal(engine.index, 1, "first failed track is skipped");
  engine.audio.emitError();
  await flush(2);

  assert.equal(queueErrors.length, 1, "second consecutive failure exhausts Math.min(queue.length, 5)");
  assert.equal(engine.state, "error");
  assert.equal(engine.playRequested, false);
  assert.equal(queueErrors[0].consecutiveErrors, 2);
  const indexAfterError = engine.index;
  engine.audio.emitError();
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
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();

  engine.audio.end();
  assert.equal(engine.audio.src, "blob:cached-two");
  assert.ok(!released.includes("blob:cached-two"), "active Blob URL remains valid");

  engine.audio.end();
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

test("hidden next-track pause recovers from the media event and verifies recent position progress", async () => {
  const page = createRuntimePage({ mediaSession: true });
  const controller = page.createMediaSessionController();
  const { engine } = page;
  engine.loadQueue(makeTracks(4));
  engine.play();
  await flush();
  page.setHidden(true);

  const firstAudio = engine.audio;
  firstAudio.end();
  await flush();
  const nextAudio = engine.audio;
  assert.equal(nextAudio, firstAudio, "the original user-activated element stays active");
  assert.equal(page.elements.length, 1);
  assert.equal(engine.index, 1);
  assert.equal(engine.state, "playing");
  assert.equal(page.mediaSessionStub.playbackState, "playing");

  page.ops.length = 0;
  // The browser plays a fraction of the next track and pauses it while locked.
  nextAudio.currentTime = 0.02;
  nextAudio.paused = true;
  nextAudio.dispatchEvent(new Event("pause"));
  assert.equal(engine.state, "interrupted", "the pause is recorded as an interruption, not a user pause");

  await flush();
  assert.equal(engine.audio, nextAudio, "recovery keeps the same media element");
  assert.equal(engine.state, "playing", "the pause event alone drives the first retry without waiting for a timer or unlock");
  assert.equal(nextAudio.paused, false);
  assert.ok(page.ops.includes("play"));
  const attempt = page.diagnostics.find((entry) => entry.event === "playback_recovery_attempt");
  assert.ok(attempt);
  assert.equal(attempt.fields.detail.reason, "paused_before_progress");
  assert.equal(attempt.fields.detail.attempt, 1);

  nextAudio.currentTime = 1.2;
  nextAudio.dispatchEvent(new Event("timeupdate"));
  await flush();
  await fireTimer(page, 1500);
  assert.equal(engine._playbackGuard, null, "a progressing track disarms the startup watchdog");
  assert.ok(eventNames(page.diagnostics).includes("playback_progress_observed"));
  assert.equal(page.mediaSessionStub.playbackState, "playing");
  controller.dispose();
});

test("background recovery is bounded to three attempts and stops scheduling timers", async () => {
  const page = createRuntimePage();
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  page.setHidden(true);
  engine.audio.end();
  await flush();
  const active = engine.audio;
  assert.equal(engine.state, "playing");

  page.rejectNextPlays(10);
  page.ops.length = 0;
  active.currentTime = 0.01;
  active.paused = true;
  active.dispatchEvent(new Event("pause"));
  await flush();
  assert.equal(engine.state, "interrupted");
  const rejection = page.diagnostics.find((entry) => entry.event === "audio_play_reject");
  assert.ok(rejection);
  assert.equal(rejection.fields.detail.errorName, "NotAllowedError");
  assert.equal(rejection.fields.playRequested, true);
  assert.equal(rejection.fields.detail.media.paused, true);
  assert.equal(page.diagnostics.filter((entry) => entry.event === "playback_recovery_attempt").length, 1);
  assert.ok(pendingTimer(page, 200), "a rejected first retry backs off with a timer");

  await fireTimer(page, 200);
  assert.equal(page.diagnostics.filter((entry) => entry.event === "playback_recovery_attempt").length, 2);
  assert.ok(pendingTimer(page, 600));

  await fireTimer(page, 600);
  const attempts = page.diagnostics.filter((entry) => entry.event === "playback_recovery_attempt");
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts.map((entry) => entry.fields.detail.attempt), [1, 2, 3]);
  assert.equal(page.diagnostics.filter((entry) => entry.event === "playback_recovery_exhausted").length, 1);
  assert.equal(engine.state, "interrupted");
  assert.equal(page.timerCount(), 0, "exhausting the budget leaves neither retry nor guard timers behind");
  const playCount = page.ops.filter((op) => op === "play").length;
  await flush();
  assert.equal(page.ops.filter((op) => op === "play").length, playCount, "no retry runs after exhaustion");
});

test("manual pause while hidden never schedules playback recovery", async () => {
  const page = createRuntimePage();
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  page.setHidden(true);
  page.ops.length = 0;

  engine.pause();
  await flush();
  assert.equal(engine.userPaused, true);
  assert.equal(engine.playRequested, false);
  assert.equal(engine.state, "paused");
  assert.equal(page.timerCount(), 0, "pausing clears the pending playback guard");
  for (const timer of page.timers.filter((entry) => !entry.cleared)) {
    timer.cleared = true;
    timer.fn();
  }
  await flush();
  assert.ok(!page.ops.includes("play"), "manual pause is never retried");
  assert.ok(!eventNames(page.diagnostics).includes("playback_recovery_attempt"));
  page.setHidden(false);
  page.setHidden(true);
  await flush();
  assert.ok(!page.ops.includes("play"), "visibility changes do not override manual pause");
});

test("external audio-focus pause after stable playback is not retried or resumed on unlock", async () => {
  const page = createRuntimePage({ mediaSession: true });
  const controller = page.createMediaSessionController();
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  page.setHidden(true);
  const active = engine.audio;
  active.currentTime = 5;
  active.dispatchEvent(new Event("timeupdate"));
  await flush();
  await fireTimer(page, 1500);
  assert.equal(engine._playbackGuard, null);

  page.ops.length = 0;
  // Simulate a call or another app taking audio focus: the browser pauses the element.
  active.currentTime = 5.2;
  active.paused = true;
  active.dispatchEvent(new Event("pause"));
  await flush();
  assert.equal(engine.state, "interrupted");
  assert.equal(engine.userPaused, false, "the interruption is not mislabelled as a manual pause");
  assert.equal(engine._externalInterruption, true);
  assert.equal(page.mediaSessionStub.playbackState, "paused");
  assert.ok(!eventNames(page.diagnostics).includes("playback_recovery_attempt"));
  assert.ok(!page.ops.includes("play"));

  page.setHidden(false);
  await flush();
  assert.equal(engine.state, "interrupted");
  assert.ok(!page.ops.includes("play"), "unlocking does not restart playback after an external interruption");

  engine.play();
  await flush();
  assert.equal(engine._externalInterruption, false, "an explicit user play clears the interruption");
  assert.equal(engine.state, "playing");
  assert.equal(page.mediaSessionStub.playbackState, "playing");
  controller.dispose();
});

test("MediaSession never publishes paused during a natural track handoff", async () => {
  const page = createRuntimePage({ mediaSession: true });
  const { engine } = page;
  const states = [];
  let playbackState = "none";
  Object.defineProperty(page.mediaSessionStub, "playbackState", {
    configurable: true,
    get() { return playbackState; },
    set(value) { playbackState = value; states.push(value); },
  });
  const controller = page.createMediaSessionController();
  engine.loadQueue(makeTracks(12));
  engine.play();
  await flush();
  page.setHidden(true);
  states.length = 0;

  for (let round = 0; round < 11; round += 1) {
    engine.audio.end();
    assert.equal(states.includes("paused"), false, `track ${round + 1} -> ${round + 2} never signals paused`);
    assert.equal(page.mediaSessionStub.playbackState, "playing");
  }
  await flush();
  assert.equal(engine.index, 11);
  assert.equal(engine.current().id, 12);
  assert.equal(engine.state, "playing", "twelve tracks continue without visibility or manual play");
  assert.equal(page.mediaSessionStub.metadata.title, "Track 12");
  assert.equal(states.includes("paused"), false);
  assert.equal(states.filter((state) => state === "playing").length, 0, "the already-playing state is not rewritten");
  controller.dispose();
});

test("pending audio-body prefetch is not revoked when the same element falls back to network", async () => {
  const prefetchManager = makePrefetchManager({
    fallback: (entry) => ({ urls: [`/fallback/${entry.track.file_hash}`], sizes: [200], fromPlayabilityCache: false }),
  });
  const pendingBody = { state: "pending", url: null };
  prefetchManager.peek = (entry) => entry.track.id === 2 ? pendingBody : null;
  const page = createRuntimePage({ prefetchManager });
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  const audio = engine.audio;
  page.setHidden(true);
  page.ops.length = 0;
  audio.end();

  assert.equal(engine.audio, audio);
  assert.equal(audio.src, "/fallback/track-2.wav", "the network fallback is used while the body is still pending");
  assert.deepEqual(page.ops, ["end", "src:/fallback/track-2.wav", "load", "play"]);
  assert.ok(!prefetchManager.takeResolvedCalls.includes(2), "taking a pending prefetch would revoke its in-flight body");
  const advance = page.diagnostics.filter((entry) => entry.event === "auto_advance").at(-1);
  assert.equal(advance.fields.audioBodyReady, false);
  assert.equal(advance.fields.elementReused, true);
  assert.equal(advance.fields.sourceKind, "network");
  assert.ok(eventNames(page.diagnostics).includes("fallback_sync"));
});

test("waiting followed by playing cancels queued recovery without a redundant play or stuck buffering state", async () => {
  const page = createRuntimePage({ mediaSession: true });
  const controller = page.createMediaSessionController();
  const { engine } = page;
  engine.loadQueue(makeTracks(2));
  engine.play();
  await flush();
  const audio = engine.audio;
  page.setHidden(true);
  await flush();
  page.ops.length = 0;
  audio.end();
  assert.deepEqual(page.ops, ["end", "src:/audio/track-2.wav", "load", "play"]);
  assert.equal(engine.audio, audio);
  assert.equal(engine.state, "buffering");

  // Reproduce the v0.5.11 device order: play -> waiting -> playing within a few milliseconds,
  // while the pipelined play()/playing events from the original request are still queued.
  audio.currentTime = 0.01;
  audio.dispatchEvent(new Event("play"));
  assert.equal(engine.state, "playing");
  audio.dispatchEvent(new Event("waiting"));
  assert.equal(engine.state, "interrupted");
  assert.ok(pendingTimer(page, 200), "waiting schedules the delayed recovery");
  audio.dispatchEvent(new Event("playing"));
  assert.equal(engine.state, "playing", "the playing event restores the state immediately");
  assert.equal(engine._recoveryPending, null, "the pending waiting recovery is cancelled");
  assert.equal(pendingTimer(page, 200), undefined);
  await flush();

  assert.ok(eventNames(page.diagnostics).includes("playback_recovery_scheduled"));
  assert.ok(eventNames(page.diagnostics).includes("playback_recovery_cancelled"));
  assert.equal(page.diagnostics.filter((entry) => entry.event === "playback_recovery_attempt").length, 0);
  assert.equal(page.ops.filter((op) => op === "play").length, 1, "playing must not call play() a second time");
  assert.equal(engine.state, "playing");
  assert.equal(page.mediaSessionStub.playbackState, "playing");

  audio.currentTime = 1.5;
  audio.dispatchEvent(new Event("timeupdate"));
  await flush();
  await fireTimer(page, 1500);
  assert.equal(engine._playbackGuard, null);
  const progress = page.diagnostics.filter((entry) => entry.event === "playback_progress_observed").at(-1);
  assert.ok(progress);
  assert.equal(progress.fields.detail.audibleOutputConfirmed, false, "progress is not reported as proof of audible output");
  assert.equal(engine.state, "playing", "state never remains stuck at buffering after unlocking");
  assert.equal(page.ops.filter((op) => op === "play").length, 1);
  controller.dispose();
});

test("diagnostics record muted, volume, playbackRate and volumechange events", async () => {
  const page = createRuntimePage();
  const { engine } = page;
  engine.loadQueue(makeTracks(1));
  engine.play();
  await flush();
  const audio = engine.audio;
  engine.setVolume(0.35);
  audio.playbackRate = 1.25;
  audio.dispatchEvent(new Event("volumechange"));
  await flush();
  let event = page.diagnostics.filter((entry) => entry.event === "volumechange").at(-1);
  assert.ok(event);
  assert.equal(event.fields.playRequested, true);
  assert.equal(event.fields.detail.media.muted, false);
  assert.equal(event.fields.detail.media.volume, 0.35);
  assert.equal(event.fields.detail.media.playbackRate, 1.25);

  engine.toggleMute();
  audio.dispatchEvent(new Event("volumechange"));
  await flush();
  event = page.diagnostics.filter((entry) => entry.event === "volumechange").at(-1);
  assert.equal(event.fields.detail.media.muted, true);
  assert.equal(event.fields.detail.media.volume, 0);
  assert.equal(event.fields.detail.media.playbackRate, 1.25);
});

test("hidden WebAudio interruption resumes its AudioContext and explicit play recovers after external focus loss", async () => {
  const page = createRuntimePage({
    withAudioContext: true,
    audioContextInitiallyRunning: true,
    engineOptions: { outputMode: "webaudio" },
  });
  const { engine } = page;
  assert.equal(engine.effectiveOutputMode, "webaudio");
  engine.loadQueue(makeTracks(2));
  engine.play();
  await flush();
  const context = page.audioContexts[0];
  assert.equal(context.state, "running");
  const active = engine.audio;
  page.setHidden(true);

  context.state = "interrupted";
  context.dispatchEvent(new Event("statechange"));
  await flush();
  const scheduled = page.diagnostics.find((entry) => entry.event === "playback_recovery_scheduled");
  assert.ok(scheduled);
  assert.equal(scheduled.fields.detail.reason, "audio_context_interrupted");
  assert.equal(page.diagnostics.filter((entry) => entry.event === "playback_recovery_attempt").length, 0,
    "the first context retry is deferred so a simultaneous external pause can cancel it");
  await fireTimer(page, 150);
  assert.equal(context.state, "running");
  assert.ok(context.resumeCalls >= 1);
  assert.equal(engine.state, "playing");
  assert.ok(page.diagnostics.some((entry) => entry.event === "playback_recovery_attempt"));

  // Verify the startup guard before simulating an external call interruption.
  active.currentTime = 3;
  active.dispatchEvent(new Event("timeupdate"));
  await flush();
  await fireTimer(page, 1500);
  assert.equal(engine._playbackGuard, null);
  const resumesBefore = context.resumeCalls;
  context.state = "interrupted";
  context.dispatchEvent(new Event("statechange"));
  active.currentTime = 3.1;
  active.paused = true;
  active.dispatchEvent(new Event("pause"));
  await flush();
  assert.equal(engine._externalInterruption, true);
  assert.equal(pendingTimer(page, 150), undefined, "the external pause cancels the context recovery timer");
  assert.equal(context.resumeCalls, resumesBefore, "audio is not resumed during the external interruption");

  page.setHidden(false);
  await flush();
  assert.equal(context.resumeCalls, resumesBefore, "unlock alone does not resume an external interruption");
  engine.play();
  await flush();
  assert.equal(context.state, "running");
  assert.ok(context.resumeCalls > resumesBefore);
  assert.equal(engine.state, "playing");
});

test("a natural-end pause event is ignored before it can pause Media Session", async () => {
  const page = createRuntimePage({ mediaSession: true });
  const controller = page.createMediaSessionController();
  const { engine } = page;
  const playbackStates = [];
  let playbackState = page.mediaSessionStub.playbackState;
  Object.defineProperty(page.mediaSessionStub, "playbackState", {
    configurable: true,
    get() { return playbackState; },
    set(value) { playbackState = value; playbackStates.push(value); },
  });
  engine.loadQueue(makeTracks(2));
  engine.play();
  await flush();
  const playStates = [];
  engine.on("playstate", (playing) => playStates.push(playing));
  playbackStates.length = 0;

  const endedAudio = engine.audio;
  endedAudio.ended = true;
  endedAudio.paused = true;
  endedAudio.dispatchEvent(new Event("pause"));
  assert.deepEqual(playStates, [], "the ended element's pause is not a user pause notification");
  assert.equal(engine.state, "playing");
  assert.equal(page.mediaSessionStub.playbackState, "playing");

  endedAudio.dispatchEvent(new Event("ended"));
  assert.equal(engine.index, 1);
  assert.equal(engine.audio, endedAudio, "the same element reloads the next track");
  assert.equal(playbackStates.includes("paused"), false, "Media Session stays playing across the handoff");
  assert.equal(page.mediaSessionStub.playbackState, "playing");
  await flush();
  assert.equal(engine.state, "playing");
  controller.dispose();
});

test("startup watchdog rejects a stale early position tick and schedules recovery", async () => {
  const page = createRuntimePage();
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  page.setHidden(true);
  engine.audio.end();
  await flush();
  const active = engine.audio;
  assert.equal(engine.state, "playing");
  active.currentTime = 0.2;
  active.dispatchEvent(new Event("timeupdate"));
  await flush();
  // Simulate the background timer firing long after the position stopped moving.
  engine._playbackGuard.lastProgressAt = Date.now() - 2_000;
  page.ops.length = 0;
  await fireTimer(page, 1500);
  assert.ok(eventNames(page.diagnostics).includes("playback_verify_failed"));
  assert.ok(eventNames(page.diagnostics).includes("playback_recovery_attempt"));
  assert.ok(page.ops.includes("play"), "frozen playback is retried even without a pause event");
});

test("hidden shuffle plus queue repeat reloads the single audio element for more than ten tracks", async () => {
  const page = createRuntimePage();
  const { engine } = page;
  engine.loadQueue(makeTracks(12));
  engine.play();
  await flush();
  engine.setShuffle(true);
  engine.setRepeatMode("queue");
  page.setHidden(true);
  const seen = new Set([engine.current().id]);
  for (let round = 0; round < 15; round += 1) {
    const expected = engine._peekNextIndex();
    const endedAudio = engine.audio;
    page.ops.length = 0;
    endedAudio.end();
    assert.equal(engine.index, expected, `handoff ${round + 1} follows playOrder`);
    assert.equal(engine.audio, endedAudio, "each automatic transition preserves the original audio element");
    assert.equal(page.elements.length, 1);
    assert.ok(page.ops.includes(`src:${engine.audio.src}`));
    assert.ok(page.ops.includes("load"));
    assert.ok(page.ops.includes("play"));
    seen.add(engine.current().id);
  }
  assert.equal(seen.size, 12, "all twelve tracks play across the shuffle cycle and its repeat");
  await flush();
  assert.equal(engine.state, "playing");
});

test("source reload diagnostics record media snapshot, source kind and visibility without reading playbackState", async () => {
  const page = createRuntimePage({ mediaSession: true });
  const controller = page.createMediaSessionController();
  const { engine } = page;
  engine.loadQueue(makeTracks(2));
  engine.play();
  await flush();
  page.setHidden(true);
  const active = engine.audio;
  page.ops.length = 0;
  active.end();
  await flush();

  const switchDiag = page.diagnostics.find((entry) => entry.event === "audio_source_reload");
  assert.ok(switchDiag);
  assert.equal(switchDiag.fields.reason, "ended");
  assert.equal(switchDiag.fields.detail.before.ended, true);
  assert.equal(switchDiag.fields.detail.before.paused, true);
  assert.equal(switchDiag.fields.detail.after.visibilityState, "hidden");
  assert.equal(switchDiag.fields.detail.after.sourceKind, "network");
  assert.equal("mediaSessionPlaybackState" in switchDiag.fields.detail.before, false);
  assert.equal("mediaSessionPlaybackState" in switchDiag.fields.detail.after, false);
  assert.ok(Array.isArray(switchDiag.fields.detail.after.buffered));
  assert.equal(typeof switchDiag.fields.detail.after.readyState, "number");
  assert.equal(typeof switchDiag.fields.detail.after.networkState, "number");

  const advanceDiag = page.diagnostics.filter((entry) => entry.event === "auto_advance").at(-1);
  assert.ok(advanceDiag);
  assert.equal(advanceDiag.fields.elementReused, true);
  assert.equal(advanceDiag.fields.audioBodyReady, false);
  assert.equal(advanceDiag.fields.metadataPrefetched, false);

  const requestDiag = page.diagnostics.filter((entry) => entry.event === "audio_play_request").at(-1);
  assert.ok(requestDiag);
  assert.equal(requestDiag.fields.playRequested, true);
  assert.equal(requestDiag.fields.detail.userPaused, false);
  assert.equal(requestDiag.fields.detail.media.visibilityState, "hidden");
  assert.equal(requestDiag.fields.detail.reason, "ended");
  controller.dispose();
});

test("diagnostics never read MediaSession.playbackState while playback and track handoffs run", async () => {
  const page = createRuntimePage({ mediaSession: true });
  let reads = 0;
  let playbackState = "none";
  const writes = [];
  Object.defineProperty(page.mediaSessionStub, "playbackState", {
    configurable: true,
    get() { reads += 1; return playbackState; },
    set(value) { playbackState = value; writes.push(value); },
  });
  const controller = page.createMediaSessionController();
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  page.setHidden(true);
  engine.audio.currentTime = 4;
  engine.audio.dispatchEvent(new Event("timeupdate"));
  await flush();
  engine.audio.end();
  await flush();
  engine.pause();
  await flush();
  controller.sync();

  assert.equal(reads, 0, "no engine, diagnostic, or controller path reads playbackState");
  assert.equal(playbackState, "paused");
  assert.ok(writes.includes("playing"), "the controller still writes playbackState");
  assert.ok(page.diagnostics.some((entry) => entry.event === "audio_source_reload"));
  assert.doesNotMatch(JSON.stringify(page.diagnostics), /mediaSessionPlaybackState/);

  controller.dispose();
  assert.equal(reads, 0, "dispose also leaves playbackState unread");
  assert.equal(playbackState, "none");
});

test("a pause arriving while a hidden buffering recovery is pending keeps that recovery alive", async () => {
  const page = createRuntimePage();
  const { engine } = page;
  engine.loadQueue(makeTracks(3));
  engine.play();
  await flush();
  page.setHidden(true);
  engine.audio.end();
  await flush();
  const active = engine.audio;
  assert.equal(engine.state, "playing");
  active.currentTime = 0.01;
  active.dispatchEvent(new Event("waiting"));
  await flush();
  assert.equal(engine.state, "interrupted");
  assert.ok(pendingTimer(page, 200), "waiting schedules a delayed retry");
  page.ops.length = 0;

  active.paused = true;
  active.dispatchEvent(new Event("pause"));
  await flush();
  assert.equal(engine._externalInterruption, false, "a pause during an already pending recovery is not treated as external focus loss");
  assert.ok(pendingTimer(page, 200), "the pending recovery is not cancelled");
  await fireTimer(page, 200);
  assert.equal(engine.state, "playing");
  assert.ok(page.ops.includes("play"));
});

async function startHiddenWithUnavailableSources() {
  const page = createRuntimePage({
    hidden: true, initiallyBuffered: false,
    audioSourceSelectionSync: track => ({
      urls: ["opus", "aac", "original"].map(format => "/mock/" + track.id + "/" + format),
    }),
    audioSourceSelection: async track => ({ urls: ["/retried/" + track.id] }),
  });
  const { engine, audio } = page;
  const normalPlay = audio.play.bind(audio);
  const requests = [];
  audio.play = function () {
    requests.push(engine.current().id);
    this.paused = false;
    return new Promise((resolve, reject) => setImmediate(() => {
      this.networkState = 2;
      this.dispatchEvent(new Event("play"));
      this.dispatchEvent(new Event("waiting"));
      this.networkState = 3;
      this.emitError();
      reject(new DOMException("No source", "NotSupportedError"));
    }));
  };
  engine.loadQueue(makeTracks(8).map((track, i) => ({ ...track, id: 277 + i })), 1);
  engine.play();
  await flush(24);
  audio.play = normalPlay;
  assert.deepEqual(requests, [278, 278, 278]);
  assert.equal(engine.current().id, 278);
  assert.equal(engine.isPlaying, false);
  assert.equal(engine.playRequested, true);
  assert.equal(engine.state, "interrupted");
  assert.equal(page.timerCount(), 0);
  const errors = page.diagnostics.filter(row => row.event === "media_error");
  assert.deepEqual(errors.map(row => row.fields.detail.sourceIndex), [0, 1, 2]);
  assert.equal(errors[2].fields.detail.code, 4);
  assert.equal(errors[2].fields.queueIndex, 1);
  assert.equal(eventNames(page.diagnostics).includes("transition_begin"), false);
  return page;
}

test("hidden no-source errors retain the track and retry once when visible", async () => {
  const page = await startHiddenWithUnavailableSources();
  page.windowTarget.dispatchEvent(new Event("pageshow"));
  assert.equal(eventNames(page.diagnostics).includes("source_retry"), false);
  page.setHidden(false);
  page.windowTarget.dispatchEvent(new Event("pageshow"));
  await flush();
  assert.equal(page.audio.src, "/retried/278");
  page.audio.emitCanPlay();
  await flush();
  assert.equal(page.engine.state, "playing");
  assert.equal(page.engine.current().id, 278);
  assert.equal(page.diagnostics.filter(row => row.event === "source_retry").length, 1);
  page.audio.end();
  await flush();
  assert.equal(page.engine.current().id, 279);
});

test("a failed foreground retry stops at the retained track and one tap reloads it", async () => {
  const page = await startHiddenWithUnavailableSources();
  page.setHidden(false);
  await flush();
  page.audio.networkState = 3;
  page.audio.paused = false;
  page.audio.emitError();
  await flush();
  assert.equal(page.engine.state, "error");
  assert.equal(page.engine.playRequested, false);
  assert.equal(page.engine.isPlaying, false);
  assert.equal(page.engine.current().id, 278);
  page.setHidden(true);
  page.setHidden(false);
  await flush();
  assert.equal(page.engine.state, "error");
  page.engine.toggle();
  await flush();
  assert.equal(page.ops.filter(op => op === "src:/retried/278").length, 2);
  page.audio.emitCanPlay();
  await flush();
  assert.equal(page.engine.state, "playing");
  assert.equal(page.engine.current().id, 278);
});

test("manual pause and disposal cancel a held track's automatic restart", async () => {
  for (const action of ["pause", "dispose", "clearQueue"]) {
    const page = await startHiddenWithUnavailableSources();
    page.engine[action]();
    page.setHidden(false);
    page.windowTarget.dispatchEvent(new Event("pageshow"));
    await flush();
    assert.equal(eventNames(page.diagnostics).includes("source_retry"), false);
    assert.equal(page.ops.includes("src:/retried/278"), false);
  }
});

test("changing the queue while hidden invalidates the old source retry", async () => {
  const page = await startHiddenWithUnavailableSources();
  page.engine.loadQueue(makeTracks(2), 0);
  page.engine.play();
  await flush();
  page.setHidden(false);
  await flush();
  assert.equal(page.engine.current().id, 1);
  assert.equal(eventNames(page.diagnostics).includes("source_retry"), false);
});

test("position diagnostics distinguish the engine slider and Media Session controls", async () => {
  const page = createRuntimePage({ mediaSession: true });
  const controller = page.createMediaSessionController();
  page.engine.loadQueue(makeTracks(2));
  page.engine.play();
  await flush();
  page.engine.seek(0.5);
  page.mediaSessionStub.handlers.get("seekto")({ seekTime: 25 });
  const seeks = page.diagnostics.filter(row => row.event === "seek_request");
  assert.deepEqual(seeks.map(row => row.fields.detail.reason), ["seek", "media_controls"]);
  assert.deepEqual(seeks.map(row => row.fields.detail.target), [15, 25]);
  controller.dispose();
});
