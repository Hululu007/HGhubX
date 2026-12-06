import { isLinuxWebKit, platform } from "../../shared/api/api";
import { updatePlaybackAudioSummary, type CompatAudioState } from "../../shared/diagnostics/playbackDiagnostics";

/**
 * Compatibility audio output route for TV / WebView devices whose direct media
 * audio sink suffers from sample-rate doubling or AAudio low-latency clock drift.
 *
 * Routes `<video>` through an explicit stereo Web Audio graph on a shared
 * `AudioContext({ latencyHint: "playback" })`, forcing software resampling to
 * the device's native AudioContext sample rate before OS output.
 *
 * Safety boundary: `createMediaElementSource()` permanently takes over the
 * element's audio output and stays silent if `AudioContext.state !== "running"`
 * or if the media source is CORS-opaque. Never create the source node until the
 * context is running and the media source is readable.
 */

type CompatChain = {
  ctx: AudioContext;
  video: HTMLVideoElement;
  source: MediaElementAudioSourceNode;
  stereo: GainNode;
  disposed: boolean;
  onPlay: () => void;
  onStop: () => void;
};

const chains = new WeakMap<HTMLVideoElement, CompatChain>();
const sourceNodes = new WeakMap<AudioContext, WeakMap<HTMLVideoElement, MediaElementAudioSourceNode>>();
const wanted = new WeakMap<HTMLVideoElement, boolean>();
const pendingGesture = new WeakMap<HTMLVideoElement, () => void>();
const pendingSource = new WeakMap<HTMLVideoElement, () => void>();
const attachedRefs: WeakRef<HTMLVideoElement>[] = [];

let sharedContext: AudioContext | null = null;
let suspendTimer = 0;

function audioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  return window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    ?? null;
}

export function isCompatAudioSupported(): boolean {
  return Boolean(audioContextCtor()) && platform !== "ios" && !isLinuxWebKit;
}

function createContext(): AudioContext | null {
  const Ctor = audioContextCtor();
  if (!Ctor) return null;
  try {
    return new Ctor({ latencyHint: "playback" });
  } catch {
    try {
      return new Ctor();
    } catch {
      return null;
    }
  }
}

function getContext(): AudioContext | null {
  if (sharedContext?.state === "closed") sharedContext = null;
  if (!sharedContext) sharedContext = createContext();
  return sharedContext;
}

function setState(video: HTMLVideoElement, state: CompatAudioState, ctx?: AudioContext | null) {
  video.dataset.compatAudio = state;
  const activeCtx = ctx ?? sharedContext;
  updatePlaybackAudioSummary({
    compatAudio: state,
    audioContextRate: activeCtx && Number.isFinite(activeCtx.sampleRate) ? activeCtx.sampleRate : null,
    audioContextState: activeCtx?.state ?? null,
  });
}

function canSampleElementAudio(video: HTMLVideoElement): "ready" | "empty" | "opaque" {
  const current = video.currentSrc || video.src;
  if (!current) return "empty";
  if (current.startsWith("blob:") || current.startsWith("data:")) return "ready";
  try {
    const url = new URL(current, location.href);
    return (url.origin !== "null" && url.origin === location.origin) || Boolean(video.crossOrigin) ? "ready" : "opaque";
  } catch {
    return "opaque";
  }
}

function anyAttachedVideoPlaying(): boolean {
  for (let i = attachedRefs.length - 1; i >= 0; i -= 1) {
    const el = attachedRefs[i].deref();
    if (!el) {
      attachedRefs.splice(i, 1);
      continue;
    }
    if (el.isConnected && !el.paused && !el.ended) return true;
  }
  return false;
}

function scheduleContextIdleCheck(ctx: AudioContext) {
  if (suspendTimer) window.clearTimeout(suspendTimer);
  suspendTimer = window.setTimeout(() => {
    suspendTimer = 0;
    if (ctx.state === "running" && !anyAttachedVideoPlaying()) {
      void ctx.suspend().catch(() => {});
    }
  }, 320);
}

function clearPending(video: HTMLVideoElement) {
  const gestureCleanup = pendingGesture.get(video);
  if (gestureCleanup) {
    gestureCleanup();
    pendingGesture.delete(video);
  }
  const sourceCleanup = pendingSource.get(video);
  if (sourceCleanup) {
    sourceCleanup();
    pendingSource.delete(video);
  }
}

function waitForReadableSource(video: HTMLVideoElement, ctx: AudioContext) {
  if (pendingSource.has(video)) return;
  const onSource = () => {
    cleanup();
    if (wanted.get(video)) attach(video, ctx);
  };
  const cleanup = () => {
    video.removeEventListener("loadedmetadata", onSource);
    video.removeEventListener("play", onSource);
    video.removeEventListener("playing", onSource);
    pendingSource.delete(video);
  };
  video.addEventListener("loadedmetadata", onSource, { once: true });
  video.addEventListener("play", onSource, { once: true });
  video.addEventListener("playing", onSource, { once: true });
  pendingSource.set(video, cleanup);
}

function waitForGesture(video: HTMLVideoElement, ctx: AudioContext) {
  if (pendingGesture.has(video)) return;
  let done = false;
  const docEvents = ["pointerdown", "click", "keydown", "touchend"] as const;
  const mediaEvents = ["play", "playing"] as const;
  const cleanup = () => {
    done = true;
    for (const event of docEvents) document.removeEventListener(event, unlock, true);
    for (const event of mediaEvents) video.removeEventListener(event, unlock);
    pendingGesture.delete(video);
  };
  const onUnlocked = () => {
    if (done || ctx.state !== "running") return;
    cleanup();
    if (wanted.get(video)) attach(video, ctx);
  };
  const unlock = () => {
    if (done || !wanted.get(video)) {
      cleanup();
      return;
    }
    if (ctx.state === "running") {
      onUnlocked();
      return;
    }
    void ctx.resume().then(onUnlocked).catch(() => { /* Keep listening for a valid gesture. */ });
  };
  for (const event of docEvents) document.addEventListener(event, unlock, true);
  for (const event of mediaEvents) video.addEventListener(event, unlock);
  pendingGesture.set(video, cleanup);
}

function attach(video: HTMLVideoElement, ctx: AudioContext) {
  if (!wanted.get(video)) return;
  const existing = chains.get(video);
  if (existing) {
    clearPending(video);
    if (suspendTimer) {
      window.clearTimeout(suspendTimer);
      suspendTimer = 0;
    }
    void existing.ctx.resume().catch(() => {});
    setState(video, "on", existing.ctx);
    return;
  }

  if (ctx.state !== "running") {
    setState(video, "pending", ctx);
    waitForGesture(video, ctx);
    void ctx.resume().then(() => {
      if (wanted.get(video) && ctx.state === "running") attach(video, ctx);
    }).catch(() => {});
    return;
  }

  const eligibility = canSampleElementAudio(video);
  if (eligibility === "empty") {
    setState(video, "pending", ctx);
    waitForReadableSource(video, ctx);
    return;
  }
  if (eligibility === "opaque") {
    clearPending(video);
    setState(video, "unsupported", ctx);
    return;
  }
  clearPending(video);

  try {
    let ctxSources = sourceNodes.get(ctx);
    if (!ctxSources) {
      ctxSources = new WeakMap<HTMLVideoElement, MediaElementAudioSourceNode>();
      sourceNodes.set(ctx, ctxSources);
    }
    let source = ctxSources.get(video);
    if (!source) {
      source = ctx.createMediaElementSource(video);
      ctxSources.set(video, source);
    }

    const stereo = ctx.createGain();
    stereo.gain.value = 1;
    stereo.channelCount = 2;
    stereo.channelCountMode = "explicit";
    stereo.channelInterpretation = "speakers";

    source.connect(stereo);
    stereo.connect(ctx.destination);

    const onPlay = () => {
      if (chain.disposed) return;
      if (suspendTimer) {
        window.clearTimeout(suspendTimer);
        suspendTimer = 0;
      }
      void ctx.resume().then(() => {
        if (!chain.disposed && wanted.get(video)) setState(video, "on", ctx);
      }).catch(() => {});
    };
    const onStop = () => {
      scheduleContextIdleCheck(ctx);
    };
    const chain: CompatChain = {
      ctx,
      video,
      source,
      stereo,
      disposed: false,
      onPlay,
      onStop,
    };
    chains.set(video, chain);
    attachedRefs.push(new WeakRef(video));
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlay);
    video.addEventListener("pause", onStop);
    video.addEventListener("ended", onStop);
    setState(video, "on", ctx);
  } catch {
    setState(video, "unsupported", ctx);
  }
}

function destroyChain(video: HTMLVideoElement) {
  for (let i = attachedRefs.length - 1; i >= 0; i -= 1) {
    const el = attachedRefs[i].deref();
    if (!el || el === video) attachedRefs.splice(i, 1);
  }
  const chain = chains.get(video);
  if (!chain) return;
  chains.delete(video);
  chain.disposed = true;
  video.removeEventListener("play", chain.onPlay);
  video.removeEventListener("playing", chain.onPlay);
  video.removeEventListener("pause", chain.onStop);
  video.removeEventListener("ended", chain.onStop);
  for (const node of [chain.source, chain.stereo]) {
    try { node.disconnect(); } catch { /* ignore */ }
  }
  scheduleContextIdleCheck(chain.ctx);
}

/** Permanently detach all audio nodes and listeners once the element leaves the DOM. */
export function disposeCompatAudio(video: HTMLVideoElement | null) {
  if (!video) return;
  wanted.delete(video);
  clearPending(video);
  if (!video.isConnected) {
    destroyChain(video);
    return;
  }
  queueMicrotask(() => {
    if (!video.isConnected && !wanted.get(video)) destroyChain(video);
  });
}

/** Apply the audio compatibility route lazily; untouched when disabled. */
export function setCompatAudio(video: HTMLVideoElement | null, enabled: boolean) {
  if (!video) return;
  wanted.set(video, enabled);
  if (!enabled) {
    clearPending(video);
    // Keep pass-through connected if already attached on this element until remount/unmount
    // so disabling in-place never silences an already-hijacked HTMLVideoElement.
    const existing = chains.get(video);
    setState(video, "off", existing?.ctx ?? null);
    if (existing && (video.paused || video.ended)) scheduleContextIdleCheck(existing.ctx);
    return;
  }

  if (!isCompatAudioSupported()) {
    clearPending(video);
    setState(video, "unsupported", null);
    return;
  }

  const eligibility = canSampleElementAudio(video);
  if (eligibility === "opaque") {
    clearPending(video);
    setState(video, "unsupported", null);
    return;
  }

  const ctx = getContext();
  if (!ctx) {
    setState(video, "unsupported", null);
    return;
  }
  setState(video, "pending", ctx);
  if (ctx.state === "running") {
    attach(video, ctx);
    return;
  }
  const activate = () => {
    if (wanted.get(video) && ctx.state === "running") attach(video, ctx);
  };
  waitForGesture(video, ctx);
  void ctx.resume().then(activate).catch(() => { /* Wait for the next explicit gesture. */ });
}
