"use client";

import { useState, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { PageContainer } from "@/components/layout/page-container";
import { Header } from "@/components/layout/header";
import { LinkButton } from "@/components/ui/link-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { updateAssignment, deleteAssignment, archiveAssignment } from "@/actions/assignments";
import { DeleteConfirmDialog } from "@/components/ui/delete-confirm-dialog";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";
import type { getAssignment } from "@/actions/assignments";
import type { getRubrics } from "@/actions/rubrics";
import { formatTerm } from "@/lib/terms";
import { DuplicateAssignmentButton } from "@/components/assignments/duplicate-assignment-button";

type Assignment = NonNullable<Awaited<ReturnType<typeof getAssignment>>>;
type Rubric = Awaited<ReturnType<typeof getRubrics>>[number];

interface EditAssignmentClientProps {
  assignment: Assignment;
  rubrics: Rubric[];
}

export function EditAssignmentClient({ assignment, rubrics }: EditAssignmentClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [saving, setSaving] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const [name, setName] = useState(assignment.name);
  const [description, setDescription] = useState(assignment.description ?? "");
  const [rubricId, setRubricId] = useState(assignment.rubricId ? String(assignment.rubricId) : "none");
  const [pointsPossible, setPointsPossible] = useState(String(assignment.pointsPossible));
  const [dueDate, setDueDate] = useState(assignment.dueDate ?? "");
  const [submissionType, setSubmissionType] = useState<"image" | "video" | "any">(
    (assignment.submissionType as "image" | "video" | "any") ?? "any"
  );
  const [lmsAssignmentId, setLmsAssignmentId] = useState(assignment.lmsAssignmentId ?? "");

  // Coming back from "Create new…" (see the Rubric field below): the rubric
  // now exists but this page's `rubrics` prop was fetched before it did, so
  // pick it by id from the query string, select it, then refresh so the
  // dropdown itself has the new rubric too.
  useEffect(() => {
    const newRubricId = searchParams.get("newRubricId");
    if (!newRubricId) return;
    setRubricId(newRubricId);
    toast.success("Rubric created and selected");
    router.replace(`/assignments/${assignment.id}/edit`);
    router.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  async function handleSave() {
    if (!name || !pointsPossible) {
      toast.error("Name and Points Possible are required");
      return;
    }
    setSaving(true);
    try {
      const result = await updateAssignment(assignment.id, {
        name,
        description: description || null,
        rubricId: rubricId && rubricId !== "none" ? Number(rubricId) : null,
        pointsPossible: Number(pointsPossible),
        dueDate: dueDate || null,
        submissionType,
        lmsAssignmentId: lmsAssignmentId || null,
      });
      if (!result.ok) {
        toast.error(result.message);
        return;
      }
      if (result.rescored > 0) {
        const rescoredNoun = `${result.rescored} grade${result.rescored === 1 ? "" : "s"}`;
        toast.success(
          result.nowInProgress > 0
            ? `Assignment updated — rescored ${rescoredNoun}, ${result.nowInProgress} now in progress.`
            : `Assignment updated — rescored ${rescoredNoun}.`
        );
      } else {
        toast.success("Assignment updated");
      }
      router.push(`/assignments/${assignment.id}`);
    } catch (err) {
      toast.error(`Failed to update: ${err instanceof Error ? err.message : "Unknown error"}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <PageContainer>
      <Header
        title="Edit Assignment"
        description={`${assignment.course.code} — ${assignment.course.name}`}
        actions={
          <LinkButton href={`/assignments/${assignment.id}`} variant="outline">
            Cancel
          </LinkButton>
        }
      />

      <div className="max-w-2xl space-y-6">
        {/* Core fields */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Assignment Details</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Course is read-only on edit */}
            <div className="space-y-2">
              <Label>Course</Label>
              <div className="flex h-9 items-center rounded-lg border border-input bg-muted/40 px-3 text-sm text-muted-foreground">
                {assignment.course.code} — {assignment.course.name} ({formatTerm(assignment.course.year, assignment.course.term)})
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="name">Assignment Name *</Label>
              <Input
                id="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="description">Description (optional)</Label>
              <Textarea
                id="description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={3}
              />
            </div>
          </CardContent>
        </Card>

        {/* Grading setup */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Grading Setup</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="rubric">Rubric (optional)</Label>
              <div className="flex items-center gap-2">
                <Select
                  value={rubricId || null}
                  onValueChange={(v) => setRubricId(v ?? "none")}
                >
                  <SelectTrigger id="rubric" className="flex-1">
                    <SelectValue placeholder="Select a rubric…">
                      {(v: string | null) => {
                        if (!v || v === "none") return "No rubric";
                        return rubrics.find((r) => String(r.id) === v)?.name ?? v;
                      }}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No rubric</SelectItem>
                    {rubrics.map((r) => (
                      <SelectItem key={r.id} value={String(r.id)}>
                        {r.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <LinkButton
                  href={`/rubrics/new?returnTo=${encodeURIComponent(`/assignments/${assignment.id}/edit`)}`}
                  variant="outline"
                  size="sm"
                >
                  Create new…
                </LinkButton>
              </div>
              <p className="text-xs text-muted-foreground">
                Changing the rubric is only allowed while this assignment is fully ungraded —
                once any student has a grade, clear it or create a new assignment instead.
                &ldquo;Create new…&rdquo; takes you to the rubric editor; saving it brings you back here with
                it selected.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="points">Points Possible *</Label>
                <Input
                  id="points"
                  type="number"
                  min="0"
                  step="0.5"
                  value={pointsPossible}
                  onChange={(e) => setPointsPossible(e.target.value)}
                  required
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="due">Due Date (optional)</Label>
                <Input
                  id="due"
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="type">Submission Type</Label>
              <Select
                value={submissionType}
                onValueChange={(v) => setSubmissionType((v ?? "any") as "image" | "video" | "any")}
              >
                <SelectTrigger id="type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">Image or Video</SelectItem>
                  <SelectItem value="image">Image only</SelectItem>
                  <SelectItem value="video">Video only</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </CardContent>
        </Card>

        {/* LMS */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Learning Suite Integration</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              <Label htmlFor="lmsId">LMS Assignment ID (optional)</Label>
              <Input
                id="lmsId"
                value={lmsAssignmentId}
                onChange={(e) => setLmsAssignmentId(e.target.value)}
                placeholder="Learning Suite assignment ID"
              />
              <p className="text-xs text-muted-foreground">
                Used to match grades when importing/exporting to Learning Suite.
              </p>
            </div>
          </CardContent>
        </Card>

        {/* Danger zone */}
        <Card className="border-destructive/30">
          <CardHeader>
            <CardTitle className="text-base text-destructive">Danger Zone</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-between gap-4">
              <p className="text-sm text-muted-foreground">
                Permanently delete this assignment and its submissions, grades, and annotations.
              </p>
              <Button variant="destructive" onClick={() => setDeleteOpen(true)}>
                <Trash2 className="mr-2 h-4 w-4" />
                Delete Assignment
              </Button>
            </div>
          </CardContent>
        </Card>

        <div className="flex justify-between gap-3">
          <LinkButton href={`/assignments/${assignment.id}`} variant="outline">
            Cancel
          </LinkButton>
          <div className="flex gap-3">
            <DuplicateAssignmentButton assignmentId={assignment.id} />
            <Button onClick={handleSave} disabled={saving || !name}>
              {saving ? "Saving…" : "Save Changes"}
            </Button>
          </div>
        </div>
      </div>

      <DeleteConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        itemName={assignment.name}
        itemKind="assignment"
        onDelete={() => deleteAssignment(assignment.id)}
        onArchive={() => archiveAssignment(assignment.id)}
        onDeleted={() => router.push(`/courses/${assignment.course.id}`)}
        onArchived={() => router.push(`/courses/${assignment.course.id}`)}
      />
    </PageContainer>
  );
}
