"use client";

import { useRef, type CSSProperties } from "react";
import type { ReviewItem } from "../../core/types";
import { iconButton, select as selectStyle, textButton } from "../styles";

interface PlaylistProps {
  items: ReviewItem[];
  index: number;
  disabled?: boolean;
  onSelect: (i: number) => void;
  /** Omit to hide the "+ Add" control and its file picker. */
  onAdd?: (files: File[]) => void;
  /** Omit to hide the "✕" control. */
  onRemove?: (itemId: string) => void;
  /** Size the viewer holds the current file at, for the resolution tag. */
  loaded?: { width: number; height: number } | null;
  /** An add/remove is in flight — disables everything so a second click can't race it. */
  busy?: boolean;
  /** Narrower file menu and an icon-only Add, for a reviewer short of width. */
  compact?: boolean;
}

const KIND_LABEL: Record<ReviewItem["kind"], string> = {
  still: "IMG",
  pages: "PDF",
  video: "VID",
  sequence: "SEQ",
  layered: "PSD",
};

/** Compact file switcher: dropdown + prev/next, plus optional add/remove. */
export function Playlist({ items, index, disabled, onSelect, onAdd, onRemove, busy, compact = false, loaded }: PlaylistProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const current = items[index];
  const dim = disabled || busy;

  if (items.length <= 1 && !onAdd && !onRemove) return null;

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
      {/* Shown even for a single piece, grayed out, so that stepping to a
          student with one piece does not slide everything after it left. */}
      {items.length > 0 && (
        <>
          <button
            onClick={() => onSelect(Math.max(0, index - 1))}
            disabled={dim || index === 0}
            style={iconButton(false, dim || index === 0)}
            title="Previous file  PageUp"
          >
            ‹
          </button>
          <select
            value={index}
            disabled={dim || items.length === 1}
            onChange={(e) => onSelect(Number(e.target.value))}
            style={{ ...selectStyle, maxWidth: compact ? 130 : 200 }}
            title="Switch file"
          >
            {items.map((it, i) => (
              <option key={it.id} value={i}>
                {KIND_LABEL[it.kind]} · {it.label}
              </option>
            ))}
          </select>
          {current && <ResolutionTag item={current} loaded={loaded} style={{ marginLeft: 2 }} />}
          <button
            onClick={() => onSelect(Math.min(items.length - 1, index + 1))}
            disabled={dim || index === items.length - 1}
            style={iconButton(false, dim || index === items.length - 1)}
            title="Next file  PageDown"
          >
            ›
          </button>
        </>
      )}

      {onRemove && current && !current.readOnly && (
        <button
          onClick={() => {
            if (window.confirm(`Remove ${current.label}? This can't be undone.`)) onRemove(current.id);
          }}
          disabled={dim}
          style={iconButton(false, dim)}
          title={`Remove ${current.label}`}
        >
          ✕
        </button>
      )}

      {onAdd && (
        <>
          <input
            ref={inputRef}
            type="file"
            multiple
            style={{ display: "none" }}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (files.length > 0) onAdd(files);
            }}
          />
          <button
            onClick={() => inputRef.current?.click()}
            disabled={dim}
            style={{ ...textButton(), flexShrink: 0, opacity: dim ? 0.5 : 1 }}
            title="Add more artwork for this student — or paste an image  Cmd/Ctrl + V"
          >
            {busy ? (compact ? "…" : "Adding…") : compact ? "+" : "+ Add"}
          </button>
        </>
      )}
    </div>
  );
}

/**
 * "original (loaded)" beside a file name: the size the student rendered at,
 * then the size actually held for review — the proxy, or the frame cache at
 * the chosen video resolution. Dimmed: a reference, not a control.
 */
export function ResolutionTag({
  item,
  loaded,
  style,
}: {
  item: ReviewItem;
  /** What the viewer holds now; defaults to the review copy's size. */
  loaded?: { width: number; height: number } | null;
  style?: CSSProperties;
}) {
  if (item.unavailable || !item.width || !item.height) return null;
  const ow = item.sourceWidth ?? item.width;
  const oh = item.sourceHeight ?? item.height;
  const lw = loaded?.width ?? item.width;
  const lh = loaded?.height ?? item.height;
  return (
    <span
      title={`Original ${ow} × ${oh} px · loaded at ${lw} × ${lh} px`}
      style={{
        fontSize: 10,
        color: "#8a8786",
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        flexShrink: 0,
        ...style,
      }}
    >
      {ow}×{oh} ({lw}×{lh})
    </span>
  );
}
