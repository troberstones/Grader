"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { RUBRIC_GRADING_VIEWS, GRADING_VIEW_LABELS, type RubricGradingViewKey } from "@/components/rubric/grading-registry";
import { UnconvertedRubricNotice } from "@/components/rubric/unconverted-rubric-notice";
import { GradingAlertBanner } from "@/components/rubric/grading-alert-banner";
import { GradeOverrideDialog } from "@/components/rubric/grade-override-dialog";
import type { RubricGrading } from "@/hooks/use-rubric-grading";
import { letterFor, pointsForLetter } from "@/lib/rubric";
import { cn, formatScore } from "@/lib/utils";

const VIEW_PREF_KEY = "rubric-grading-view-pref";

interface Props {
  grading: RubricGrading;
  /**
   * Docked beside the art reviewer rather than filling the page: tighter
   * padding, and the score/feedback block stacks instead of sitting in a
   * two-column grid. The grading view itself is unchanged — it scrolls
   * sideways inside its own container, which is what it already did on a
   * narrow window.
   */
  dense?: boolean;
}

/** {displayScore, gradedCount, totalCount, complete} for the score readout. */
function summarize(grading: RubricGrading) {
  const r = grading.scoreResult;
  return {
    displayScore: r?.points ?? 0,
    gradedCount: r?.scored ?? 0,
    totalCount: r?.total ?? grading.criteria.length,
    complete: r?.complete ?? false,
  };
}

/**
 * The stored preference predates the rename from "share-matrix"/"share-slider"
 * — the prefix stopped meaning anything once the points views were archived.
 * Old values are read and rewritten rather than discarded, so nobody's chosen
 * view silently resets.
 */
function readViewPref(raw: string | null): RubricGradingViewKey | null {
  if (raw === "matrix" || raw === "share-matrix") return "matrix";
  if (raw === "slider" || raw === "share-slider") return "slider";
  return null;
}

/**
 * The rubric scoring surface. Rendered full-width on the grade sheet and inside
 * the dock on the review route; both drive the same `useRubricGrading` state, so
 * a score entered in one place is the same save as in the other.
 *
 * Renders one of the two grading views (grading-registry.ts) — grid or slider
 * — with the choice remembered per browser. They write the same thing, so the
 * toggle is ergonomic: the grid is faster on a tablet, the slider is the only
 * one that reaches the nudge positions between bands.
 */
export function RubricGradingPanel({ grading, dense = false }: Props) {
  const {
    assignment,
    criteria,
    feedback,
    setFeedback,
    saving,
    saveFailed,
    handleSave,
    conflict,
    loadTheirs,
    keepMine,
    authExpired,
    retryAfterSignIn,
    handleSetOverride,
  } = grading;
  const [overrideOpen, setOverrideOpen] = useState(false);

  // Deliberately deferred to an effect rather than a lazy useState
  // initializer: this component renders during SSR, where localStorage
  // isn't available, so reading it synchronously would mismatch what the
  // client then renders. Always paints the grid first, corrects right
  // after mount if a stored preference differs.
  const [view, setView] = useState<RubricGradingViewKey>("matrix");
  useEffect(() => {
    const stored = readViewPref(window.localStorage.getItem(VIEW_PREF_KEY));
    if (stored) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- this is the one-time post-mount correction from localStorage the comment above describes; localStorage doesn't exist during SSR so it can't be a lazy initializer.
      setView(stored);
      window.localStorage.setItem(VIEW_PREF_KEY, stored);
    }
  }, []);
  function chooseView(next: RubricGradingViewKey) {
    setView(next);
    window.localStorage.setItem(VIEW_PREF_KEY, next);
  }

  if (grading.unconverted) {
    return (
      <div className={cn("flex-1 overflow-auto", dense ? "px-3 py-3" : "px-6 py-4")}>
        <UnconvertedRubricNotice name={assignment.rubric?.name} />
      </div>
    );
  }

  if (criteria.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground gap-3 p-8">
        <p className="text-sm">This assignment has no rubric attached.</p>
        <p className="text-xs">
          You can still enter a total score manually by{" "}
          <Link href={`/assignments/${assignment.id}/edit`} className="underline">
            editing the assignment
          </Link>{" "}
          to add a rubric.
        </p>
      </div>
    );
  }

  const { displayScore, gradedCount, totalCount, complete } = summarize(grading);
  const selectedGrade = grading.selectedStudent?.grade;
  const override = selectedGrade?.overrideLetter
    ? { letter: selectedGrade.overrideLetter, reason: selectedGrade.overrideReason ?? null }
    : null;
  const rubricLetter =
    gradedCount > 0 && assignment.pointsPossible > 0
      ? letterFor((displayScore / assignment.pointsPossible) * 100)
      : null;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Only the criteria scroll. The score and Mark Graded stay pinned below,
          so a rubric taller than the window never pushes them out of reach. */}
      <div className={cn("flex-1 min-h-0 overflow-auto", dense ? "px-3 py-3" : "px-4 py-3")}>
        {authExpired ? (
          <GradingAlertBanner alert={{ kind: "auth", onRetry: retryAfterSignIn }} />
        ) : conflict ? (
          <GradingAlertBanner alert={{ kind: "conflict", onLoadTheirs: loadTheirs, onKeepMine: keepMine }} />
        ) : null}

        <div className="mb-2 flex items-center gap-1 rounded-md border text-xs overflow-hidden self-start w-fit">
          {(Object.keys(RUBRIC_GRADING_VIEWS) as RubricGradingViewKey[]).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => chooseView(key)}
              className={cn(
                "px-2.5 py-1 transition-colors",
                view === key
                  ? "bg-primary text-primary-foreground font-medium"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {GRADING_VIEW_LABELS[key]}
            </button>
          ))}
      </div>

      {(() => {
        const View = RUBRIC_GRADING_VIEWS[view];
        return <View grading={grading} />;
      })()}
      </div>

      {/* Feedback + total */}
      <div
        className={cn(
          "shrink-0 border-t grid grid-cols-1",
          dense ? "gap-3 px-3 py-3" : "gap-4 px-4 py-3 md:grid-cols-[1fr_auto]",
        )}
      >
        <div className="space-y-1.5">
          <label className="text-sm font-medium">Feedback (optional)</label>
          <Textarea
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder="Overall feedback for this student…"
            rows={2}
          />
        </div>

        <div
          className={cn(
            "flex gap-3",
            dense ? "flex-row flex-wrap items-center justify-between" : "flex-col items-end justify-end",
          )}
        >
          <div className={dense ? "text-left min-w-0" : "text-right"}>
            {override ? (
              <>
                <div className={cn("font-bold tabular-nums", dense ? "text-2xl" : "text-3xl")}>
                  {override.letter}
                  <span className="text-base font-normal text-muted-foreground ml-1.5">
                    {formatScore(pointsForLetter(override.letter, assignment.pointsPossible) ?? 0)} / {assignment.pointsPossible}
                  </span>
                </div>
                <div className="text-xs text-amber-600 dark:text-amber-400">
                  Overridden{override.reason ? ` · ${override.reason}` : ""}
                </div>
                <div className="text-xs text-muted-foreground tabular-nums">
                  Rubric: {formatScore(displayScore)}
                  {rubricLetter ? ` (${rubricLetter})` : ""} · {gradedCount} of {totalCount} criteria
                </div>
              </>
            ) : (
              <>
                <div className={cn("font-bold tabular-nums", dense ? "text-2xl" : "text-3xl")}>
                  {formatScore(displayScore)}
                  <span className="text-base font-normal text-muted-foreground ml-1">/ {assignment.pointsPossible}</span>
                  {rubricLetter && <span className="text-base font-semibold ml-2">{rubricLetter}</span>}
                </div>
                <div className="text-xs text-muted-foreground">
                  {gradedCount} of {totalCount} criteria
                </div>
              </>
            )}
            <button
              type="button"
              onClick={() => setOverrideOpen(true)}
              className="text-xs text-muted-foreground underline hover:text-foreground"
            >
              {override ? "Change override" : "Override grade"}
            </button>
          </div>

          <div className="flex items-center gap-3">
            {saveFailed && !conflict && !authExpired ? (
              // Persistent — not a toast — because a toast is gone by the
              // time anyone notices the edit never actually saved. Hidden
              // while the conflict/auth banner above is showing — that one
              // already explains why, and already offers its own retry.
              <span className="text-xs text-destructive flex items-center gap-1.5">
                Unsaved changes
                <button
                  type="button"
                  onClick={() => handleSave(false)}
                  className="underline font-medium hover:no-underline"
                >
                  Retry
                </button>
              </span>
            ) : (
              saving && <span className="text-xs text-muted-foreground animate-pulse">Saving…</span>
            )}
            <Button
              onClick={() => handleSave(true)}
              disabled={saving || !complete}
              className="bg-green-600 hover:bg-green-700 text-white"
            >
              <CheckCircle2 className="h-4 w-4 mr-1.5" />
              Mark Graded →
            </Button>
          </div>
        </div>
      </div>

      {overrideOpen && (
        <GradeOverrideDialog
          open
          onOpenChange={setOverrideOpen}
          rubricLetter={rubricLetter}
          pointsPossible={assignment.pointsPossible}
          current={override}
          saving={saving}
          onSubmit={handleSetOverride}
        />
      )}
    </div>
  );
}
