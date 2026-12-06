"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Action, Envelope } from "../core/actions";
import { isBroadcast, shouldApply } from "../core/actions";
import { detectBudget, type Budget, type VideoQuality } from "../core/budget";
import { needsResync, projectFrame, type TransportSnapshot } from "../core/clock";
import { fold, step } from "../core/fold";
import { FRESH_VIEW, initialStateFor, reduceViewer, resumeFrame } from "../core/reducer";
import { DEFAULT_VIEWER_STATE, type ReviewItem, type ViewerState } from "../core/types";
import { GLRenderer, type ViewParams } from "../render/gl";
import { createSource, DecodedVideoSource, VideoElementSource } from "../sources";
import type { CacheStats, FrameSource, SourceContext, TexSource } from "../sources/types";
import { LayeredSource } from "../sources/layered";
import { sharedLedger, storedCacheLimit } from "../sources/ledger";
import {
  setStoredSharpenOnPause,
  setStoredVideoQuality,
  storedLinkView,
  storedSharpenOnPause,
  storedVideoQuality,
} from "../sources/playback-prefs";
import type { SessionApi } from "./useSession";

/** Master heartbeat. Cheap: one small message, and idle beats change nothing. */
const SYNC_INTERVAL_MS = 5_000;

export interface ViewerApi {
  state: ViewerState;
  /** The detected memory tier. Exposed so the cache control can offer "Auto". */
  budget: Budget;
  item: ReviewItem | null;
  items: ReviewItem[];
  source: FrameSource | null;
  stats: CacheStats | null;
  dispatch: (action: Action, opts?: { broadcast?: boolean }) => void;
  /** Frame stepping that respects loop mode. */
  stepFrame: (delta: number) => void;
  glReady: boolean;
  glError: string | null;
  viewParams: () => ViewParams;
  /** The compare pane's view, or null when there is no such pane. */
  compareViewParams: () => ViewParams | null;
  /** Force a redraw when something outside viewer state changed. */
  invalidate: () => void;
  fallbackNotice: string | null;
  /** The item in the compare pane, or null when there is no such pane. */
  compareItem: ReviewItem | null;
  /** The live source for a file, if one is open — e.g. to read its cache size. */
  sourceOf: (id: string) => FrameSource | null;
  /** Resolution video is cached at. Changing it re-decodes open videos. */
  videoQuality: VideoQuality;
  setVideoQuality: (q: VideoQuality) => void;
  /** Swap a paused, downscaled video frame for a native-resolution decode. */
  sharpenOnPause: boolean;
  setSharpenOnPause: (on: boolean) => void;
}

export interface UseViewerOptions {
  items: ReviewItem[];
  session: SessionApi;
  glCanvasRef: React.RefObject<HTMLCanvasElement | null>;
  overlayCanvasRef: React.RefObject<HTMLCanvasElement | null>;
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** Draws annotations, guides and live ink on top of the rendered frame. */
  drawOverlay: (params: ViewParams, frame: number) => void;
  initial?: Partial<ViewerState>;
  pdfWorkerUrl?: string;
  forcedBudget?: keyof BudgetKeys;
  /** Frames carrying annotations, for pause-on-annotated. */
  annotatedFrames: number[];
  onFrameChange?: (frame: number) => void;
  /**
   * A second pane showing another item beside the first: same frame, same
   * colour and flips, and the same zoom and pan while the view is linked.
   * Local to this screen; never broadcast.
   */
  compareItemId?: string | null;
  /** `drawOverlay` for the compare pane, with that item's notes. */
  drawCompareOverlay?: (params: ViewParams, frame: number) => void;
  compareCanvasRef?: React.RefObject<HTMLCanvasElement | null>;
  compareContainerRef?: React.RefObject<HTMLDivElement | null>;
}

/** A native-resolution frame for a paused, downscaled video, and the one being waited on. */
interface SharpSlot {
  /** Keyed "itemId:frame" so a stale answer is ignored. */
  have: { key: string; tex: TexSource } | null;
  want: string | null;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const emptySharpSlot = (): SharpSlot => ({ have: null, want: null, timer: undefined });

type BudgetKeys = { workstation: 1; laptopLarge: 1; laptopSmall: 1; tablet: 1; conservative: 1 };

export function useViewer(opts: UseViewerOptions): ViewerApi {
  const {
    items,
    session,
    glCanvasRef,
    overlayCanvasRef,
    containerRef,
    drawOverlay,
    initial,
    pdfWorkerUrl = "/pdf.worker.min.mjs",
    annotatedFrames,
    onFrameChange,
    compareItemId = null,
    compareCanvasRef,
    compareContainerRef,
  } = opts;

  const budget: Budget = useMemo(
    () => detectBudget(opts.forcedBudget ? { forced: opts.forcedBudget } : {}),
    [opts.forcedBudget],
  );

  const [state, setState] = useState<ViewerState>(() =>
    initialStateFor(items, { linkView: storedLinkView(), ...initial }, DEFAULT_VIEWER_STATE),
  );
  const [glReady, setGlReady] = useState(false);
  const [glError, setGlError] = useState<string | null>(null);
  const [stats, setStats] = useState<CacheStats | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [videoQuality, setVideoQualityState] = useState<VideoQuality>(storedVideoQuality);
  const [sharpenOnPause, setSharpenState] = useState(storedSharpenOnPause);
  const sharpenRef = useRef(sharpenOnPause);
  sharpenRef.current = sharpenOnPause;
  // One per pane: a compare pane left soft beside a sharpened main pane would
  // read as a difference between the two files.
  const sharpRef = useRef<SharpSlot>(emptySharpSlot());
  const compareSharpRef = useRef<SharpSlot>(emptySharpSlot());

  const stateRef = useRef(state);
  stateRef.current = state;
  // The render loop reads the session through a ref so that role changes,
  // presence updates and peer latency never restart it. A rAF loop that is
  // cancelled and recreated on every render drops frames and resets its own
  // pacing state.
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const annotatedRef = useRef(annotatedFrames);
  annotatedRef.current = annotatedFrames;
  const drawOverlayRef = useRef(drawOverlay);
  drawOverlayRef.current = drawOverlay;
  const drawCompareOverlayRef = useRef(opts.drawCompareOverlay);
  drawCompareOverlayRef.current = opts.drawCompareOverlay;

  const rendererRef = useRef<GLRenderer | null>(null);
  const compareRendererRef = useRef<GLRenderer | null>(null);
  const sourcesRef = useRef(new Map<string, FrameSource>());
  const rafRef = useRef<number | null>(null);
  const dirtyRef = useRef(true);
  const transportRef = useRef<TransportSnapshot>({
    playing: false,
    frame: state.frame,
    rate: 1,
    at: Date.now(),
  });
  const lastAnnotatedStop = useRef(-1);

  const item = items[state.itemIndex] ?? null;
  const compareItem = (compareItemId && items.find((i) => i.id === compareItemId)) || null;
  const compareRef = useRef(compareItem);
  compareRef.current = compareItem;

  const sourceCtx: SourceContext = useMemo(
    () => ({
      maxCacheWidth: budget.maxCacheWidth,
      ramBudget: budget.ram,
      viewportWidth: containerRef.current?.clientWidth
        ? containerRef.current.clientWidth * (window.devicePixelRatio || 1)
        : 1600,
      pdfWorkerUrl,
      videoQuality,
    }),
    [budget, pdfWorkerUrl, containerRef, videoQuality],
  );

  const invalidate = useCallback(() => {
    dirtyRef.current = true;
  }, []);

  // Size the tab-wide frame ledger before any source can reserve against it —
  // declared above the source effect so it runs first. The ledger's own default
  // is a conservative 512 MB, which on a workstation would cap an HDR sequence
  // at a fraction of what actually fits.
  //
  // A ceiling set by hand wins over detection: only the person at the machine
  // knows they have a shot open that is worth holding whole.
  useEffect(() => {
    sharedLedger(storedCacheLimit() ?? budget.ram);
  }, [budget.ram]);

  // ── Source lifecycle ────────────────────────────────────────────────────────
  const getSource = useCallback(
    (target: ReviewItem): FrameSource => {
      const existing = sourcesRef.current.get(target.id);
      if (existing) return existing;

      const src = createSource(target, sourceCtx, budget);

      // A WebCodecs failure must not lose the review — fall back to <video>.
      if (src instanceof DecodedVideoSource) {
        void src.ready().catch((e) => {
          if (sourcesRef.current.get(target.id) !== src) return;
          setFallbackNotice(
            `${target.label}: frame cache unavailable (${e instanceof Error ? e.message : e}) — using video playback`,
          );
          src.dispose();
          const fb = new VideoElementSource(target);
          sourcesRef.current.set(target.id, fb);
          fb.onChange(invalidate);
          void fb.ready().catch(() => {});
          invalidate();
        });
      } else {
        void src.ready().catch(() => {});
      }

      src.onChange(invalidate);
      sourcesRef.current.set(target.id, src);
      return src;
    },
    [sourceCtx, budget, invalidate],
  );

  /**
   * Give a clip that has just been opened the memory to hold all of itself.
   *
   * A video left a moment ago stays decoded so going back to it is instant,
   * but two 1080p clips are ~4 GB together and the cache is usually 2 GB. The
   * new clip used to get whatever was left — 18 frames of 240 — and, decoded
   * once, never got the rest, so it played as a stutter. The clip on screen
   * matters more than one that is not: off-screen videos give their frames up
   * first. If it still cannot fit (both panes of a side-by-side holding big
   * clips), it streams through <video>, which plays smoothly, rather than
   * caching a fraction of itself.
   */
  const makeRoomFor = useCallback(
    (target: ReviewItem, src: DecodedVideoSource, shown: Set<string>) => {
      const ledger = sharedLedger();
      const free = () => ledger.bytesLimit - ledger.bytesUsed;
      if (src.bytesNeeded <= free()) return;
      for (const [id, other] of [...sourcesRef.current]) {
        if (src.bytesNeeded <= free()) break;
        if (shown.has(id) || !(other instanceof DecodedVideoSource)) continue;
        other.dispose();
        sourcesRef.current.delete(id);
        rendererRef.current?.purge(`frame:${id}:`);
        rendererRef.current?.purge(`sharp:${id}:`);
      }
      if (src.bytesNeeded <= free()) return;
      src.dispose();
      const need = Math.ceil(src.bytesNeeded / (1024 * 1024));
      const left = Math.max(0, Math.floor(free() / (1024 * 1024)));
      const fb = new VideoElementSource(
        target,
        `streaming: needs ${need} MB to cache and ${left} MB is free with the other pane open — lower the resolution or raise the cache to cache both`,
      );
      fb.onChange(invalidate);
      void fb.ready().catch(() => {});
      sourcesRef.current.set(target.id, fb);
    },
    [invalidate],
  );

  const source = item ? sourcesRef.current.get(item.id) ?? null : null;

  // A new quality means new cache dimensions, which a source fixes when it is
  // built — so open videos are dropped here and the effect below rebuilds the
  // current one. Declared first so it runs before that effect does.
  const qualityRef = useRef(videoQuality);
  useEffect(() => {
    if (qualityRef.current === videoQuality) return;
    qualityRef.current = videoQuality;
    for (const [id, src] of [...sourcesRef.current]) {
      if (src.item.kind !== "video") continue;
      src.dispose();
      sourcesRef.current.delete(id);
      rendererRef.current?.purge(`frame:${id}:`);
      rendererRef.current?.purge(`sharp:${id}:`);
    }
    for (const slot of [sharpRef.current, compareSharpRef.current]) {
      slot.have = null;
      slot.want = null;
    }
    compareRendererRef.current?.purge("frame:");
    compareRendererRef.current?.purge("sharp:");
  }, [videoQuality]);

  useEffect(() => {
    // An item we already know is broken gets no source — attempting to decode
    // it again would only produce a second, less informative error.
    if (!item || item.unavailable) return;
    const shown = new Set([item.id, compareItem?.id].filter((id): id is string => !!id));
    for (const target of [item, compareItem]) {
      if (!target || target.unavailable) continue;
      const fresh = !sourcesRef.current.has(target.id);
      const src = getSource(target);
      if (fresh && src instanceof DecodedVideoSource) makeRoomFor(target, src, shown);
    }
    invalidate();

    // Warm the next few items so navigation is instant — but only stills and
    // pages. Prefetching a video would start a second decoder holding its own
    // gigabyte of frames, and with prefetchItems > 1 that multiplies. Videos
    // are decoded when you actually open them.
    const ahead = budget.prefetchItems;
    for (let d = 1; d <= ahead; d++) {
      const next = itemsRef.current[state.itemIndex + d];
      if (next && next.kind !== "video") getSource(next);
    }

    // Drop sources well outside the prefetch window.
    for (const [id, src] of [...sourcesRef.current]) {
      const idx = itemsRef.current.findIndex((i) => i.id === id);
      if (idx !== -1 && id === compareItem?.id) continue;
      if (idx === -1 || Math.abs(idx - state.itemIndex) > ahead + 1) {
        src.dispose();
        sourcesRef.current.delete(id);
        rendererRef.current?.purge(`frame:${id}:`);
        rendererRef.current?.purge(`sharp:${id}:`);
        rendererRef.current?.purge(`layer:`);
      }
    }
  }, [item, compareItem, state.itemIndex, getSource, makeRoomFor, budget.prefetchItems, invalidate]);

  useEffect(() => {
    const map = sourcesRef.current;
    return () => {
      for (const s of map.values()) s.dispose();
      map.clear();
    };
  }, []);

  // ── Renderer ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const canvas = glCanvasRef.current;
    if (!canvas) return;
    const r = new GLRenderer(canvas);
    r.vramBudget = budget.vram;
    const ok = r.init(() => {
      // Context loss is expected near the cap; rebuild rather than surrender.
      setGlError("GPU context was lost — rebuilding");
      invalidate();
      setTimeout(() => setGlError(null), 2500);
    });
    if (!ok) {
      setGlError("WebGL2 unavailable in this browser");
      return;
    }
    rendererRef.current = r;
    setGlReady(true);
    invalidate();
    return () => {
      r.dispose();
      rendererRef.current = null;
      setGlReady(false);
    };
  }, [glCanvasRef, budget.vram, invalidate]);

  // The compare pane has its own canvas, so its own context and texture cache.
  // It only ever shows one frame of one item, hence the small share of VRAM.
  const comparing = compareItem !== null;
  useEffect(() => {
    const canvas = compareCanvasRef?.current;
    if (!comparing || !canvas) return;
    const r = new GLRenderer(canvas);
    r.vramBudget = budget.vram / 4;
    if (!r.init(invalidate)) return;
    compareRendererRef.current = r;
    invalidate();
    return () => {
      r.dispose();
      compareRendererRef.current = null;
    };
  }, [comparing, compareCanvasRef, budget.vram, invalidate]);

  // A different item in the pane: the old one's textures are dead weight.
  useEffect(() => {
    const slot = compareSharpRef.current;
    return () => {
      compareRendererRef.current?.purge("frame:");
      compareRendererRef.current?.purge("sharp:");
      slot.have = null;
      slot.want = null;
    };
  }, [compareItemId]);

  // ── Transport snapshot ──────────────────────────────────────────────────────
  const resetTransport = useCallback(
    (playing: boolean, frame: number, rate: number) => {
      transportRef.current = {
        playing,
        frame,
        rate,
        at: session.clock.sharedNow(),
      };
    },
    [session.clock],
  );

  /**
   * The master's state, whole. Every other action is a delta, so one dropped
   * message strands a follower on the wrong flip or channel until that field
   * happens to change again. Sent on a heartbeat and to anyone who joins.
   */
  const sendSnapshot = useCallback(() => {
    const s = sessionRef.current;
    if (!s.isMaster) return;
    const st = stateRef.current;
    s.send({
      a: "sync",
      s: {
        itemIndex: st.itemIndex,
        flipH: st.flipH,
        flipV: st.flipV,
        rotate: st.rotate,
        color: st.color,
        guides: st.guides,
        layers: st.layers,
        soloLayer: st.soloLayer,
        composite: st.composite,
        zoom: st.zoom,
        panX: st.panX,
        panY: st.panY,
        fit: st.fit,
      },
    });
  }, []);

  // ── Dispatch ────────────────────────────────────────────────────────────────
  const dispatch = useCallback(
    (action: Action, dispatchOpts: { broadcast?: boolean } = {}) => {
      const before = stateRef.current;
      const next = reduceViewer(before, action, {
        items: itemsRef.current,
        followView: sessionRef.current.followView,
      });

      if (next !== before) {
        stateRef.current = next;
        setState(next);
        invalidate();
      }

      // Any action that changes the playhead or its motion restarts the clock
      // projection, otherwise followers extrapolate from a stale origin.
      if (
        action.a === "play" ||
        action.a === "pause" ||
        action.a === "seek" ||
        action.a === "goto" ||
        action.a === "rate" ||
        action.a === "loop" ||
        action.a === "fps"
      ) {
        resetTransport(next.playing, next.frame, next.rate);
      }
      if (action.a === "transport") {
        transportRef.current = {
          playing: action.playing,
          frame: action.frame,
          rate: action.rate,
          // A remote timestamp is only meaningful once the clocks have been
          // measured against each other. Before that, anchor to our own now:
          // the cost is one network hop of lag (milliseconds on a LAN) instead
          // of the two machines' full clock skew (potentially seconds).
          at: session.clock.synced ? action.at : session.clock.sharedNow(),
        };
      }

      const shouldSend =
        dispatchOpts.broadcast !== false &&
        isBroadcast(action.a, { isMaster: session.isMaster });

      if (shouldSend) {
        // Transport travels as a clock-anchored snapshot rather than a bare
        // frame number — that is what keeps followers smooth without
        // per-frame traffic.
        if (action.a === "play" || action.a === "pause" || action.a === "seek") {
          session.send({
            a: "transport",
            playing: next.playing,
            frame: next.frame,
            rate: next.rate,
            at: session.clock.sharedNow(),
          });
        } else if (action.a === "goto") {
          // Where a file reopens depends on this screen's memory of it, which a
          // follower does not share — so send the answer, not the question,
          // and the layer and framing state that came back with it.
          session.send({ a: "goto", item: next.itemIndex, frame: next.frame });
          sendSnapshot();
        } else {
          session.send(action);
        }
      }
    },
    [invalidate, resetTransport, session, sendSnapshot],
  );

  const dispatchRef = useRef(dispatch);
  dispatchRef.current = dispatch;

  /**
   * Backstop only. Browsers throttle timers in a hidden tab to about once a
   * minute, so this is not the mechanism to rely on — the one that matters is
   * `hello` → snapshot, which is event-driven and fires the moment a screen
   * comes back to the foreground.
   */
  useEffect(() => {
    const timer = setInterval(sendSnapshot, SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [sendSnapshot]);

  // ── Remote actions ──────────────────────────────────────────────────────────
  useEffect(() => {
    return session.subscribe((e: Envelope) => {
      const s = sessionRef.current;
      // Someone just joined, or came back from a suspended tab. Do not make
      // them wait up to a heartbeat to find out what they are looking at.
      if (e.a === "hello" && s.isMaster) sendSnapshot();
      if (!shouldApply(e.a, { role: s.role, followView: s.followView })) return;
      dispatchRef.current(e as Action, { broadcast: false });
    });
    // subscribe is stable; role/followView are read live from the ref so a
    // role change does not resubscribe (and drop queued events).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.subscribe, sendSnapshot]);

  const stepFrame = useCallback(
    (delta: number) => {
      const st = stateRef.current;
      const n = itemsRef.current[st.itemIndex]?.frameCount ?? 1;
      dispatchRef.current({ a: "seek", frame: step(st.frame, delta, n, st.loop) });
    },
    [],
  );

  const viewParams = useCallback((): ViewParams => {
    const st = stateRef.current;
    const it = itemsRef.current[st.itemIndex];
    const canvas = glCanvasRef.current;
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const cw = Math.max(1, Math.round((containerRef.current?.clientWidth ?? canvas?.width ?? 1) * dpr));
    const ch = Math.max(1, Math.round((containerRef.current?.clientHeight ?? canvas?.height ?? 1) * dpr));
    return {
      canvasWidth: cw,
      canvasHeight: ch,
      mediaWidth: it?.width ?? 1,
      mediaHeight: it?.height ?? 1,
      zoom: st.zoom,
      panX: st.panX * dpr,
      panY: st.panY * dpr,
      flipH: st.flipH,
      flipV: st.flipV,
      rotate: st.rotate,
      color: st.color,
      // A property of the file, not of the session, so it is deliberately not
      // part of ViewerState and never travels on the sync bus — every host
      // reads the same item and derives the same transform.
      sourcePrimaries: it?.colorSpace?.primaries,
    };
  }, [glCanvasRef, containerRef]);

  /** The main pane's view, re-aimed at the compare pane's item and box. */
  const compareViewParams = useCallback((): ViewParams | null => {
    const it = compareRef.current;
    const el = compareContainerRef?.current;
    if (!it || !el) return null;
    const dpr = window.devicePixelRatio || 1;
    const st = stateRef.current;
    // Unlinked, the pane frames its item the way that item was last left —
    // which is also where a swap will find it.
    const own = st.linkView ? null : st.remembered[it.id] ?? FRESH_VIEW;
    return {
      ...viewParams(),
      ...(own ? { zoom: own.zoom, panX: own.panX * dpr, panY: own.panY * dpr } : null),
      canvasWidth: Math.max(1, Math.round(el.clientWidth * dpr)),
      canvasHeight: Math.max(1, Math.round(el.clientHeight * dpr)),
      mediaWidth: it.width,
      mediaHeight: it.height,
      sourcePrimaries: it.colorSpace?.primaries,
    };
  }, [viewParams, compareContainerRef]);

  // ── Render loop ─────────────────────────────────────────────────────────────
  useEffect(() => {
    let running = true;
    let lastStatsAt = 0;

    // Once the playhead has sat still briefly, ask for this frame at native
    // resolution; the draw uses it while it still matches. The delay keeps
    // frame-stepping and scrubbing from queueing a decode per frame.
    const sharpened = (
      slot: SharpSlot,
      src: FrameSource,
      frame: number,
      playing: boolean,
    ): TexSource | null => {
      const key = `${src.item.id}:${frame}`;
      const soft =
        !playing &&
        sharpenRef.current &&
        src instanceof DecodedVideoSource &&
        src.cacheWidth < src.width
          ? src
          : null;
      if (!soft) {
        if (slot.want) {
          slot.want = null;
          clearTimeout(slot.timer);
        }
        return null;
      }
      if (slot.have?.key !== key && slot.want !== key) {
        slot.want = key;
        clearTimeout(slot.timer);
        slot.timer = setTimeout(() => {
          if (slot.want !== key) return;
          void soft
            .fullRes(frame)
            .then((tex) => {
              if (!tex || slot.want !== key) return;
              slot.have = { key, tex };
              dirtyRef.current = true;
            })
            .catch(() => {});
        }, 150);
      }
      return slot.have?.key === key ? slot.have.tex : null;
    };

    const loop = () => {
      if (!running) return;
      rafRef.current = requestAnimationFrame(loop);

      const st = stateRef.current;
      const it = itemsRef.current[st.itemIndex];
      const renderer = rendererRef.current;
      if (!it || !renderer || renderer.contextLost) return;

      const src = sourcesRef.current.get(it.id);
      if (!src) return;

      // ── advance the playhead ────────────────────────────────────────────────
      let frame = st.frame;
      if (st.playing) {
        if (src instanceof VideoElementSource && src.isPlayingNatively) {
          // The element owns the clock while it plays natively; seeking 24×/s
          // would thrash it.
          frame = src.currentFrame();
        } else {
          frame = projectFrame(
            transportRef.current,
            sessionRef.current.clock.sharedNow(),
            st.fps,
            it.frameCount,
            st.loop,
          );
        }

        if (st.loop === "off" && frame >= it.frameCount - 1) {
          dispatchRef.current({ a: "pause" }, { broadcast: sessionRef.current.isMaster });
          frame = it.frameCount - 1;
        }

        if (frame !== st.frame) {
          // Pause-on-annotated: a single-frame note at 24 fps is on screen for
          // 42 ms, so stopping on it is the only way to actually read it.
          if (
            st.pauseOnAnnotated &&
            frame !== lastAnnotatedStop.current &&
            annotatedRef.current.includes(frame)
          ) {
            lastAnnotatedStop.current = frame;
            dispatchRef.current({ a: "seek", frame }, { broadcast: sessionRef.current.isMaster });
            dispatchRef.current({ a: "pause" }, { broadcast: sessionRef.current.isMaster });
          } else {
            stateRef.current = { ...st, frame };
            setState(stateRef.current);
            onFrameChange?.(frame);
          }
          dirtyRef.current = true;
        }
      } else if (src instanceof VideoElementSource) {
        src.setTransport(false, st.rate, st.loop);
      }

      if (src instanceof VideoElementSource) {
        src.setTransport(st.playing, st.rate, st.loop);
        // A follower running native playback still needs correcting when it
        // drifts away from the master's projection.
        if (st.playing && !sessionRef.current.isMaster && sessionRef.current.role === "follower") {
          const target = projectFrame(
            transportRef.current,
            sessionRef.current.clock.sharedNow(),
            st.fps,
            it.frameCount,
            st.loop,
          );
          if (needsResync(src.currentFrame(), target, it.frameCount, st.loop)) {
            void src.request(target);
          }
        }
      }

      src.prefetch(frame, 30);

      const sharp = sharpened(sharpRef.current, src, frame, st.playing);

      // ── compare pane ──────────────────────────────────────────────────────
      const cmpIt = compareRef.current;
      const cmpRenderer = compareRendererRef.current;
      const cmpSrc =
        cmpIt && cmpRenderer && !cmpRenderer.contextLost
          ? sourcesRef.current.get(cmpIt.id)
          : undefined;
      const cmpIndex = cmpIt ? itemsRef.current.indexOf(cmpIt) : -1;
      const cmpFrame = resumeFrame(
        st.frame === frame ? st : { ...st, frame },
        itemsRef.current,
        cmpIndex,
      );
      let cmpSharp: TexSource | null = null;
      if (cmpSrc && cmpSrc !== src) {
        // Seek-driven, never native playback: an element left to run on its
        // own clock drifts from the main pane, and the point is the same frame.
        if (cmpSrc instanceof VideoElementSource) cmpSrc.setTransport(false, st.rate, st.loop);
        cmpSrc.prefetch(cmpFrame, 30);
        cmpSharp = sharpened(compareSharpRef.current, cmpSrc, cmpFrame, st.playing);
      }

      // Detect a stage resize here rather than trusting the ResizeObserver
      // alone. Switching file types mounts or unmounts the layer panel, which
      // changes the stage width via a React render that the observer may not
      // report before the next tick — and the early-return below would then
      // leave a stale, mis-scaled frame stretched across the new size.
      const canvasEl = glCanvasRef.current;
      if (canvasEl) {
        const want = viewParams();
        if (canvasEl.width !== want.canvasWidth || canvasEl.height !== want.canvasHeight) {
          dirtyRef.current = true;
        }
      }
      const cmpParams = cmpSrc ? compareViewParams() : null;
      const cmpCanvas = compareCanvasRef?.current;
      if (
        cmpParams &&
        cmpCanvas &&
        (cmpCanvas.width !== cmpParams.canvasWidth || cmpCanvas.height !== cmpParams.canvasHeight)
      ) {
        dirtyRef.current = true;
      }

      // Before the early return below, not after it. Cache state carries on
      // changing while the picture does not — frames arrive behind a settled
      // image, and the ceiling can move under it — so tying the readout to
      // whether a draw happened froze it at whatever was true when the last
      // frame was painted. Which was usually "nothing cached yet, decoding".
      const now = performance.now();
      if (now - lastStatsAt > 400) {
        lastStatsAt = now;
        setStats(src.stats());
      }

      if (!dirtyRef.current) {
        // Video elements and in-flight decodes keep the frame moving even when
        // nothing in React changed.
        const ref = src.peek(frame);
        const cmpRef = cmpSrc ? cmpSrc.peek(cmpFrame) : null;
        if ((!ref || ref.exact) && (!cmpRef || cmpRef.exact)) return;
      }
      dirtyRef.current = false;

      // ── draw ────────────────────────────────────────────────────────────────
      const params = viewParams();
      renderer.beginFrame(params);

      if (src instanceof LayeredSource && !st.composite && src.manifest()) {
        const stack = src.layerStack(st.layers, st.soloLayer);
        if (stack.length) {
          renderer.drawLayers(stack, 0);
        } else if (src.anyLayerVisible(st.layers, st.soloLayer)) {
          // Something should be showing but its raster has not arrived yet
          // (or, in composite-only mode, never will) — the flattened image is
          // the right stand-in while that's true.
          const ref = src.peek(0);
          if (ref) {
            renderer.draw(`frame:${it.id}:0`, ref.tex, ref.version, {
              x: 0, y: 0, w: it.width, h: it.height,
            });
          }
        }
        // else: every layer is explicitly hidden. Leave the canvas as the
        // frame's cleared background — the checkerboard placeholder the host
        // component draws over it is what should read here, not the
        // flattened composite pretending the toggles did nothing.
      } else {
        // Onion skin first, so the live frame sits on top.
        if (st.onionSkin > 0 && it.frameCount > 1) {
          for (let d = st.onionSkin; d >= 1; d--) {
            for (const off of [-d, d]) {
              const f = fold(frame + off, it.frameCount, st.loop);
              if (f === frame) continue;
              const ghost = src.peek(f);
              if (!ghost?.exact) continue;
              renderer.draw(`frame:${it.id}:${ghost.frame}`, ghost.tex, ghost.version, {
                x: 0, y: 0, w: it.width, h: it.height,
              }, { opacity: 0.18 / d });
            }
          }
        }

        const ref = src.peek(frame);
        if (sharp) {
          renderer.draw(`sharp:${it.id}:${frame}`, sharp, 0, { x: 0, y: 0, w: it.width, h: it.height });
        } else if (ref) {
          renderer.draw(`frame:${it.id}:${ref.frame}`, ref.tex, ref.version, {
            x: 0, y: 0, w: it.width, h: it.height,
          });
        }
      }

      drawOverlayRef.current(params, frame);

      if (cmpIt && cmpSrc && cmpRenderer && cmpParams) {
        const rect = { x: 0, y: 0, w: cmpIt.width, h: cmpIt.height };
        cmpRenderer.beginFrame(cmpParams);
        const ref = cmpSrc.peek(cmpFrame);
        if (cmpSharp) {
          cmpRenderer.draw(`sharp:${cmpIt.id}:${cmpFrame}`, cmpSharp, 0, rect);
        } else if (ref) {
          cmpRenderer.draw(`frame:${cmpIt.id}:${ref.frame}`, ref.tex, ref.version, rect);
        }
        drawCompareOverlayRef.current?.(cmpParams, cmpFrame);
      }
    };

    rafRef.current = requestAnimationFrame(loop);
    return () => {
      running = false;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
    // Deliberately not depending on `session`: it is read through
    // sessionRef so the loop is created once and runs uninterrupted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewParams, compareViewParams, compareCanvasRef, onFrameChange]);

  // Resize invalidates the fit scale.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      const overlay = overlayCanvasRef.current;
      if (overlay) {
        overlay.width = Math.round(el.clientWidth * dpr);
        overlay.height = Math.round(el.clientHeight * dpr);
      }
      invalidate();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef, overlayCanvasRef, invalidate]);

  return {
    sourceOf: (id: string) => sourcesRef.current.get(id) ?? null,
    budget,
    state,
    item,
    items,
    source,
    stats,
    dispatch,
    stepFrame,
    glReady,
    glError,
    viewParams,
    compareViewParams,
    invalidate,
    fallbackNotice,
    compareItem,
    videoQuality,
    setVideoQuality: (q: VideoQuality) => {
      setStoredVideoQuality(q);
      setVideoQualityState(q);
    },
    sharpenOnPause,
    setSharpenOnPause: (on: boolean) => {
      setStoredSharpenOnPause(on);
      setSharpenState(on);
      invalidate();
    },
  };
}
