"use client";

import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { HOUSE_LABELS } from "@/lib/rubric";
import { allTags, fillParams, findParams, searchComponents, type RubricComponent } from "@/lib/rubric/components";
import { deleteComponent } from "@/actions/rubric-components";
import { SOURCE_LABEL } from "./library";

interface Props {
  library: RubricComponent[] | null;
  /** Lower-cased names already in the rubric, shown as added. */
  addedNames: Set<string>;
  onAdd: (component: RubricComponent) => void;
  onDeleted: (id: string) => void;
}

/**
 * Search the component library and add criteria to the rubric with one
 * click. Each component already has its four level descriptions; one with
 * parameters gets fill-in fields on its row in the grid once added.
 */
export function ComponentLibraryPanel({ library, addedNames, onAdd, onDeleted }: Props) {
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const tags = useMemo(() => (library ? allTags(library) : []), [library]);
  const results = useMemo(() => (library ? searchComponents(library, query, tag) : []), [library, query, tag]);

  async function remove(c: RubricComponent) {
    const id = Number(c.id.slice("saved:".length));
    const out = await deleteComponent(id);
    if (out.ok) {
      onDeleted(c.id);
      toast.success(`Removed "${c.name}" from the library`);
    }
  }

  if (!library) return <p className="text-sm text-muted-foreground">Loading library…</p>;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <Input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search criteria, e.g. topology, lighting"
      />
      <div className="flex flex-wrap gap-1.5">
        {[null, ...tags].map((t) => (
          <button
            key={t ?? "__all"}
            type="button"
            onClick={() => setTag(t)}
            className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
              tag === t ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {t ?? "All"}
          </button>
        ))}
      </div>

      <div className="-mx-4 min-h-0 flex-1 overflow-y-auto px-4">
        {results.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">Nothing matches.</p>}
        <ul className="divide-y">
          {results.map((c) => {
            const added = addedNames.has(c.name.trim().toLowerCase());
            const params = findParams([c.description, ...c.levels]);
            const expanded = open === c.id;
            return (
              <li key={c.id} className="py-2.5">
                <div className="flex items-start gap-2">
                  <button
                    type="button"
                    onClick={() => setOpen(expanded ? null : c.id)}
                    className="mt-0.5 text-muted-foreground hover:text-foreground"
                    aria-label={expanded ? "Hide levels" : "Show levels"}
                  >
                    {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium">{c.name}</div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
                      <span>{SOURCE_LABEL[c.source]}</span>
                      {c.tags.map((t) => (
                        <span key={t}>· {t}</span>
                      ))}
                      {params.length > 0 && (
                        <span className="text-primary">· fill in: {params.map((p) => p.label).join(", ")}</span>
                      )}
                    </div>
                    {c.description && !expanded && (
                      <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{fillParams(c.description, {})}</p>
                    )}
                  </div>
                  {c.source === "saved" && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 shrink-0 text-muted-foreground"
                      onClick={() => remove(c)}
                      aria-label={`Remove ${c.name} from the library`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant={added ? "ghost" : "outline"}
                    className="h-7 shrink-0"
                    onClick={() => onAdd(c)}
                    title={added ? "Already in this rubric — adds another copy" : undefined}
                  >
                    {added ? <Check className="mr-1 h-3.5 w-3.5" /> : <Plus className="mr-1 h-3.5 w-3.5" />}
                    {added ? "Added" : "Add"}
                  </Button>
                </div>
                {expanded && (
                  <dl className="mt-2 space-y-1.5 pl-6 text-xs">
                    {c.description && <p className="text-muted-foreground">{fillParams(c.description, {})}</p>}
                    {[3, 2, 1, 0].map((i) => (
                      <div key={i}>
                        <dt className="font-semibold uppercase tracking-wide text-[10px] text-muted-foreground">
                          {HOUSE_LABELS[i]}
                        </dt>
                        <dd>{fillParams(c.levels[i], {})}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
