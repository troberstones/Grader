# Grading from a recorded critique

Written 2026-10-15. Status: Phase 0 built (see "Phase 0: what was built, and what the real recording showed"); Phases 1–4 are design.

The professor records a class critique, uploads the audio to grader, and gets
back — for each student who was critiqued — the spoken feedback as written
feedback, plus a *suggested* rubric level for each criterion the critique
actually spoke to, each one backed by quotes the professor can click to hear.
Transcription and the language model run locally. Nothing is graded until the
professor says so.

This extends what already exists rather than replacing it:

- **AudioTranscriber** (`troberstones/AudioTranscriber`) already does
  WhisperX transcription, pyannote diarization, loop suppression
  (`collapse_repeats`, `condition_on_previous_text=False`) and Ollama calls
  with an explicit `num_ctx`.
- **Comment ingest** (`src/lib/feedback/comment-ingest.ts`,
  `ingest-comments-dialog.tsx`, `importFeedback` in `src/actions/grades.ts`)
  already does the second half by hand: the professor pastes a transcript and
  a generated prompt into a chat assistant, pastes JSON back, confirms
  `exact | probable | unmatched` matches, and the comments land in
  `grades.feedback`.

The new system replaces the copy-paste step with a local pipeline, adds
audio upload, and adds rubric suggestions. The match-and-confirm step stays,
and becomes more important.

---

## What a real critique recording looks like

The design comes from reading the actual recordings in the AudioTranscriber
folder (an Advanced Shading final review, 28 minutes, and two Fast Shading
reviews). Student names are left out here on purpose.

| Observation | Consequence for the design |
|---|---|
| The instructor was `SPEAKER_02` in one recording and `SPEAKER_01` in another. Diarization labels mean nothing across files. | The instructor's speaker label has to be confirmed per recording, not assumed. |
| One student introduced themself, and Whisper spelled the name in a way that is not how the roster spells it. The existing ingest example already has a "Pason / Payson" case. | Names will be misheard. Matching a spoken name to a roster name must be fuzzy and phonetic, and a person confirms it. |
| A handoff to the next student happens in the middle of a paragraph: "...All right, nice job. Okay, [next name]. Hey, [next name]." | Student boundaries fall *inside* Whisper segments. Splitting needs word timestamps, which `build_json()` currently drops. |
| `Unknown` speaker turns, single-word backchannel ("Yeah.", "Mm hmm."). | Diarization can't be the only thing that decides who said what. |
| The instructor accounts for 43% of the talk time. The rest is students explaining their work and judging themselves ("I'm not satisfied with this"). | Only the instructor's statements count toward a grade. A student's opinion of their own work is context. |
| The feedback is about what to improve, and the tone is encouraging: "pretty successful", "overall, you continue to improve, so good job". | A critique is not an assessment against the rubric. Most criteria are never mentioned. A warm tone is not a high level, and "improving" is about progress, not about what level the work reached. |
| Domain vocabulary: UDIM, triplanar, texel density, roughness, grout, smart material. | Give Whisper the course vocabulary as a prompt (`initial_prompt` is already a parameter of `diarize.run`). |

---

## Pipeline

```
 professor                grader (Next.js, SQLite)                 worker (Python, AudioTranscriber repo)
 ─────────                ────────────────────────                 ──────────────────────────────────────
 upload audio  ───────▶  critique_sessions row, audio stored
                         enqueue job: transcribe  ───────────────▶ poll → WhisperX + pyannote
                                                                   (initial_prompt = roster first names
                                                                    + course vocabulary)
                         transcript stored  ◀──────────────────────  words + speakers + timestamps
 confirm instructor ◀─── speaker picker (2 sample lines each)
 speaker
                         ① name spotting (deterministic, TS)
                         ② enqueue job: segment  ────────────────▶ Ollama, JSON-schema output
                         proposed spans  ◀────────────────────────
 confirm who-was-  ◀──── timeline: span ↔ student, with audio
 critiqued-when          ═══ GATE 1: nothing proceeds until confirmed ═══
                         ③ redact names → per-student span
                         ④ enqueue job: extract evidence  ───────▶ Ollama (one call per student)
                         ⑤ verify every quote against transcript (TS)
                         ⑥ enqueue job: judge levels  ───────────▶ Ollama, twice (consistency check)
                         ⑦ enqueue job: draft feedback  ─────────▶ Ollama
                         suggestions stored
 review per student ◀─── grade sheet panel: evidence, suggested
                         level, play button per quote
                         ═══ GATE 2: the professor saves each grade ═══
                         saveShareGrade / importFeedback (existing)
```

### Where the work runs: a pull-based worker, in two modes

For now, the grader VM (`cs-1017245`) has an RTX 5090 (32 GB). It may not
always have one, depending on how grader is deployed later. So the design
treats "where inference runs" as a deployment choice, not part of the
architecture, and supports both:

| Mode | Worker runs on | Transcription | LLM | When |
|---|---|---|---|---|
| **Co-located** (default today) | The grader VM, as a second systemd user unit next to `grader.service` | faster-whisper, CUDA float16; pyannote on CUDA | Ollama on the VM, `127.0.0.1` only | While the VM has the GPU |
| **Remote** | The professor's Mac, or any other GPU box | MLX (Apple Silicon); pyannote on MPS | Ollama on that machine | If the VM loses the GPU, or as a second worker |
| *CPU fallback* | The VM, no GPU | faster-whisper int8 on CPU | A small model, or none | Last resort: it works, but jobs take longer than the recording |

The grader never calls a model server directly. It writes **inference jobs**
to a table, and workers **pull** them. Whichever mode is in use, the grader
code is the same:

- `POST /api/inference/jobs/lease?wait=25` (long-poll, bearer worker
  token): the body says what the worker can do, and the answer is the oldest
  queued job it is able to run, leased to it for 5 minutes (or 204).
- `GET /api/inference/jobs/:id/audio`: the recording, to the lease holder only.
- `POST /api/inference/jobs/:id/progress`, which also renews the lease.
- `POST /api/inference/jobs/:id/result` or `/error` (`retry: true` for
  failures that aren't the job's fault).
- `POST /api/inference/heartbeat` every 30 s.
- If a lease expires without a result, the job goes back in the queue
  (`attempts` is incremented; it fails for good after 3 attempts).

The worker is a new `grader_worker.py` in the AudioTranscriber repo, a thin
loop around the `diarize.run()` and `ollama.Client.chat()` it already has.
One script runs in every mode. Only its `config.yaml` changes (`grader.url`:
`https://127.0.0.1:<port>` on the VM, the public URL on the Mac). Because the
worker pulls, the grader never has to reach into the professor's laptop, and
neither machine needs an inbound port open.

**Capabilities, not hostnames.** Each worker reports what it can run, for
example
`{"transcribe": {"backend": "faster-whisper", "device": "cuda", "models": ["large-v3-turbo"]}, "chat": {"models": {"qwen3.6:27b": "<digest>", "gemma4:e4b": "<digest>"}}}`.
A job states what it needs (`kind`, plus the model tag and, for chat, the
digest). Only a worker that has exactly that can lease it. So:

- **Both modes can run at once.** The VM and the Mac can both be online, and
  jobs go to whichever one can run them. Nothing gets reconfigured when the
  GPU disappears; the Mac's worker just becomes the only one able to take
  jobs.
- **Results stay comparable.** A suggestion is only as trustworthy as the
  model that made it was in the backtest (see "Prove it"). A job pinned to a
  model digest can't quietly run on a different build of the same model on
  another machine. If no online worker has that digest, the job waits, and
  the UI says so.
- **Transcripts record their backend.** MLX and faster-whisper don't produce
  identical words, so `critique_sessions.transcriber` records the backend,
  model and device. Transcription isn't pinned the way chat is, because Gate 1
  has a person check its output anyway.

**The UI always says where things stand.** From the heartbeats, the session
page shows "Worker online (VM, CUDA)", "Worker online (Mac)" or "No worker
online — jobs will start when one connects", and an estimate based on the
recording's length and how fast that worker has been before. A job that can't
run is never silently stuck.

**GPU notes for the VM:**

- **One job at a time per GPU.** Whisper large-v3-turbo, pyannote and an LLM
  can all fit in 32 GB, but they don't need to share it. The worker runs
  transcription, frees that memory (the `_free()` that already exists), then
  runs chat jobs. Ollama is set to `keep_alive` for a few minutes, so the
  run of per-student calls doesn't reload the model each time, but the
  memory comes back when the batch is done.
- **Check free VRAM before leasing** (`torch.cuda.mem_get_info`). If the GPU
  is shared with someone else's work, the worker waits rather than running
  out of memory halfway through.
- **The 5090 is Blackwell (sm_120).** It needs a CUDA 12.8+ build of PyTorch,
  and CTranslate2 (the engine under faster-whisper) has to be a build with
  Blackwell support. Pin versions that have been tested on this card, and
  run a smoke-test transcription when the worker starts, so a bad driver or
  wheel shows up as "worker unhealthy" rather than as failed jobs.
- **Ollama stays on `127.0.0.1`.** The VM is on the campus network, and a
  common way to set up Ollama (`OLLAMA_HOST=0.0.0.0`) would expose an
  unauthenticated model server there. On the VM only the worker talks to it.
- AudioTranscriber's `setup.sh` is macOS-only (Homebrew, MLX). It needs a
  `setup-linux.sh` that installs the CUDA wheels, plus a
  `scripts/systemd/grader-worker.service` in this repo, installed by
  `deploy-remote.sh` the same way `grader.service` is. Being a user unit, it
  has the same `loginctl enable-linger cnh5` requirement.

The 32 GB card also changes the choice of model: on the VM, a model in the
27–32B range at 4-bit quantization fits comfortably beside the speech models
it takes turns with. That's a better starting point for extraction and
judgment than the `e4b`-class model AudioTranscriber summarizes with today.
The backtest decides; the hardware only decides what's worth testing.

**The worker has no logic.** It runs a transcription with the given options,
or one chat completion with the given messages, schema and options, and
returns the output. All prompts, all orchestration, every check and
everything that decides trust lives in grader's TypeScript, where it can be
tested with vitest next to `comment-ingest.test.ts`. This keeps the part that
must be right in one language and one repo.

Two changes to AudioTranscriber:

1. A `transcribe()` that returns the result rather than writing `.md`/`.json`
   to disk, with **word-level timestamps** kept (`build_json` throws them
   away today; the mid-sentence handoffs need them).
2. `grader_worker.py`, plus `grader.url` / `grader.worker_token` /
   `grader.worker_name` in `config.yaml`, and a `setup-linux.sh` for the CUDA
   install.

---

## The stages, and what each one defends against

### 0. Recording protocol (costs nothing, matters most)

The best fix for attribution problems happens before any software runs. Upload
screen guidance, and one line in the syllabus:

- **Say the student's full name when you start on their work.** "Next is
  [first last]." This one habit fixes most attribution errors.
- Put the mic near the instructor. Students' far-away speech matters least
  (it isn't evidence; see stage 4), so accept that it will come out worse.
- Tell students the critique is recorded and why (see Privacy).

### 1. Transcription

- `initial_prompt` = the roster's first names + preferred names + a short
  course vocabulary list kept on the course (editable). Whisper reads only
  about 224 tokens of prompt, so names go first and the list is trimmed to
  fit.
- `min_speakers=2`, and no `max_speakers` unless the professor sets one.
- The existing loop guards stay as they are. Also, mark any stretch where the
  word rate per second is far from normal; it usually means a hallucination
  or a dropout, and it shows up as a warning on the timeline.

### 2. Instructor confirmation

grader proposes the speaker with the most talk time as the instructor and
shows two or three sample lines for every speaker. The professor ticks the
instructor (and a TA, if there is one). This takes seconds, and every later
"only instructor speech is evidence" rule depends on it.

### 3. Who was being critiqued when (Gate 1)

This is the most dangerous step. If a span is pinned to the wrong student,
that student is graded on someone else's work, with quotes that look
convincing.

- **Deterministic name spotting first.** Look for every roster first name,
  preferred name and last name in the transcript words, matching with
  Jaro-Winkler plus a phonetic key (Double Metaphone). The hits are
  *candidate anchors* with timestamps. This builds on the existing
  `matchSegments`.
- **Then the LLM proposes the boundaries.** It gets the transcript as
  numbered sentences (split on word timestamps, so a handoff in the middle of
  a paragraph becomes a boundary) and the candidate anchors. It returns
  `{start_sentence, end_sentence, spoken_name, roster_id | null, status,
  possible_matches}` and nothing else. **It does not rewrite or summarize at
  this stage**, which means any boundary can be checked against the source.
- **The professor confirms on a timeline.** The spans are shown on a strip
  over the waveform, each one labeled with a student and colored by
  `exact / probable / unmatched` (the existing vocabulary). Boundaries can be
  dragged, and each span has play buttons for its start and end. The
  coverage report lists **students on the roster with no span** (absent, ran
  out of time, or mis-segmented) and **students with more than one span**
  (came back later, or were mentioned while someone else was being
  critiqued).
- A span can be marked as a **group** critique (several students) or as
  **general** (instructor speaking to the whole class), and is then left out
  of everyone's individual grading.

Pitfalls handled here: misheard names, two students with the same first name
(the existing "Wright, Ethan / Wright, Jacob" case: neither gets picked
automatically; the professor chooses), a name mentioned about someone else
("like [name] did with the grout"), students critiqued out of roster order,
absences.

### 4. Evidence extraction (per student)

Run once for each confirmed span. Only that span's sentences are sent, never
the whole transcript; a single student's span is 1–4k tokens, so a small
local model can hold it all, and `num_ctx` is still set explicitly
(summarize.py already learned that Ollama silently truncates past it).

**The span is redacted first.** Student names (from the roster and from the
spotted anchors) are replaced with `[STUDENT]`, and other students' names
with `[PEER]`. The model that judges the work never sees a name, so it can't
infer gender or ethnicity from one, and it can't be biased by it.

Each sentence comes in labeled with its speaker role: `INSTRUCTOR`, `TA`,
`STUDENT` or `OTHER`. The model returns a list of observations:

```json
{
  "observations": [
    {
      "criterion_id": 412,                       // or null: no criterion fits
      "kind": "strength | weakness | suggestion | progress | context",
      "quote": "your concrete bump feels a little bit too strong",
      "sentence_ids": [41],
      "speaker_role": "INSTRUCTOR"
    }
  ]
}
```

Ollama's `format` option is given the JSON Schema, so the output is
constrained by the schema, not just asked for in the prompt. Then grader
**checks every observation**:

- **The quote must appear word for word** in the cited sentences, after
  normalizing case, punctuation and filler words ("um", "like"). If it
  doesn't, the observation is dropped and counted. A high drop rate marks the
  whole student as "low quality extraction". This is the main defense against
  hallucination: a claim the model made up has no quote to point to.
- **`criterion_id` must belong to this assignment's rubric**, and must not be
  archived.
- **Only `INSTRUCTOR` / `TA` observations can be used for scoring.**
  Student self-assessment, peer comments and `Unknown` speakers are kept as
  `context` (they're useful in the written feedback) but are never used to
  pick a level.
- **`progress`** ("better than last time", "you continue to improve") is
  shown, but it's never evidence for a level. It's about growth, not about
  where the work stands.

### 5. Level judgment (per student, per criterion)

This runs separately from extraction. The model judges from the **verified
observations only**, not from the transcript. That way it can't use anything
that didn't survive the quote check.

For each criterion it gets: the criterion's name and description, the four
level descriptions (the rubric's own text), and the verified instructor
observations tagged to that criterion. It returns:

```json
{ "criterion_id": 412, "verdict": "level", "level": 2, "nudge": -1,
  "observation_ids": [3, 7], "rationale": "..." }
```
or
```json
{ "criterion_id": 415, "verdict": "insufficient_evidence" }
```

Rules, enforced in code rather than trusted to the prompt:

- **No observations means `insufficient_evidence`.** grader doesn't even ask
  the model. Not being discussed is not evidence. The criterion is left blank
  for the professor; it never defaults to a middle level.
- **Levels and nudges only, never points.** Points come from the existing
  share-model engine (`src/lib/rubric/score.ts`). This is the same choice
  `rubric-authoring.md` made, for the same reason: models get arithmetic
  wrong with confidence.
- **A level must cite at least one observation**, and every cited id must
  exist and must be scoring-eligible.
- **Self-consistency.** The judgment runs twice, with a different seed and
  with the observations in a different order. If the two runs disagree by
  more than one nudge step, the suggestion is shown as **unsettled** (both
  answers visible) rather than picking one. This replaces asking the model
  how confident it is; models are poorly calibrated about their own
  confidence.
- **No overall suggestion when coverage is thin.** If fewer than half the
  rubric's share-weighted criteria have a level, there is no suggested total,
  only the criteria that do.
- `temperature: 0`, a fixed seed, and the model's digest, the prompt version
  and a hash of the input are all recorded. Running the same input again
  gives the same output, and a change of model or prompt is visible in the
  history.

The prompt says outright: judge the substance of what was observed against
the level description; a warm or encouraging tone is not evidence; the
amount of feedback is not evidence; a suggestion for improvement does not by
itself mean the work is weak.

### 6. Draft written feedback

This takes the place of the external chat-assistant step in comment ingest. It
works only from verified observations (all kinds, including student
`context`), is written to the student, and is limited to things the
instructor said. The professor can edit it, and it goes through the existing
`importFeedback` / `mergeFeedback` in `append | replace` mode. The raw
transcript is never shown to the student (it has other students' voices in
it).

### 7. Review in the grade sheet (Gate 2)

A **"From critique"** panel in the grade sheet, for a student who has a
confirmed span:

- Each criterion shows its suggested level as a **ghost chip** on the rubric
  row: outlined, not filled. It is never pre-selected. Selecting a level is
  still the professor's own click, using the rubric controls that already
  exist.
- Under it are the observations it cites, each with **▶ play from 2 s
  before**. The professor can hear the moment rather than trust the
  transcript.
- `insufficient_evidence` criteria are clearly labeled "Not discussed — grade
  from the work."
- **Unsettled** suggestions show both answers.
- There's an "Accept suggestions for this student" button, but **no
  class-wide accept-all**. Accepting fills in the rubric selections; the
  grade still saves through `saveShareGrade` with the professor's identity,
  and the audit entry records `source: "critique"` and the suggestion ids.

The status stays `ungraded` / `in_progress` until the professor saves.
Feedback emails (live to students since 2026-09-29) can only go out on a
saved grade, so a suggestion can never reach a student just by existing.

---

## The pitfalls, in one place

### Attribution: the wrong student

| Pitfall | Defense |
|---|---|
| Misheard name | Roster names in Whisper's prompt; phonetic and fuzzy matching; `probable` is never auto-confirmed |
| Same first name in the class | Never auto-matched; `possible_matches` lists both; the professor picks |
| Handoff in the middle of a sentence | Word timestamps; sentence-level boundaries; boundaries can be dragged |
| Name mentioned about someone else | Anchors are only candidates; LLM context + Gate 1 |
| Absent, out of order, critiqued twice, group work | Coverage report; multiple spans per student; group/general span types |
| Diarization swaps or merges speakers | The instructor is confirmed per recording; the speaker role is shown on every quote, so the professor can catch a mislabel |

### Judgment: the wrong level

| Pitfall | Defense |
|---|---|
| Invented evidence | Quotes are checked word for word against the transcript; the judgment sees only verified observations |
| Silence read as a verdict | `insufficient_evidence` is a full answer; blank, never a default |
| Tone read as a grade ("nice job!") | Judgment comes from substantive observations; the prompt names this; the backtest measures it |
| Amount of talk read as a grade | Talk time is never an input; calibration watches for a link between span length and suggested level |
| Progress read as a level ("better than last time") | `progress` kind, never scoring-eligible |
| Student's opinion of their own work, or a peer's | Only instructor/TA observations can be used for scoring |
| Bias from names | Names redacted before extraction and judgment |
| Speech that tries to steer the model ("give me full marks") | The transcript is delimited as data; student speech is not scoring-eligible; schema-constrained output; Gate 2 |
| Arithmetic | Levels only; the existing engine computes points |
| Variation between runs | temperature 0 + seed; two-run consistency check; model, prompt and input all recorded |
| Small-model limits | Short per-student prompts; JSON-schema output; validated; one retry, then "needs manual" |
| Rubric edited after the suggestions were made | Suggestions record the rubric's criterion ids and an `updatedAt` fingerprint; if it has changed, they're marked stale and not shown |

### People: the professor stops looking

The quietest risk is that the suggestion becomes the grade without anyone
deciding it should. This is called automation bias.

- **Evidence is shown before verdicts.** The panel leads with the quotes and
  the play buttons; the level chip comes after them and is drawn lighter.
- **Nothing is pre-selected**, and there's no class-wide accept-all.
- **Agreement is measured and shown.** For each assignment and criterion:
  how often the saved level matched the suggestion. If agreement is
  suspiciously close to 100% over many students, that's a warning, not a
  success; it can mean nobody is overriding anything.
- Criteria that are rarely spoken about (say, "file organization") will keep
  returning `insufficient_evidence`. The report says so, so the professor
  knows to grade those from the work every time.

### Fairness: students who weren't talked about

A student who got 30 seconds because the class ran out of time, or who was
absent from the critique, has no suggestions at all. That has to be neutral:
they are graded the normal way, from the work. The panel says "No critique
evidence for this student" in a plain style, never as a warning, and nothing
in the sheet ranks or sorts students by how much critique evidence they have.

### Privacy and policy

Audio of students, tied to their grades, is an education record under FERPA.

- **Local only.** Whisper, pyannote and Ollama all run on BYU-controlled
  machines (the VM, or a faculty Mac). This is an improvement on the current comment-ingest flow, which
  sends student names and critique text to whatever chat assistant the
  professor pastes into, possibly a cloud one. (The pyannote models are
  downloaded once from Hugging Face; no audio goes there.)
- **Ollama must not be exposed.** It listens on localhost; the worker talks
  to grader over HTTPS with a token that can only lease and complete jobs.
  There's one token per worker, so a lost laptop's token can be revoked
  without touching the VM's worker.
- **Audio only goes where the job goes.** In co-located mode, the audio never
  leaves the VM. In remote mode it's downloaded to the worker for the length
  of the job and deleted when the result is posted. The worker keeps no
  outputs folder (unlike AudioTranscriber's own UIs), so a professor's laptop
  doesn't build up a store of student recordings.
- **Notice and opt-out.** The syllabus says critiques may be recorded for
  feedback. A student who opts out is marked on the session; their span is
  cut out of the stored transcript and nothing is suggested for them.
- **Retention: the professor sets how long audio is kept.**
  - A **course setting**, "Delete critique audio after ___ days", which each
    session can override on its upload screen. The clock starts at upload.
    The upload screen shows the date, "Audio will be deleted on Nov 14".
  - Options are a number of days or "when the course is archived". There's
    no "keep forever": archiving the course always deletes it.
  - A change applies to existing sessions too. Making it shorter can delete
    audio at the next sweep, so the settings page says how many recordings
    that would delete before it saves.
  - Each session has a **"Delete audio now"** button. Pressing it is logged
    in the audit log, like the scheduled deletions.
  - A daily systemd timer next to `grader-backup.timer` does the deleting.
    It removes the file and sets `audio_purged_at`.
  - Deleting audio removes the play buttons, nothing else. Confirmed
    transcript spans and verified observations are kept with the grade as
    the record of why it was given. The session page says "Audio deleted on
    …" rather than showing broken players.
  - If audio comes up for deletion before Gate 1 is confirmed, it's
    deleted anyway, since the professor's setting wins. The professor gets a
    warning three days beforehand that the session still needs confirming.
  - **Audio files are left out of `backup.mjs`** (or encrypted, with a
    retention of their own no longer than the setting), so that deleting
    them is real.
- **Students see only feedback the professor has approved**, never the raw
  transcript, which contains their classmates' voices.
- No real student data goes into prompts in the repo, test fixtures or docs.
  Backtest fixtures are redacted.

---

## Data model

New migration `0017_critique_sessions.sql` (check `git branch -a` for the
number first, per `docs/operations.md`):

```
courses (new columns) critique_audio_retention_days INTEGER NULL (NULL = until the
                      course is archived), critique_vocabulary TEXT

inference_workers     id, name, token_hash, capabilities JSON, last_seen_at,
                      healthy (0|1), revoked_at, created_by → users, created_at

inference_jobs        id, kind ('transcribe'|'chat'), requires JSON (model tag,
                      digest), payload JSON, status ('queued'|'leased'|'done'|
                      'failed'), worker_id → inference_workers, lease_until,
                      attempts, result JSON, error, runtime_ms, created_at,
                      updated_at

critique_sessions     id, assignment_id → assignments, audio_path, audio_sha256,
                      duration, status ('uploaded'|'transcribing'|'needs_speakers'|
                      'needs_spans'|'analyzing'|'ready'|'failed'),
                      instructor_speakers JSON, vocabulary TEXT, transcriber JSON
                      (model, backend, version), audio_retention_days NULL
                      (per-session override; NULL = use the course's),
                      audio_purged_at — the purge date is derived from
                      upload time + retention, never stored (Phase 1),
                      created_by → users, created_at, updated_at

critique_transcripts  session_id → critique_sessions (1:1), words JSON
                      (word, start, end, speaker), sentences JSON (derived)

critique_spans        id, session_id, kind ('student'|'group'|'general'|'excluded'),
                      student_id → students NULL, start_sentence, end_sentence,
                      spoken_name, match_status, source ('auto'|'manual'),
                      confirmed_by, confirmed_at

critique_observations id, span_id, criterion_id → rubric_criteria NULL, kind,
                      quote, sentence_ids JSON, speaker_role, verified (0|1),
                      job_id → inference_jobs

grade_suggestions     id, assignment_id, student_id, criterion_id, verdict
                      ('level'|'insufficient_evidence'|'unsettled'), level, nudge,
                      alt_level, alt_nudge, observation_ids JSON, rationale,
                      model_digest, prompt_version, input_hash, rubric_fingerprint,
                      decision ('accepted'|'changed'|'ignored') NULL,
                      final_level NULL, final_nudge NULL, decided_at
```

Each one gets an `ARTIFACT_PROBES` entry. `grade_suggestions.decision` is
filled in when the grade is saved (compare the saved entry to the
suggestion). That column is the calibration data.

---

## Prove it before anyone relies on it

There's already a way to test this: past recordings of critiques whose grades
are already in grader (the April Advanced Shading final review, for one).

1. **Backtest harness** (`npm run critique:backtest -- <session>`). Runs the
   pipeline on an old recording, then compares the suggestions to the saved
   `grade_entries`, per criterion: exact match, within one level, and
   weighted Cohen's kappa. It also reports how many criteria came back
   `insufficient_evidence`, the quote-check drop rate, and how well span
   length predicts the suggested level (that number should be near zero).
2. **Shadow mode** for one assignment cycle. Suggestions are computed and
   stored but **not shown** until the professor has saved that student's
   grade; then the panel shows the agreement. The professor learns where the
   model can be trusted without the model affecting any grade.
3. **Turn it on per criterion.** Suggestions appear only for criteria whose
   agreement (backtest plus shadow) clears a bar the professor sets, for
   example ≥ 90% within one level. Everything else shows evidence only. A
   criterion like "file organization", which is never spoken about, simply
   never turns on.

Choice of model follows from the same numbers. Start with a 27–32B instruct
model on the VM's 5090 for extraction and judgment, and try the smaller
`e4b`-class model for segmentation, where the job is easier. Switch models
only on backtest evidence. **The agreement bar is per model digest.** If the
VM loses its GPU and work moves to a Mac running a different model, that
model has to pass the backtest before its suggestions are shown. Until then,
the panel goes back to showing evidence only, and says why.

---

## Build order

| Phase | Delivers | Risk it retires |
|---|---|---|
| 0 ✓ | Recording protocol on the upload screen. Upload an existing AudioTranscriber `.json` instead of pasting text. Gate 1 timeline. Local segmentation (deterministic, see below) and local drafting replace the chat-assistant paste. Feedback only, into the existing `importFeedback`. | Attribution, privacy of the current flow |
| 1 ✓ | Audio upload, `inference_jobs` + `inference_workers`, `grader_worker.py`, `transcribe()` with word timestamps, purge policy. Co-located worker on the VM first (`setup-linux.sh`, `grader-worker.service`); then point the same worker at the grader from the Mac to prove remote mode works before it's needed. (Built; not yet installed on the VM. See below.) | Operations, retention, losing the GPU |
| 2 | Evidence extraction + quote check + backtest harness. Observations shown in the panel, still no levels. | Hallucination; measures whether critiques carry enough signal at all |
| 3 | Level judgment in shadow mode | Calibration |
| 4 | Suggestions shown per criterion, behind the agreement bar | — |

Phase 2 is the decision point. If the backtest shows that critiques rarely
speak to most criteria, which the transcripts suggest is likely for
technical criteria, the right product may stop at **critique →
evidence-linked written feedback, plus play-the-moment quotes beside the
rubric**. That alone saves most of the typing, and it is far safer than
suggested grades.

---

## Phase 0: what was built, and what the real recording showed

Built 2026-10-15. **Ingest comments → From a transcript file** in the grade
sheet:

1. Choose AudioTranscriber's `.json`. The recording guidance is on this
   screen.
2. Tick the instructor's voice. The voice with the most talk time is ticked
   to start with, and each voice shows sample lines.
3. Gate 1: the proposed stretches, one per critique. Each can be assigned a
   student, marked general or skipped, have its start moved a line at a
   time, be merged into the stretch before, or be split at any line. A
   coverage line names students with no critique. Drafting stays disabled
   until every stretch is settled.
4. Drafts: each student's lines (all of their stretches) go to the local
   model with names replaced. If no model is reachable, the draft is the
   instructor's own words. The professor edits each draft, then saves it
   through `importFeedback`.

Code: `src/lib/feedback/critique-transcript.ts` (pure, with tests),
`src/actions/critique.ts`, `src/lib/inference.ts`, and
`critique-transcript-flow.tsx` next to the existing dialog. No migration:
nothing is stored except the feedback the professor saves. The
chat-assistant path is still available as the other choice.

Configuration: `OLLAMA_URL` (default `http://127.0.0.1:11434`) and
`CRITIQUE_MODEL` (default `qwen3.6:latest`).

**Segmentation is deterministic in Phase 0, not an LLM.** Run against the
April Advanced Shading final review (28 min, nine critiques), with a roster
built from the first names spoken in it:

- **Named handoffs were all found** (six of them), each at the right
  sentence. That includes a misheard name (fuzzy and sound-alike matching),
  a handoff in the middle of a paragraph ("Okay. Next. Okay. June."), and a
  name repeated in the next sentence.
- **Three critiques never named the student**, and naming was the only rule
  at first. One opened with "And, uh, how did it go?". In another, the
  student said "Oh, I'm Anne, by the way" a minute into their own critique.
  In the third, the student introduced themself first. Two rules were added:
  an "unnamed" stretch starts where the instructor asks "how did it go?" and
  a voice that's new to the current stretch answers; and a stretch that
  starts with a self-introduction is moved back to where that voice started
  talking. With them, all nine critiques are found. One start is about 45
  seconds late (the student and the instructor talked before the cue), which
  the professor drags back.
- **Diarization gave two different students the same speaker label**
  (SPEAKER_04 for both). The unnamed-handoff rule still split them, because
  a different voice spoke in between. This is the pitfall the design
  predicted: speaker labels are a hint, not an identity.
- An early false positive, "Same thing here." read as a student called Sam,
  led to two rules: a sound-alike match never counts as a handoff on a cue
  word alone, only when the name is said directly to someone; and "let's
  see" is not a cue, because professors say it constantly while looking at
  work.

An LLM pass over the boundaries can wait until a recording shows that these
rules aren't enough. Gate 1 catches what they miss either way.

**Drafting.** With `qwen3.6` (36B) on an Apple Silicon Mac, each student
takes 8–19 s (about 900 prompt tokens). The drafts kept the instructor's
specific points and vocabulary, and added nothing the instructor hadn't
said. One left out the positives ("the wood here looks good"); the prompt
asks for both and may need to push harder.

**Finding for Phase 2:** with `think: false`, `qwen3.6` **ignored Ollama's
`format` JSON schema** and answered in plain prose, while `gemma4:e4b`
followed it. Drafting asks for plain text, so it's unaffected. Evidence
extraction, though, can't assume structured output is enforced. Validate
every reply against the schema, and test structured output for each model
as part of the backtest.

## Phase 1: what was built

Built 2026-10-16. **Ingest comments → From a recording or transcript** (was "From a transcript file") now
starts with "Upload a recording":

1. The professor chooses an audio or video file (up to 2 GB) and how long to
   keep it. The default is the course's setting, with the deletion date
   shown. The upload streams to
   `storage/critique-audio/{assignment}/{session}.ext`, and a transcription
   job is queued with the roster's first names and the course's vocabulary
   as Whisper's prompt.
2. The list of recordings shows each one's state, with live progress from the
   worker. It shows "Waiting for a worker — none is online right now" when
   that's true, the date the audio will be deleted, a retention picker,
   **Delete audio now**, and **Retry** after a failure.
3. **Use this transcript** loads it into the Phase 0 steps (instructor's
   voice → Gate 1 → drafts). The `.json` path is still there below it.

The course page has a **Critique recordings** box, for owners and
instructors, with the retention setting and the vocabulary. Before saving a
shorter retention, it says how many recordings that will delete.

**Grader side.**
- Migration `0017_critique_sessions.sql`: the two `courses` columns,
  `inference_workers`, `inference_jobs`, `critique_sessions` and
  `critique_transcripts`.
- The queue is `src/lib/inference/queue.ts`. Capability matching is
  `capabilities.ts`, which is pure.
- Worker routes are under `src/app/api/inference/`. The upload is
  `src/app/api/assignments/[id]/critique-audio`.
- Session actions are in `src/actions/critique-sessions.ts`.
- Worker tokens: `npm run worker -- add|list|revoke <name>`.
- Drafting now goes through the queue too. `CRITIQUE_INFERENCE=direct` keeps
  Phase 0's direct Ollama call for development. A finished chat job is
  deleted as soon as it's read.

**Retention.**
- `scripts/purge-critique-audio.mjs` runs from `grader-critique-purge.timer`
  at 03:00, before the 03:30 backup. It deletes due audio, cancels any work
  waiting on it, and writes `critique.audio_purge` to the audit log. It also
  clears abandoned chat jobs.
- The deletion date is derived (upload time + effective retention), not
  stored. Changing a setting therefore can't leave a stale date behind.
  `audioDue` (TypeScript) and the sweep's SQL are tested against the same
  cases.
- `storage/critique-audio` is outside `backup.mjs`'s `MEDIA_DIRS`, so
  deleted audio isn't in a backup.

**Worker side** (AudioTranscriber, branch `grader-worker`):
- `diarize.transcribe()` returns segments with aligned words and per-word
  speakers. `run()` is built on it, and the GUI's `.json` now includes the
  words too.
- `grader_worker.py`: a self-test at start (ffmpeg; on NVIDIA, a CUDA matmul
  and a faster-whisper smoke transcription). It reports capabilities with
  `ollama list` digests and leases jobs with a long poll.
- A heartbeat thread renews the lease during long steps. The recording lives
  in a temp directory for one job, and its checksum is verified.
- Free VRAM is checked before advertising transcription. Our own Ollama
  models count as free, since the worker unloads them before it transcribes.
- It refuses plain HTTP or unverified TLS to anything but localhost.
- `setup-linux.sh` does the cu128 PyTorch install, and writes `worker.env`
  with `LD_LIBRARY_PATH` for the pip-installed cuBLAS/cuDNN.

**What sentences gain from word timings.** Each sentence takes its times from
its own words, and its speaker from the voice of most of its words. A
Whisper segment that runs across a change of voice is split correctly. A
file without words falls back to Phase 0's proportional timing.

**How it was checked.**
- Vitest covers the queue through the real route handlers (auth, leasing by
  capability, a lapsed lease, retry vs. fail, a malformed result), the
  upload, and the session actions. `node --test` covers the sweep. Python
  `unittest` covers the worker against a stand-in that follows the routes'
  contract.
- One real run: 150 s of the April recording through `diarize.transcribe`
  (MLX, pyannote on MPS) took 94 s on the Mac. Words lined up with the text
  in all 32 segments, and grader's validator and parser accepted the
  output.
- Whisper wrote "Maylene" even with "Mylene" in the prompt. The fuzzy match
  catches it, but the prompt is a hint, not a fix.
- **Not yet checked:** the UI in a browser (the preview couldn't start), the
  worker against a running grader, and anything on the VM's GPU.

**Not built, deliberately:**
- Gate 1 decisions (the confirmed spans) still live in the browser, as in
  Phase 0. `critique_spans`, `critique_observations` and `grade_suggestions`
  come with Phase 2, which needs them.
- Without stored spans there's no "still needs confirming" state, so the
  warning three days before audio is deleted isn't built either.
- No play buttons yet: the audio is served only to workers.

**To install on the VM:**
1. Clone AudioTranscriber to `/work/cnh5/AudioTranscriber` (branch
   `grader-worker` until it's merged) and run `./setup-linux.sh`.
2. Write `config.yaml`: `hf_token`, plus `grader.url:
   https://127.0.0.1:<PORT>` and `verify_tls: false`.
3. Issue the token with `npm run worker -- add vm-5090`.
4. Install Ollama, bound to 127.0.0.1, and pull the model.
5. Run `grader_worker.py --check`.
6. Deploy. `deploy-remote.sh` installs and starts `grader-worker.service`
   once the checkout exists.
7. For remote mode, do the same on the Mac with grader's public URL and a
   token of its own.

## Open questions

1. ~~Does the grader VM have a GPU?~~ Yes, an RTX 5090, for now (answered
   2026-10-15). It may go away depending on how grader is deployed later,
   hence the two worker modes. Still open: is the GPU shared with other
   workloads on that VM, and is the NVIDIA driver new enough for CUDA 12.8?
2. Does BYU, or the department, have a policy on recording critiques that
   goes further than a syllabus notice?
3. ~~How long should audio be kept?~~ The professor sets it per course, and
   can override it per session (answered 2026-10-15). Still open: the default
   for a new course. This doc assumes 30 days.
4. Should TA speech count as evidence by default, or only when the professor
   ticks it per session?
5. Is peer critique ever meant to count toward a grade in these courses? This
   design assumes it never does.
