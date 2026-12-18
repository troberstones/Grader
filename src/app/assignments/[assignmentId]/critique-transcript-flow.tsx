"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, FileAudio, Merge, Scissors, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { DialogFooter } from "@/components/ui/dialog";
import { useGrading } from "@/components/shared/grading-context";
import { importFeedback } from "@/actions/grades";
import { draftCritiqueFeedback, getCritiqueModelStatus, type CritiqueModelStatus } from "@/actions/critique";
import type { RosterEntry } from "@/lib/feedback/comment-ingest";
import {
  coverage,
  critiqueLines,
  formatTime,
  instructorWords,
  mergeIntoPrevious,
  moveSpanStart,
  parseTranscript,
  proposeSpans,
  spanRange,
  speakerStats,
  splitSpanAt,
  type Span,
  type Transcript,
} from "@/lib/feedback/critique-transcript";
import { CritiqueRecordings } from "./critique-recordings";

type Step = "file" | "speakers" | "spans" | "drafts";
/** A span the professor picked a student for by hand is no longer a guess. */
type Row = Span & { picked?: boolean };
type Draft = { text: string; source: "model" | "words" | "edited"; drafting: boolean; note?: string };

const speakerLabel = (s: string | null) => (s ? s.replace(/^SPEAKER_/, "Speaker ") : "Unknown");

/**
 * The local path of comment ingest — docs/critique-audio-grading.md, Phases
 * 0 and 1. Takes a transcript (of a recording uploaded here and transcribed
 * by a worker, or a .json AudioTranscriber wrote), has the professor confirm the
 * instructor's voice and then who was critiqued when (nothing is drafted
 * until every span is settled), drafts each student's feedback with the local
 * model — or falls back to the professor's own words — and saves through
 * `importFeedback` like the chat-assistant path.
 */
export function CritiqueTranscriptFlow({
  assignmentId,
  roster,
  onBack,
  onDone,
}: {
  assignmentId: number;
  roster: RosterEntry[];
  onBack: () => void;
  onDone: () => void;
}) {
  const { updateStudentGrade } = useGrading();
  const fileRef = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<Step>("file");
  const [transcript, setTranscript] = useState<Transcript | null>(null);
  const [fileName, setFileName] = useState("");
  const [instructors, setInstructors] = useState<Set<string>>(new Set());
  const [spans, setSpans] = useState<Row[]>([]);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [model, setModel] = useState<CritiqueModelStatus | null>(null);
  const [drafts, setDrafts] = useState<Map<number, Draft>>(new Map());
  const [mode, setMode] = useState<"append" | "replace">("append");
  const [applying, setApplying] = useState(false);
  const runId = useRef(0);

  const byId = useMemo(() => new Map(roster.map((s) => [s.id, s])), [roster]);
  const stats = useMemo(() => (transcript ? speakerStats(transcript) : []), [transcript]);
  const total = transcript?.sentences.length ?? 0;
  const cov = useMemo(() => coverage(spans, roster), [spans, roster]);

  // Students in the order they were critiqued; a student with two spans is drafted once, from both.
  const studentOrder = useMemo(
    () => [...new Set(spans.filter((s) => s.kind === "student" && s.studentId !== null).map((s) => s.studentId!))],
    [spans],
  );

  useEffect(() => {
    getCritiqueModelStatus(assignmentId).then(setModel);
  }, [assignmentId]);

  // Closing the dialog cancels any drafting still running.
  useEffect(
    () => () => {
      runId.current++;
    },
    [],
  );

  function loadText(text: string, name: string) {
    try {
      const t = parseTranscript(text);
      setTranscript(t);
      setFileName(name);
      if (t.diarized) {
        setInstructors(new Set([speakerStats(t)[0].speaker]));
        setStep("speakers");
      } else {
        setInstructors(new Set());
        setSpans(proposeSpans(t, roster, new Set()));
        setStep("spans");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't read that file.");
    }
  }

  async function load(file: File) {
    loadText(await file.text(), file.name);
  }

  function findStudents() {
    if (!transcript) return;
    setSpans(proposeSpans(transcript, roster, instructors));
    setOpen(new Set());
    setStep("spans");
  }

  function updateSpan(i: number, patch: Partial<Row>) {
    setSpans((prev) => prev.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  }

  function pick(i: number, value: string) {
    if (value === "general" || value === "skip") updateSpan(i, { kind: value, studentId: null, picked: true });
    else if (value === "") updateSpan(i, { kind: "student", studentId: null, picked: false });
    else updateSpan(i, { kind: "student", studentId: Number(value), picked: true });
  }

  const linesFor = (id: number) => (transcript ? critiqueLines(transcript, spans, id, instructors) : []);

  function startDrafts() {
    const words = new Map(studentOrder.map((id) => [id, instructorWords(linesFor(id))]));
    const useModel = model?.available === true;
    setDrafts(new Map(studentOrder.map((id) => [id, { text: words.get(id) ?? "", source: "words", drafting: useModel }])));
    setStep("drafts");
    if (useModel) draftAll(studentOrder);
  }

  function setDraft(id: number, patch: Partial<Draft>) {
    setDrafts((prev) => {
      const next = new Map(prev);
      const cur = next.get(id);
      if (cur) next.set(id, { ...cur, ...patch });
      return next;
    });
  }

  async function draftAll(ids: number[]) {
    const run = ++runId.current;
    for (const id of ids) {
      if (runId.current !== run) return;
      setDraft(id, { drafting: true, note: undefined });
      const res = await draftCritiqueFeedback(assignmentId, id, linesFor(id));
      if (runId.current !== run) return;
      if (res.success) {
        setDrafts((prev) => {
          const cur = prev.get(id);
          if (!cur || cur.source === "edited") return prev; // the professor's edit wins
          const next = new Map(prev);
          next.set(
            id,
            res.text
              ? { text: res.text, source: "model", drafting: false }
              : { ...cur, drafting: false, note: "The model found no feedback here — these are your own words." },
          );
          return next;
        });
      } else if (res.reason === "auth") {
        toast.error("Your session expired — sign in again and retry.");
        setDrafts((prev) => new Map([...prev].map(([k, d]) => [k, { ...d, drafting: false }])));
        return;
      } else if (res.reason === "unavailable") {
        setModel({ available: false, model: model?.model ?? "", reason: res.message ?? "The model stopped responding." });
        setDrafts((prev) => new Map([...prev].map(([k, d]) => [k, { ...d, drafting: false }])));
        return;
      } else {
        setDraft(id, { drafting: false, note: res.message ?? "Drafting failed — these are your own words." });
      }
    }
  }

  async function apply() {
    const items = studentOrder
      .map((studentId) => ({ studentId, text: drafts.get(studentId)?.text.trim() ?? "" }))
      .filter((i) => i.text !== "");
    setApplying(true);
    try {
      const result = await importFeedback(assignmentId, items, mode);
      if (!result.success) {
        toast.error("Your session expired — sign in again and retry.");
        return;
      }
      for (const { studentId, grade } of result.grades) updateStudentGrade(studentId, grade);
      toast.success(`Feedback added for ${result.grades.length} student${result.grades.length === 1 ? "" : "s"}.`);
      onDone();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Import failed.");
    } finally {
      setApplying(false);
    }
  }

  const anyDrafting = [...drafts.values()].some((d) => d.drafting);
  const toSave = studentOrder.filter((id) => drafts.get(id)?.text.trim()).length;

  // ─── Step: choose the file ──────────────────────────────────────────────
  if (step === "file") {
    return (
      <div className="space-y-5">
        <section className="rounded-lg bg-secondary/50 p-3 text-xs leading-relaxed text-muted-foreground space-y-1.5">
          <p className="text-sm font-medium text-foreground">Recording a critique</p>
          <p>
            <span className="text-foreground">Say the student&apos;s full name</span> when you start on their work
            (“Next is Payson Dolbin”). It&apos;s the one thing that matters most for matching critiques to students.
          </p>
          <p>Keep the microphone near you. Your voice is what the feedback is drawn from.</p>
          <p>Let students know the critique is being recorded for feedback.</p>
        </section>

        <CritiqueRecordings assignmentId={assignmentId} onUse={loadText} />

        <section className="space-y-2 border-t border-border pt-4">
          <p className="text-sm font-medium">Or choose a transcript file</p>
          <p className="text-xs text-muted-foreground leading-relaxed">
            Already transcribed it with AudioTranscriber? Choose the <span className="font-mono">.json</span> file it
            writes next to the <span className="font-mono">.md</span> (with <span className="text-foreground">Identify
            speakers</span> on). The file stays in this browser; only the drafting step sends text to the local model,
            with names removed.
          </p>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) load(file);
            }}
          />
          <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
            <FileAudio className="mr-2 h-3.5 w-3.5" />
            Choose transcript
          </Button>
        </section>

        <DialogFooter>
          <Button variant="outline" onClick={onBack}>
            Back
          </Button>
        </DialogFooter>
      </div>
    );
  }

  if (!transcript) return null;

  // ─── Step: which voice is the instructor ────────────────────────────────
  if (step === "speakers") {
    return (
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground leading-relaxed">
          {fileName} · {formatTime(transcript.duration)} · {stats.length} voices. Tick the voice that is you (and a
          TA, if one critiqued). Only those voices count as feedback; everyone else is treated as the student or a
          classmate. Speaker numbers change from one recording to the next, so check the lines.
        </p>
        <div className="rounded-lg border border-border divide-y divide-border">
          {stats.map((s) => (
            <label key={s.speaker} className="flex gap-3 px-3 py-2.5 text-sm cursor-pointer">
              <input
                type="checkbox"
                className="mt-1"
                checked={instructors.has(s.speaker)}
                onChange={(e) =>
                  setInstructors((prev) => {
                    const next = new Set(prev);
                    if (e.target.checked) next.add(s.speaker);
                    else next.delete(s.speaker);
                    return next;
                  })
                }
              />
              <div className="flex-1 min-w-0 space-y-1">
                <div className="flex gap-2 items-baseline">
                  <span className="font-medium">{speakerLabel(s.speaker)}</span>
                  <span className="text-xs text-muted-foreground">
                    {formatTime(s.seconds)} · {Math.round(s.share * 100)}% of the talking
                  </span>
                </div>
                {s.samples.map((line, k) => (
                  <p key={k} className="text-xs text-muted-foreground italic truncate">
                    “{line}”
                  </p>
                ))}
              </div>
            </label>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setStep("file")}>
            Back
          </Button>
          <Button onClick={findStudents} disabled={instructors.size === 0}>
            Find students
          </Button>
        </DialogFooter>
      </div>
    );
  }

  // ─── Step: who was critiqued when (Gate 1) ──────────────────────────────
  if (step === "spans") {
    const studentSpans = spans.filter((s) => s.kind === "student").length;
    return (
      <div className="space-y-3">
        <div className="text-xs text-muted-foreground leading-relaxed space-y-1">
          <p>
            Check who each stretch of the critique is about. Each one runs until the next one starts. Move a start
            with the arrows, open the lines to split a stretch where a new critique begins, or merge one into the
            stretch before it. Nothing is drafted until every stretch has a student or is marked general or skipped.
          </p>
          {!transcript.diarized && (
            <p className="text-amber-600">
              This transcript has no speaker labels, so students&apos; own remarks can&apos;t be told apart from yours
              and may end up in the drafts. Re-run AudioTranscriber with Identify speakers on for better results.
            </p>
          )}
          <p className="text-foreground">
            {studentSpans} critique{studentSpans === 1 ? "" : "s"} found
            {cov.missing.length > 0 && (
              <>
                {" · "}
                <span className="text-amber-600">
                  no critique for {cov.missing.length}: {cov.missing.map((id) => byId.get(id)?.sortName).join("; ")}
                </span>
              </>
            )}
            {cov.repeated.length > 0 && (
              <>
                {" · "}more than one stretch for {cov.repeated.map((id) => byId.get(id)?.sortName).join("; ")} (they&apos;ll
                be combined)
              </>
            )}
          </p>
        </div>

        <div className="rounded-lg border border-border divide-y divide-border">
          {spans.map((s, i) => {
            const [a, b] = spanRange(spans, i, total);
            const first = transcript.sentences[a];
            const last = transcript.sentences[b - 1];
            const candidates = s.candidateIds.map((id) => byId.get(id)).filter((r) => r !== undefined);
            const others = roster.filter((r) => !s.candidateIds.includes(r.id));
            const value = s.kind === "student" ? (s.studentId?.toString() ?? "") : s.kind;
            const unresolved = s.kind === "student" && s.studentId === null;
            const expanded = open.has(i);
            const status = s.picked ? null : unresolved ? "unmatched" : s.kind === "student" ? s.status : null;
            return (
              <div key={`${s.start}-${i}`} className={`px-3 py-2.5 text-sm space-y-1.5 ${unresolved || status === "probable" ? "bg-amber-500/5" : ""}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground w-24 shrink-0">
                    {formatTime(first.start)}–{formatTime(last.end)}
                  </span>
                  <select
                    value={value}
                    onChange={(e) => pick(i, e.target.value)}
                    className="rounded-md border border-border bg-input px-2 py-1 text-sm"
                  >
                    <option value="">— Choose student —</option>
                    {candidates.length > 0 && (
                      <optgroup label="Heard">
                        {candidates.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.sortName}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    <optgroup label="Roster">
                      {others.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.sortName}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label="Not one student">
                      <option value="general">General — to the whole class</option>
                      <option value="skip">Skip — leave out</option>
                    </optgroup>
                  </select>
                  {status && <StatusBadge status={status} />}
                  <span className="text-xs text-muted-foreground">
                    {s.heard ? <>heard “{s.heard}”</> : s.kind === "student" ? "no name said" : null}
                  </span>
                  <span className="ml-auto flex items-center gap-0.5">
                    <IconButton title="Start one line earlier" disabled={i === 0} onClick={() => setSpans((p) => moveSpanStart(p, i, -1, total))}>
                      <ArrowUp className="h-3.5 w-3.5" />
                    </IconButton>
                    <IconButton title="Start one line later" disabled={i === 0} onClick={() => setSpans((p) => moveSpanStart(p, i, 1, total))}>
                      <ArrowDown className="h-3.5 w-3.5" />
                    </IconButton>
                    <IconButton title="Merge into the stretch before" disabled={i === 0} onClick={() => setSpans((p) => mergeIntoPrevious(p, i))}>
                      <Merge className="h-3.5 w-3.5" />
                    </IconButton>
                  </span>
                </div>
                <button
                  type="button"
                  className="flex w-full items-start gap-1 text-left text-xs text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    setOpen((prev) => {
                      const next = new Set(prev);
                      if (next.has(i)) next.delete(i);
                      else next.add(i);
                      return next;
                    })
                  }
                >
                  {expanded ? <ChevronDown className="h-3.5 w-3.5 mt-px shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 mt-px shrink-0" />}
                  <span className={expanded ? "" : "truncate"}>
                    {expanded ? `${b - a} lines` : first.text}
                  </span>
                </button>
                {expanded && (
                  <ol className="ml-5 space-y-0.5 max-h-72 overflow-y-auto">
                    {transcript.sentences.slice(a, b).map((sen) => {
                      const isYou = !transcript.diarized || (sen.speaker !== null && instructors.has(sen.speaker));
                      return (
                        <li key={sen.id} className="group flex gap-2 text-xs leading-relaxed">
                          <span className="font-mono text-muted-foreground w-10 shrink-0">{formatTime(sen.start)}</span>
                          <span className={`w-20 shrink-0 ${isYou ? "text-foreground" : "text-muted-foreground"}`}>
                            {isYou ? "Instructor" : speakerLabel(sen.speaker)}
                          </span>
                          <span className={`flex-1 ${isYou ? "" : "text-muted-foreground italic"}`}>{sen.text}</span>
                          {sen.id !== a && (
                            <button
                              type="button"
                              title="A new critique starts here"
                              className="opacity-0 group-hover:opacity-100 focus:opacity-100 text-muted-foreground hover:text-foreground"
                              onClick={() => setSpans((p) => splitSpanAt(p, sen.id))}
                            >
                              <Scissors className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                )}
              </div>
            );
          })}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => (transcript.diarized ? setStep("speakers") : setStep("file"))}>
            Back
          </Button>
          <Button onClick={startDrafts} disabled={cov.unresolved > 0 || studentOrder.length === 0}>
            {cov.unresolved > 0
              ? `Choose a student for ${cov.unresolved} more`
              : `Draft feedback for ${studentOrder.length} student${studentOrder.length === 1 ? "" : "s"}`}
          </Button>
        </DialogFooter>
      </div>
    );
  }

  // ─── Step: drafts ───────────────────────────────────────────────────────
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground leading-relaxed">
        {model?.available ? (
          <>
            <Sparkles className="inline h-3.5 w-3.5 mr-1" />
            Drafting with {model.model} on {model.where}. Names are removed before it sees the critique, and it&apos;s
            told to use only what you said. Read each draft before adding it.
          </>
        ) : (
          <>
            No local model{model && model.reason !== "auth" ? ` (${model.reason})` : ""}, so these are your own words
            from the critique. Edit them down before adding them.
          </>
        )}
      </p>
      <div className="rounded-lg border border-border divide-y divide-border">
        {studentOrder.map((id) => {
          const d = drafts.get(id);
          if (!d) return null;
          return (
            <div key={id} className="px-3 py-2.5 space-y-1.5">
              <div className="flex items-center gap-2 text-sm">
                <span className="font-medium">{byId.get(id)?.sortName}</span>
                <span className="text-xs text-muted-foreground">
                  {d.drafting ? "drafting…" : d.source === "model" ? "drafted" : d.source === "edited" ? "edited" : "your words"}
                </span>
                <span className="ml-auto flex gap-1">
                  {d.source !== "words" && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={d.drafting}
                      onClick={() => setDraft(id, { text: instructorWords(linesFor(id)), source: "words", note: undefined })}
                    >
                      Use my words
                    </Button>
                  )}
                  {model?.available && (
                    <Button variant="ghost" size="sm" disabled={anyDrafting} onClick={() => { setDraft(id, { source: "words" }); draftAll([id]); }}>
                      Redraft
                    </Button>
                  )}
                </span>
              </div>
              <Textarea
                value={d.text}
                disabled={d.drafting}
                onChange={(e) => setDraft(id, { text: e.target.value, source: "edited" })}
                className={`min-h-20 text-sm ${d.drafting ? "opacity-60" : ""}`}
              />
              {d.note && <p className="text-xs text-amber-600">{d.note}</p>}
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-1.5">
          <input type="radio" checked={mode === "append"} onChange={() => setMode("append")} />
          Append to existing feedback
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" checked={mode === "replace"} onChange={() => setMode("replace")} />
          Replace existing feedback
        </label>
      </div>

      <DialogFooter>
        <Button
          variant="outline"
          onClick={() => {
            runId.current++;
            setStep("spans");
          }}
          disabled={applying}
        >
          Back
        </Button>
        <Button onClick={apply} disabled={applying || anyDrafting || toSave === 0}>
          {applying ? "Saving…" : anyDrafting ? "Drafting…" : `Add feedback for ${toSave} student${toSave === 1 ? "" : "s"}`}
        </Button>
      </DialogFooter>
    </div>
  );
}

function IconButton({ title, disabled, onClick, children }: { title: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-30 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

export function StatusBadge({ status }: { status: "exact" | "probable" | "unmatched" }) {
  const cls =
    status === "exact"
      ? "bg-emerald-500/10 text-emerald-600"
      : status === "probable"
        ? "bg-amber-500/10 text-amber-600"
        : "bg-destructive/10 text-destructive";
  return <span className={`rounded px-1.5 py-0.5 text-xs ${cls}`}>{status}</span>;
}
