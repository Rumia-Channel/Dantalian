import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../../static/js/player/engine.js", import.meta.url), "utf8");
const settle = () => new Promise(setImmediate);

// Model the browser boundary, not PlayerEngine: volume can echo writes without
// attenuating sound, Web Audio requires a gesture, and opaque media is silent.
function playerPage({
  userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15",
  platform = "MacIntel",
  maxTouchPoints = 5,
  elementVolumeWorks = false,
  volumeReadback = true,
  engineOptions = {},
} = {}) {
  const activation = { isActive: false };
  const contexts = [];
  const elements = [];

  class Audio extends EventTarget {
    constructor() {
      super();
      this._volume = 1;
      this._src = "";
      this.currentSrc = "";
      this.muted = false;
      this.paused = true;
      this.ended = false;
      this.currentTime = 0;
      this.duration = 30;
      this.readyState = 4;
      this.playbackRate = 1;
      this.preload = "metadata";
      this.buffered = { length: 1, start: () => 0, end: () => 30 };
      elements.push(this);
    }
    get volume() { return volumeReadback ? this._volume : 1; }
    set volume(value) { this._volume = value; }
    get src() { return this._src; }
    set src(value) {
      this._src = String(value || "");
      this.currentSrc = this._src;
      this.requestCrossOrigin = this.crossOrigin;
      if (this._src) this.ended = false;
    }
    load() {}
    removeAttribute(name) { if (name === "src") { this._src = ""; this.currentSrc = ""; } }
    pause() { this.paused = true; }
    play() {
      this.paused = false;
      this.ended = false;
      // Native play events are dispatched after the gesture handler returns.
      queueMicrotask(() => {
        this.dispatchEvent(new Event("play"));
        this.dispatchEvent(new Event("playing"));
      });
      return Promise.resolve();
    }
    end() {
      this.ended = true;
      this.paused = true;
      this.dispatchEvent(new Event("ended"));
    }
  }

  class AudioNode {
    connect(destination) { this.destination = destination; return destination; }
    disconnect() { this.destination = null; }
  }
  class AudioContext extends EventTarget {
    constructor() {
      super();
      this.state = "suspended";
      this.destination = new AudioNode();
      this.closed = false;
      contexts.push(this);
    }
    createMediaElementSource(audio) {
      const node = new AudioNode();
      node.context = this;
      audio.sourceNode = node;
      return node;
    }
    createGain() {
      const node = new AudioNode();
      node.gain = { value: 1 };
      return node;
    }
    resume() {
      if (activation.isActive) {
        this.state = "running";
        queueMicrotask(() => this.dispatchEvent(new Event("statechange")));
      }
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      this.closed = true;
      return Promise.resolve();
    }
  }

  const sandbox = vm.createContext({
    Audio, URL, setTimeout, clearTimeout, queueMicrotask, Event,
    window: { AudioContext, location: { href: "https://library.test/music/" } },
    navigator: { userAgent, platform, maxTouchPoints, userActivation: activation },
  });
  sandbox.__engineOptions = engineOptions;
  vm.runInContext(source, sandbox);
  const engine = vm.runInContext("new PlayerEngine(__engineOptions)", sandbox);
  return {
    engine,
    contexts,
    elements,
    gesture(callback) {
      activation.isActive = true;
      try { return callback(); } finally { activation.isActive = false; }
    },
    audibleLevel() {
      const audio = engine.audio;
      if (audio.paused || audio.muted || !audio.src) return 0;
      let level = elementVolumeWorks ? audio._volume : 1;
      let node = audio.sourceNode;
      if (!node) return level;
      const context = node.context;
      // Like Worker playback, the same-origin media URL redirects to storage.
      if (context.state !== "running" || audio.requestCrossOrigin !== "anonymous") return 0;
      while (node && node !== context.destination) {
        if (node.gain) level *= node.gain.value;
        node = node.destination;
      }
      return node === context.destination ? level : 0;
    },
  };
}

const tracks = [
  { id: 1, file_hash: "first.wav" },
  { id: 2, file_hash: "second.wav" },
];

for (const [name, options] of [
  ["desktop-mode iPadOS", {}],
  ["iPhone", { userAgent: "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15", platform: "iPhone", maxTouchPoints: 5 }],
  ["older iPad", { userAgent: "Mozilla/5.0 (iPad) AppleWebKit/605.1.15", platform: "iPad", volumeReadback: false }],
]) {
  test(`${name}: default output is native, creates no AudioContext, and mute uses element muted`, async () => {
    const page = playerPage(options);
    const { engine } = page;
    assert.equal(engine.outputMode, "native");
    assert.equal(engine.effectiveOutputMode, "native");
    assert.equal(engine.supportsElementVolume, false);
    assert.equal(page.contexts.length, 0, "native mode must not create an AudioContext");

    engine.setVolume(0.4);
    engine.loadQueue(tracks);
    page.gesture(() => engine.play());
    await settle();
    assert.equal(page.contexts.length, 0, "playback must stay on the native path");
    assert.equal(engine.audio.muted, false);

    engine.toggleMute();
    assert.equal(engine.audio.muted, true, "iOS native mode controls mute through audio.muted");
    assert.equal(page.audibleLevel(), 0);
    engine.toggleMute();
    assert.equal(engine.audio.muted, false);
    assert.equal(page.audibleLevel(), 1, "element volume is opaque on iOS, so unmuted native audio is not attenuated");
  });
}

test("iPadOS webaudio mode uses GainNode volume and keeps it across track changes", async () => {
  const page = playerPage({ engineOptions: { outputMode: "webaudio" } });
  const { engine } = page;
  assert.equal(engine.outputMode, "webaudio");
  assert.equal(engine.effectiveOutputMode, "webaudio");
  assert.equal(page.contexts.length, 1);

  engine.setVolume(0.4);
  engine.loadQueue(tracks);
  page.gesture(() => engine.play());
  await settle();
  assert.equal(page.audibleLevel(), 0.4, "saved volume must apply to the first audible frame");

  engine.setVolume(0.2);
  assert.equal(page.audibleLevel(), 0.2, "slider movement must attenuate the sound");
  engine.toggleMute();
  engine.setVolume(0.6);
  assert.equal(page.audibleLevel(), 0, "changing volume must not defeat mute");
  engine.toggleMute();
  assert.equal(page.audibleLevel(), 0.6, "unmute must restore the selected level");

  page.gesture(() => engine.next());
  await settle();
  assert.equal(page.audibleLevel(), 0.6, "track changes must keep the selected level");
});

test("iPadOS webaudio keeps one AudioContext and the gain level across a natural standby handoff", async () => {
  const page = playerPage({ engineOptions: { outputMode: "webaudio" } });
  const { engine } = page;
  engine.setVolume(0.45);
  engine.loadQueue(tracks);
  page.gesture(() => engine.play());
  await settle();
  assert.equal(page.audibleLevel(), 0.45);
  assert.equal(page.contexts.length, 1);

  const firstAudio = engine.audio;
  assert.ok(engine._standby && engine._standby.audio !== firstAudio, "the next track is preloaded on the standby element");
  const context = page.contexts[0];
  firstAudio.end();
  await settle();

  const nextAudio = engine.audio;
  assert.notEqual(nextAudio, firstAudio, "natural advance promotes the standby element");
  assert.equal(engine.state, "playing");
  assert.equal(page.contexts.length, 1, "the AudioContext is reused rather than closed between tracks");
  assert.equal(context.closed, false);
  assert.equal(nextAudio.sourceNode.context, context, "the promoted element is routed through the same context");
  assert.equal(page.audibleLevel(), 0.45, "the gain stays applied after the handoff");
  engine.setVolume(0.2);
  assert.equal(page.audibleLevel(), 0.2, "volume changes still apply after the handoff");

  engine.setOutputMode("native");
  assert.equal(context.closed, true);
  assert.equal(engine.audio.paused, false, "switching back to native keeps playing");
});

test("desktop Safari always uses direct element volume even when webaudio is requested", async () => {
  const page = playerPage({
    maxTouchPoints: 0,
    elementVolumeWorks: true,
    engineOptions: { outputMode: "webaudio" },
  });
  const { engine } = page;
  assert.equal(engine.supportsElementVolume, true);
  assert.equal(engine.effectiveOutputMode, "native");
  assert.equal(page.contexts.length, 0, "desktop must not create an AudioContext");

  engine.setVolume(0.4);
  engine.loadQueue(tracks);
  page.gesture(() => engine.play());
  await settle();
  assert.equal(page.audibleLevel(), 0.4);
  engine.toggleMute();
  assert.equal(page.audibleLevel(), 0);
});

for (const state of ["suspended", "interrupted"]) {
  test(`iPadOS webaudio: user playback recovers sound from an AudioContext that is ${state}`, async () => {
    const page = playerPage({ engineOptions: { outputMode: "webaudio" } });
    const { engine } = page;
    engine.setVolume(0.3);
    engine.loadQueue(tracks);
    page.gesture(() => engine.play());
    await settle();
    assert.equal(page.audibleLevel(), 0.3);

    engine.pause();
    page.contexts[0].state = state;
    page.gesture(() => engine.play());
    await settle();
    assert.equal(page.audibleLevel(), 0.3, "resume must run inside the play gesture");

    page.contexts[0].state = state;
    page.gesture(() => engine.playQueueIndex(1));
    await settle();
    assert.equal(page.audibleLevel(), 0.3, "track selection must resume before async source loading");
  });
}

test("live webaudio to native migration swaps in a fresh element and closes the old AudioContext", async () => {
  const page = playerPage({ engineOptions: { outputMode: "webaudio" } });
  const { engine } = page;
  engine.loadQueue(tracks);
  page.gesture(() => engine.play());
  await settle();

  const oldAudio = engine.audio;
  const context = page.contexts[0];
  engine.setPosition(12.5);
  engine.toggleMute();
  const events = [];
  engine.on("outputmodechange", (event) => events.push(event));

  assert.equal(engine.setOutputMode("native"), "native");
  const freshAudio = engine.audio;
  assert.notEqual(freshAudio, oldAudio, "native restoration must use a fresh HTMLAudioElement");
  assert.equal(freshAudio.src, oldAudio.src, "src is preserved");
  assert.equal(freshAudio.currentTime, 12.5, "currentTime is preserved");
  assert.equal(freshAudio.muted, true, "muted state is preserved");
  assert.equal(freshAudio.paused, false, "playback continues on the fresh element");
  assert.equal(oldAudio.paused, true, "old element is stopped");
  assert.equal(context.closed, true, "old AudioContext is closed");
  assert.equal(events.length, 1);
  assert.equal(events[0].effectiveOutputMode, "native");

  await settle();
  assert.equal(engine.state, "playing", "engine media listeners are attached to the replacement element");
  oldAudio.dispatchEvent(new Event("pause"));
  assert.equal(engine.state, "playing", "detached old element no longer drives engine state");
});
