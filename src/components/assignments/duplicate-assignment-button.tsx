"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { duplicateAssignment } from "@/actions/assignments";

/**
 * Duplicates an assignment (rubric deep-cloned, no submissions/grades) and
 * opens the copy's edit page so it can be renamed right away.
 */
export function DuplicateAssignmentButton({
  assignmentId,
  trigger = "button",
}: {
  assignmentId: number;
  trigger?: "button" | "icon";
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function handleClick() {
    setBusy(true);
    try {
      const copy = await duplicateAssignment(assignmentId);
      toast.success(`Created "${copy.name}"`);
      router.push(`/assignments/${copy.id}/edit`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not duplicate assignment");
      setBusy(false);
    }
  }

  if (trigger === "icon") {
    return (
      <button
        type="button"
        onClick={handleClick}
        disabled={busy}
        className="shrink-0 p-1.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
        title="Duplicate assignment"
        aria-label="Duplicate assignment"
      >
        <Copy className="h-3.5 w-3.5" />
      </button>
    );
  }

  return (
    <Button variant="outline" onClick={handleClick} disabled={busy}>
      <Copy className="mr-2 h-4 w-4" />
      {busy ? "Duplicating…" : "Duplicate"}
    </Button>
  );
}
