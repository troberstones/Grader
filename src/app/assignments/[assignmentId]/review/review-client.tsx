"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArtReviewer,
  type GuideKind,
  type ReviewDataAdapter,
  type ReviewItem,
  type ViewerState,
} from "@grader/art-review";
import { useGrading } from "@/components/shared/grading-context";
import { useViewLayout } from "@/components/shared/view-layout";
import { RubricDock } from "@/components/rubric/rubric-dock";
import { MediaDropZone } from "@/components/shared/media-drop-zone";
import { useReviewChannel } from "@/lib/review-channel";
import { uploadFiles } from "@/lib/media-upload";
import { useIngestProgress } from "@/lib/use-ingest-progress";
import { useReviewViewMemory } from "@/lib/review-view-memory";
import type { getAssignment } from "@/actions/assignments";
import { deleteSubmission } from "@/actions/submissions";
import {
  appendStrokes,
  comparableAssignments,
  deleteStrokes,
  getMarkers,
  getStrokes,
  listComparisonItems,
  listReviewItems,
  loadPrefs,
  retryIngest,
  savePrefs,
  studentIdsWithWork,
} from "@/actions/review";

type Assignment = NonNullable<Awaited<ReturnType<typeof getAssignment>>>;

const GUIDES_STORAGE_KEY = "grader.guides";

function loadStoredGuides(): GuideKind | undefined {
  if (typeof window === "undefined") return undefined;
  const stored = window.localStorage.getItem(GUIDES_STORAGE_KEY);
  return stored ? (stored as GuideKind) : undefined;
}

interface Props {
  assignment: Assignment;
  author: { id: string; name: string; color: number };
}

/**
 * Grader's adapter for the art review module.
 *
 * Everything grader-specific lives here: what a "student" is, where files come
 * from, how the channel is routed. The module itself knows none of it.
 */
export function ReviewClient({ assignment, author }: Props) {
  const assignmentId = assignment.id;
  /**
   * Take the app shell out of scroll for this route only.
   *
   * `<main>` is `overflow-auto` for every other page, and a scroll container
   * wrapped around a drawing surface gives iPadOS something to arbitrate: it
   * withholds pencil input while deciding whether a drag belongs to the page.
   * A diagnostic capture of a lost letter showed no contact events reaching the
   * page at all, with even the hover rate collapsing from ~120 Hz to ~8 Hz for
   * its duration.
   *
   * This page sizes itself to the viewport, so it never needed to scroll.
   * Restored on unmount — every other page still wants it.
   *
   * Only `overflow` is touched. This used to set `touch-action: none` here as
   * well, from the same theory; the real culprit turned out to be iPadOS
   * Scribble, and a `none` on this shared ancestor cannot be re-enabled by a
   * descendant — which would leave the docked rubric unscrollable by touch.
   * The module sets `touch-action: none` on its own stage, where it belongs.
   */
  useEffect(() => {
    const main = document.querySelector("main");
    if (!main) return;
    const prevOverflow = main.style.overflow;
    main.style.overflow = "hidden";
    return () => {
      main.style.overflow = prevOverflow;
    };
  }, []);

  const { selectedStudentId, students, selectStudent } = useGrading();
  const { canDock, rubricDocked, globalControlsSlot } = useViewLayout();
  const [items, setItems] = useState<ReviewItem[]>([]);
  /**
   * Whose playlist `items` is. A student switch changes contextId one render
   * before the effect below swaps the playlist, and a reviewer mounted in that
   * gap opens the new student on the previous student's files: the remembered
   * file and frame get clamped to a playlist they were never made for, and
   * then saved back over the real ones.
   */
  const [itemsFor, setItemsFor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // Populated by MediaDropZone right after upload, so "Preparing media…"
  // below can show what's actually happening instead of sitting mute for
  // however long the video transcode takes.
  const [ingestingIds, setIngestingIds] = useState<number[]>([]);
  const ingestProgress = useIngestProgress(loading ? ingestingIds : []);
  // Read once: the module owns the live value for the rest of the session,
  // and only tells us when it changes (see handleGuidesChange below). A
  // remount per student (ArtReviewer's `key={contextId}`) should keep
  // whatever the student before left it on, not snap back to this.
  const [initialGuides] = useState<GuideKind | undefined>(loadStoredGuides);
  const handleGuidesChange = useCallback((guides: GuideKind) => {
    window.localStorage.setItem(GUIDES_STORAGE_KEY, guides);
  }, []);

  const contextId = useMemo(
    () => (selectedStudentId ? `assignment:${assignmentId}:student:${selectedStudentId}` : null),
    [assignmentId, selectedStudentId],
  );

  // Rides grader's existing global sync bus rather than opening a third SSE
  // stream per tab — see review-channel.ts. Scoped by contextId so transport
  // events for one student never drive another's review.
  const channel = useReviewChannel(contextId);

  /**
   * Playlists already fetched this session, by contextId.
   *
   * Coming back to a student must not put a "Preparing media…" card over
   * artwork that has been ready on disk for days. The cached playlist paints
   * immediately and the refetch below revalidates underneath it, so the only
   * time the viewer is ever blocked is when there is genuinely nothing to
   * show yet — a student opened for the first time, or one whose upload is
   * still being transcoded (which invalidate() forces back into that state).
   */
  const playlists = useRef(new Map<string, ReviewItem[]>());
  /** Refetch, still showing what is on screen while it runs. */
  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);
  /** Refetch from nothing, so the wait shows ingest progress. */
  const invalidate = useCallback(
    (id: string | null) => {
      if (id) playlists.current.delete(id);
      refresh();
    },
    [refresh],
  );

  // Ingest progress is scoped to whichever upload triggered it. Left alone,
  // switching students kept showing the previous student's "Preparing
  // media…" log — or worse, applied it to the next student's genuinely empty
  // playlist — because ingestingIds only ever grew, on upload, and nothing
  // ever cleared it.
  //
  // Adjusted during render rather than in an effect — an extra render before
  // paint is cheaper than the effect flash, and it means a Retry or
  // invalidate() within the same student's session (which only changes
  // refreshKey, not contextId) can't stomp on the ingest ids upload just set.
  // See https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes.
  const [ingestingIdsFor, setIngestingIdsFor] = useState(contextId);
  if (ingestingIdsFor !== contextId) {
    setIngestingIdsFor(contextId);
    setIngestingIds([]);
    if (!contextId) setItems([]);
  }

  useEffect(() => {
    if (!contextId) return;
    let cancelled = false;
    const cached = playlists.current.get(contextId);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- seeding from cache then fetching fresh data keyed by contextId is the standard data-fetching effect; there's no external system to defer this to.
    setItems(cached ?? []);
    setItemsFor(contextId);
    setLoading(!cached);
    setError(null);
    // First open of a submission transcodes a proxy, so this can take a few
    // seconds; afterwards the derivatives are on disk and this is a read.
    listReviewItems(contextId)
      .then((next) => {
        if (cancelled) return;
        playlists.current.set(contextId, next);
        setItems(next);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "failed to load media");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [contextId, refreshKey]);

  /**
   * Another assignment to hold this one up against — "how did they do last
   * time". Chosen once per assignment rather than per student: grading a
   * second pass, it is the first pass for everyone.
   */
  const compareKey = `grader.compareWith.${assignmentId}`;
  const [compareWith, setCompareWith] = useState<number | null>(() => {
    if (typeof window === "undefined") return null;
    const v = Number(window.localStorage.getItem(compareKey));
    return Number.isInteger(v) && v > 0 ? v : null;
  });
  const chooseCompareWith = useCallback(
    (id: number | null) => {
      setCompareWith(id);
      if (id) window.localStorage.setItem(compareKey, String(id));
      else window.localStorage.removeItem(compareKey);
    },
    [compareKey],
  );
  /** Side by side with the comparison, kept from one student to the next. */
  const sideBySideKey = `grader.compareSideBySide.${assignmentId}`;
  const [sideBySide, setSideBySide] = useState<boolean>(
    () => typeof window !== "undefined" && window.localStorage.getItem(sideBySideKey) === "1",
  );
  const chooseSideBySide = useCallback(
    (on: boolean) => {
      setSideBySide(on);
      if (on) window.localStorage.setItem(sideBySideKey, "1");
      else window.localStorage.removeItem(sideBySideKey);
    },
    [sideBySideKey],
  );
  const [compareOptions, setCompareOptions] = useState<{ id: number; name: string; files: number }[]>([]);
  const [comparison, setComparison] = useState<{ key: string; items: ReviewItem[] } | null>(null);
  const comparisonCache = useRef(new Map<string, ReviewItem[]>());

  useEffect(() => {
    if (!contextId) return;
    let cancelled = false;
    comparableAssignments(contextId)
      .then((opts) => {
        if (!cancelled) setCompareOptions(opts);
      })
      .catch(() => {
        if (!cancelled) setCompareOptions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [contextId, refreshKey]);

  useEffect(() => {
    if (!contextId || !compareWith) return;
    const key = `${contextId}|${compareWith}`;
    let cancelled = false;
    const cached = comparisonCache.current.get(key);
    if (cached) setComparison({ key, items: cached });
    listComparisonItems(contextId, compareWith)
      .then((next) => {
        if (cancelled) return;
        comparisonCache.current.set(key, next);
        setComparison({ key, items: next });
      })
      .catch(() => {
        if (!cancelled) setComparison({ key, items: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [contextId, compareWith, refreshKey]);

  /**
   * The playlist the viewer gets: this assignment's files first, so their
   * positions (and every saved or shared item index) are unchanged, then the
   * comparison's, which carry a `group` the rail pairs them by.
   */
  const comparisonItems = useMemo(
    () => (compareWith && comparison?.key === `${contextId}|${compareWith}` ? comparison.items : NO_ITEMS),
    [compareWith, comparison, contextId],
  );
  const viewerItems = useMemo(
    () => (comparisonItems.length ? [...items, ...comparisonItems] : items),
    [items, comparisonItems],
  );

  const adapter: ReviewDataAdapter = useMemo(
    () => ({
      listItems: listReviewItems,
      getStrokes: (itemId, sinceSeq) => getStrokes(itemId, sinceSeq),
      appendStrokes: (itemId, strokes) => appendStrokes(itemId, strokes),
      deleteStrokes: (itemId, ids) => deleteStrokes(itemId, ids),
      getMarkers: (itemId) => getMarkers(itemId),
      getLayers: async (itemId) => {
        const submissionId = itemId.replace("sub:", "");
        const res = await fetch(`/api/review/layers/${submissionId}`);
        if (!res.ok) throw new Error("no layer manifest");
        return res.json();
      },
      addItems: async (contextId, files) => {
        const m = contextId.match(/^assignment:(\d+):student:(\d+)$/);
        if (!m) throw new Error("Unrecognized context.");
        await uploadFiles(Number(m[1]), Number(m[2]), files);
      },
      removeItem: async (itemId) => {
        await deleteSubmission(Number(itemId.replace("sub:", "")));
      },
      retryItem: async (itemId: string) => {
        await retryIngest(Number(itemId.replace("sub:", "")));
      },
      savePrefs,
      loadPrefs,
      // Dev-loop affordance: the input log's Send button lands its dump next to
      // the source rather than in Files on a tablet. The route is 404 in prod.
      sendDiagnostics: async (name, text) => {
        const res = await fetch("/api/review/diagnostics", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, text }),
        });
        if (!res.ok) throw new Error(`server said ${res.status}`);
        const { path } = (await res.json()) as { path: string };
        return path;
      },
    }),
    [],
  );

  const studentIndex = students.findIndex((s) => s.id === selectedStudentId);
  const student = studentIndex >= 0 ? students[studentIndex] : undefined;

  /**
   * Previous/next student for the rail buttons, skipping anyone with nothing
   * submitted. Goes through selectStudent so the page's dirty-check/flush
   * guard still runs.
   */
  const studentNav = useMemo(() => {
    const idx = students.findIndex((s) => s.id === selectedStudentId);
    return {
      // Positional only: whether anyone in that direction has work is asked of
      // the server when the button is pressed, not guessed from the list the
      // page loaded with.
      canPrev: idx > 0,
      canNext: idx >= 0 && idx < students.length - 1,
      onStep: async (dir: -1 | 1) => {
        let withWork: Set<number>;
        try {
          withWork = new Set(await studentIdsWithWork(assignmentId));
        } catch {
          // Can't ask: step to the neighbour rather than leave the button dead.
          withWork = new Set(students.map((s) => s.id));
        }
        for (let i = idx + dir; i >= 0 && i < students.length; i += dir) {
          if (withWork.has(students[i].id)) {
            selectStudent(students[i].id);
            return;
          }
        }
      },
    };
  }, [students, selectedStudentId, selectStudent, assignmentId]);

  /**
   * Which piece of a student's playlist was open, by contextId.
   *
   * Seeded from `?item=` so a reload lands on the same artwork rather than
   * snapping back to the first, and kept up to date afterwards so stepping
   * away to another student and back does the same. ArtReviewer reads it only
   * at mount (it remounts per student via `key`), which is exactly when this
   * needs to be right.
   */
  const [openItem] = useState(() => {
    const seed = new Map<string, number>();
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const studentId = Number(params.get("studentId"));
      const itemIndex = Number(params.get("item"));
      if (Number.isInteger(studentId) && studentId > 0 && Number.isInteger(itemIndex) && itemIndex > 0) {
        seed.set(`assignment:${assignmentId}:student:${studentId}`, itemIndex);
      }
    }
    return seed;
  });

  const handlePositionChange = useCallback(
    (itemIndex: number) => {
      if (!contextId) return;
      if (openItem.get(contextId) === itemIndex) return; // also fires per frame while playing
      openItem.set(contextId, itemIndex);
      const url = new URL(window.location.href);
      if (itemIndex > 0) url.searchParams.set("item", String(itemIndex));
      else url.searchParams.delete("item");
      // replaceState, not router.replace: this is a bookmark of where you are,
      // and a Next navigation here would refetch the route on every step
      // through a playlist.
      window.history.replaceState(window.history.state, "", url);
    },
    [contextId, openItem],
  );

  const viewMemory = useReviewViewMemory();
  const handleStateChange = useCallback(
    (state: ViewerState, compareId: string | null) => {
      if (!contextId) return;
      const kept: Partial<ViewerState> = { ...state };
      // Resume paused. Guides and the linked-view switch are preferences with
      // homes of their own, shared across students rather than left with one.
      delete kept.playing;
      delete kept.guides;
      delete kept.linkView;
      viewMemory.save(contextId, {
        itemId: viewerItems[state.itemIndex]?.id ?? null,
        compareId,
        state: kept,
      });
    },
    [contextId, viewerItems, viewMemory],
  );

  /**
   * What the reviewer opens on: the view this student was left in, else the
   * first file (or `?item=`). Read by ArtReviewer only at mount.
   *
   * A `?item=` that disagrees with the remembered file is a link to somewhere
   * else, and the remembered frame and zoom belong to the file they were made
   * on — so the link wins outright rather than borrowing them.
   */
  const initialView = useMemo(() => {
    if (!contextId) return null;
    const urlItem = openItem.get(contextId);
    const saved = viewMemory.load(contextId);
    if (saved) {
      const byId = saved.itemId ? viewerItems.findIndex((i) => i.id === saved.itemId) : -1;
      const itemIndex = byId >= 0 ? byId : saved.state.itemIndex ?? 0;
      if (urlItem === undefined || urlItem === itemIndex) {
        return {
          state: { ...saved.state, itemIndex },
          compareId: saved.compareId !== viewerItems[itemIndex]?.id ? saved.compareId : null,
        };
      }
    }
    return { state: { itemIndex: urlItem ?? 0 }, compareId: null };
  }, [contextId, viewerItems, openItem, viewMemory]);

  const viewer = !selectedStudentId ? (
    <Centered>Select a student to begin the review.</Centered>
  ) : itemsFor !== contextId ? (
    <Centered>{null}</Centered>
  ) : loading ? (
    <Centered>{ingestProgress ?? `Preparing media for ${student?.name ?? "student"}…`}</Centered>
  ) : error ? (
    <Centered tone="error">
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
        <span role="alert">{error}</span>
        <button
          type="button"
          onClick={refresh}
          style={{
            font: "inherit",
            fontSize: 12,
            color: "#0e0e0e",
            background: "#fca5a5",
            border: "none",
            borderRadius: 6,
            padding: "6px 14px",
            cursor: "pointer",
          }}
        >
          Retry
        </button>
      </div>
    </Centered>
  ) : items.length === 0 && selectedStudentId ? (
    <MediaDropZone
      assignmentId={assignmentId}
      studentId={selectedStudentId}
      studentName={student?.name ?? "this student"}
      submissionType={assignment.submissionType as "image" | "video" | "any"}
      onUploaded={(submissionIds) => {
        setIngestingIds(submissionIds);
        // Drop the cached (empty) playlist so the refetch blocks and shows
        // real ingest progress rather than sitting on the drop zone.
        invalidate(contextId);
      }}
    />
  ) : !channel ? null : (
    <ArtReviewer
      // Remount per student: sources, caches and stroke state are all scoped
      // to one student's playlist.
      key={contextId}
      items={viewerItems}
      adapter={adapter}
      channel={channel}
      author={author}
      contextId={contextId!}
      // Adding or removing a piece changes a playlist that is already on
      // screen — refresh it in place rather than blanking the viewer.
      onItemsChanged={refresh}
      initial={{
        ...initialView?.state,
        ...(initialGuides ? { guides: initialGuides } : {}),
      }}
      initialCompareId={initialView?.compareId}
      onPositionChange={handlePositionChange}
      onStateChange={handleStateChange}
      onGuidesChange={handleGuidesChange}
      pdfWorkerUrl="/pdf.worker.min.mjs"
      studentNav={studentNav}
      referenceSideBySide={sideBySide && !!compareWith}
      onReferenceSideBySideChange={chooseSideBySide}
      globalControlsTarget={globalControlsSlot}
      // Whose work this is. Stepping between students is on the ink rail, so
      // this is a label, not a second set of arrows. Wide adds the assignment
      // and the place in the roster; the assignment gives way first.
      headerSlot={(tier) => (
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, minWidth: 0, whiteSpace: "nowrap" }}>
          {tier === "wide" && (
            <span style={{ ...headerText, color: "#adaaaa", fontSize: 12, flexShrink: 100 }}>
              {assignment.name}
            </span>
          )}
          <span title={student?.name} style={{ ...headerText, color: "#f2f0ef", fontSize: 13, fontWeight: 500 }}>
            {student?.name}
          </span>
          {tier === "wide" && studentIndex >= 0 && (
            <span style={{ fontSize: 12, color: "#adaaaa", fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>
              {studentIndex + 1} of {students.length}
            </span>
          )}
          {(compareOptions.length > 0 || compareWith) && (
            <CompareWithPicker
              value={compareWith}
              options={compareOptions}
              savedName={comparisonItems[0]?.group}
              onChange={chooseCompareWith}
            />
          )}
        </div>
      )}
    />
  );

  /*
   * The rubric docks beside the artwork rather than inside it. Everything to the
   * left of the divider is the module and knows nothing about grades; everything
   * to the right is grader's own. That separation is the point — scores must not
   * become viewer state, because viewer state is what gets broadcast to the
   * other machines. See docs/security.md.
   */
  return (
    <div style={{ display: "flex", height: "100%", minHeight: 0 }}>
      <div style={{ flex: 1, minWidth: 0, height: "100%" }}>{viewer}</div>
      {canDock && rubricDocked && selectedStudentId && (
        <RubricDock assignment={assignment} />
      )}
    </div>
  );
}

/**
 * "vs <assignment>" in the header. The chosen assignment stays listed even for
 * a student with nothing in it, so the choice is visibly still in force when
 * stepping on to the next student, who may have work there.
 */
function CompareWithPicker({
  value,
  options,
  savedName,
  onChange,
}: {
  value: number | null;
  options: { id: number; name: string; files: number }[];
  savedName?: string;
  onChange: (id: number | null) => void;
}) {
  const missing = value !== null && !options.some((o) => o.id === value);
  return (
    <label
      style={{ display: "flex", alignItems: "baseline", gap: 6, fontSize: 12, color: "#adaaaa", flexShrink: 1, minWidth: 0 }}
      title="Compare with this student's work on another assignment — then flip (⇄, or \\) or go side by side (◫) from the rail"
    >
      <span style={{ flexShrink: 0 }}>vs</span>
      <select
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
        style={{
          font: "inherit",
          fontSize: 12,
          color: value ? "#f2f0ef" : "#adaaaa",
          background: "#1a1a1a",
          border: "1px solid rgba(255,255,255,0.12)",
          borderRadius: 4,
          padding: "1px 4px",
          minWidth: 0,
          maxWidth: 220,
        }}
      >
        <option value="">No comparison</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name} ({o.files})
          </option>
        ))}
        {missing && <option value={value!}>{savedName ?? "Chosen assignment"} — nothing from this student</option>}
      </select>
    </label>
  );
}

const NO_ITEMS: ReviewItem[] = [];

const headerText: React.CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  minWidth: 0,
};

function Centered({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone?: "error";
}) {
  return (
    <div
      style={{
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        color: tone === "error" ? "#fca5a5" : "#adaaaa",
        fontSize: 14,
        background: "#0e0e0e",
      }}
    >
      {children}
    </div>
  );
}
