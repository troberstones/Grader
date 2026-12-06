"use client";

import type { CSSProperties } from "react";
import type { LoopMode, StrokeTool, ViewerState } from "../../core/types";
import type { GuideKind } from "../../render/overlay";
import {
  C,
  iconButton,
  INK_COLORS,
  INK_WIDTHS,
  label,
  select,
  selectableText,
  textButton,
} from "../styles";
import { MenuRow, MoreMenu } from "./MoreMenu";

/** The reviewer's width tier; see LayoutTier in ArtReviewer. */
type Tier = "wide" | "medium" | "narrow";

export interface ToolState {
  tool: StrokeTool | "erase" | "select";
  color: string;
  width: number;
}

interface TransportBarProps {
  /** Below "wide", everything after the transport buttons goes behind "⋯". */
  tier: Tier;
  state: ViewerState;
  frameCount: number;
  canControl: boolean;
  hasPrevAnnotation: boolean;
  hasNextAnnotation: boolean;
  onPlayPause: () => void;
  onStep: (d: number) => void;
  onJumpAnnotation: (dir: -1 | 1) => void;
  onLoop: (m: LoopMode) => void;
  onRate: (r: number) => void;
  onFps: (f: number) => void;
  onTogglePauseOnAnnotated: () => void;
  onOnionSkin: (n: number) => void;
}

const TOOL_LABELS: Record<string, string> = {
  pen: "Pen",
  highlight: "Highlighter",
  line: "Line",
  arrow: "Arrow",
  rect: "Rectangle",
  ellipse: "Ellipse",
  text: "Text",
  erase: "Eraser",
};

const TOOL_ICONS: Record<string, string> = {
  pen: "✎",
  highlight: "▭",
  line: "╱",
  arrow: "➔",
  rect: "□",
  ellipse: "◯",
  text: "T",
  erase: "⌫",
};

export function TransportBar({
  tier,
  state,
  frameCount,
  canControl,
  hasPrevAnnotation,
  hasNextAnnotation,
  onPlayPause,
  onStep,
  onJumpAnnotation,
  onLoop,
  onRate,
  onFps,
  onTogglePauseOnAnnotated,
  onOnionSkin,
}: TransportBarProps) {
  const single = frameCount <= 1;
  const dim = !canControl;

  const loop = (
    <select
      value={state.loop}
      disabled={dim}
      onChange={(e) => onLoop(e.target.value as LoopMode)}
      style={select}
      title="At the end: stop, wrap around, or ping-pong back and forth"
    >
      <option value="off">No loop</option>
      <option value="loop">Loop</option>
      <option value="bounce">Bounce</option>
    </select>
  );
  const speed = (
    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
      <span style={label}>fps</span>
      <input
        type="number"
        min={1}
        max={120}
        value={Math.round(state.fps)}
        disabled={dim}
        onChange={(e) => onFps(Number(e.target.value))}
        style={{ ...select, ...selectableText, width: 58 }}
      />
      <select
        value={state.rate}
        disabled={dim}
        onChange={(e) => onRate(Number(e.target.value))}
        style={select}
        title="Playback rate"
      >
        {[0.25, 0.5, 1, 1.5, 2, 4].map((r) => (
          <option key={r} value={r}>
            {r}×
          </option>
        ))}
      </select>
    </div>
  );
  const stopOnNotes = (
    <button
      onClick={onTogglePauseOnAnnotated}
      disabled={dim}
      title="Stop playback when a frame carrying annotations is reached"
      style={textButton(state.pauseOnAnnotated)}
    >
      Stop on notes
    </button>
  );
  const onion = (
    <select
      value={state.onionSkin}
      onChange={(e) => onOnionSkin(Number(e.target.value))}
      style={select}
      title="Ghost neighbouring frames"
      disabled={single}
    >
      <option value={0}>No onion skin</option>
      <option value={1}>Onion ±1</option>
      <option value={2}>Onion ±2</option>
      <option value={3}>Onion ±3</option>
    </select>
  );

  return (
    <div style={bar}>
      <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
        <button
          title="Previous annotated frame  ["
          disabled={dim || !hasPrevAnnotation}
          onClick={() => onJumpAnnotation(-1)}
          style={iconButton(false, dim || !hasPrevAnnotation)}
        >
          ⇤
        </button>
        <button
          title="Step back  ,"
          disabled={dim || single}
          onClick={() => onStep(-1)}
          style={iconButton(false, dim || single)}
        >
          ◀
        </button>
        <button
          title="Play / pause  Space"
          disabled={dim || single}
          onClick={onPlayPause}
          style={{ ...iconButton(state.playing, dim || single), width: 40 }}
        >
          {state.playing ? "❚❚" : "▶"}
        </button>
        <button
          title="Step forward  ."
          disabled={dim || single}
          onClick={() => onStep(1)}
          style={iconButton(false, dim || single)}
        >
          ▶
        </button>
        <button
          title="Next annotated frame  ]"
          disabled={dim || !hasNextAnnotation}
          onClick={() => onJumpAnnotation(1)}
          style={iconButton(false, dim || !hasNextAnnotation)}
        >
          ⇥
        </button>
      </div>

      <Divider />

      {tier === "wide" ? (
        <>
          {loop}
          <Divider />
          {speed}
          <Divider />
          {stopOnNotes}
          {onion}
        </>
      ) : (
        <MoreMenu title="Loop, speed, stop on notes, onion skin" placement="above" align="start">
          <MenuRow>{loop}</MenuRow>
          <MenuRow>{speed}</MenuRow>
          <MenuRow>{stopOnNotes}</MenuRow>
          <MenuRow>{onion}</MenuRow>
        </MoreMenu>
      )}
    </div>
  );
}

/**
 * A bar under the stage: one row, laid out at its natural width. It does not
 * shrink its controls or scroll; the tiers keep it inside the column, and the
 * column clips if one ever falls short.
 */
const bar: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  minWidth: "max-content",
  whiteSpace: "nowrap",
};

interface ViewBarProps {
  /**
   * "wide" shows everything; "medium" keeps Value in the row and puts the
   * channel, guides and exposure behind "⋯"; "narrow" puts Value there too.
   */
  tier: Tier;
  state: ViewerState;
  guides: GuideKind;
  /**
   * The current item carries more than display range, so exposure is a real
   * control rather than a way to darken an already-clipped picture.
   */
  hdr?: boolean;
  onFlip: (h: boolean, v: boolean) => void;
  onRotate: () => void;
  onZoom: (z: number | "fit" | "actual") => void;
  onGuides: (g: GuideKind) => void;
  onColor: (patch: Partial<ViewerState["color"]>) => void;
}

export function ViewBar({
  tier,
  state,
  guides,
  hdr = false,
  onFlip,
  onRotate,
  onZoom,
  onGuides,
  onColor,
}: ViewBarProps) {
  const exposure = hdr && (
    <div
      style={{ display: "flex", alignItems: "center", gap: 6 }}
      title="Exposure in stops — an HDR frame keeps detail above white, so pulling down recovers blown highlights instead of just darkening"
    >
      <span style={{ fontSize: 11, color: "#8a8a8a", letterSpacing: 0.5 }}>EV</span>
      <input
        type="range"
        min={-6}
        max={6}
        step={0.25}
        value={state.color.exposure}
        onChange={(e) => onColor({ exposure: Number(e.target.value) })}
        style={{ width: 72 }}
      />
      <button
        onClick={() => onColor({ exposure: 0 })}
        style={{
          ...textButton(state.color.exposure !== 0),
          // Fixed width and tabular figures: this label changes on every
          // pointermove while the slider is dragged, and letting it size
          // to its text shoved the rest of the bar sideways the whole way.
          // Wide enough for "-3.25", the longest value the range allows.
          width: 48,
          textAlign: "center",
          fontVariantNumeric: "tabular-nums",
          padding: "3px 0",
        }}
        title="Back to 0 EV"
      >
        {state.color.exposure > 0 ? "+" : ""}
        {state.color.exposure.toFixed(2).replace(/\.?0+$/, "")}
      </button>
    </div>
  );
  const value = (
    <button
      title="Value check — strip colour to judge values  V"
      onClick={() => onColor({ saturation: state.color.saturation < 1 ? 1 : 0 })}
      style={textButton(state.color.saturation < 1)}
    >
      Value
    </button>
  );
  const channel = (
    <select
      value={state.color.channel}
      onChange={(e) => onColor({ channel: e.target.value as ViewerState["color"]["channel"] })}
      style={select}
      title="Isolate a channel"
    >
      <option value="rgb">RGB</option>
      <option value="r">Red</option>
      <option value="g">Green</option>
      <option value="b">Blue</option>
      <option value="a">Alpha</option>
      <option value="luma">Luma</option>
    </select>
  );
  const guideSelect = (
    <select
      value={guides}
      onChange={(e) => onGuides(e.target.value as GuideKind)}
      style={select}
      title="Composition guides  G"
    >
      <option value="none">No guides</option>
      <option value="thirds">Thirds</option>
      <option value="golden">Golden</option>
      <option value="center">Centre</option>
      <option value="diagonals">Diagonals</option>
      <option value="grid">Grid</option>
    </select>
  );

  return (
    <div style={{ ...bar, gap: 8 }}>
      <div style={{ display: "flex", gap: 2 }}>
        <button
          title="Flip horizontally  F — the classic check-your-drawing move"
          onClick={() => onFlip(!state.flipH, state.flipV)}
          style={iconButton(state.flipH)}
        >
          ⇋
        </button>
        <button
          title="Flip vertically  Shift+F"
          onClick={() => onFlip(state.flipH, !state.flipV)}
          style={iconButton(state.flipV)}
        >
          ⇅
        </button>
        <button title="Rotate 90°  R" onClick={onRotate} style={iconButton(state.rotate !== 0)}>
          ↻
        </button>
      </div>

      <Divider />

      <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
        <button title="Zoom out  −" onClick={() => onZoom(state.zoom / 1.25)} style={iconButton()}>
          −
        </button>
        <span
          style={{
            ...label,
            width: 46,
            textAlign: "center",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {Math.round(state.zoom * 100)}%
        </span>
        <button title="Zoom in  +" onClick={() => onZoom(state.zoom * 1.25)} style={iconButton()}>
          +
        </button>
        <button title="Fit to window  0" onClick={() => onZoom("fit")} style={textButton()}>
          Fit
        </button>
        <button title="Zoom to 100%  9" onClick={() => onZoom("actual")} style={textButton()}>
          1:1
        </button>
      </div>

      <Divider />

      {tier === "wide" ? (
        <>
          {exposure && (
            <>
              {exposure}
              <Divider />
            </>
          )}
          {value}
          {channel}
          {guideSelect}
        </>
      ) : (
        <>
          {tier === "medium" && value}
          <MoreMenu title="Channel, guides, exposure" placement="above" align="start">
            {tier === "narrow" && <MenuRow>{value}</MenuRow>}
            <MenuRow>
              {channel}
              {guideSelect}
            </MenuRow>
            {exposure && <MenuRow>{exposure}</MenuRow>}
          </MoreMenu>
        </>
      )}
    </div>
  );
}

interface InkRailProps {
  tools: ToolState;
  canUndo: boolean;
  canRedo: boolean;
  saving: boolean;
  onTool: (t: ToolState["tool"]) => void;
  onColorPick: (c: string) => void;
  onWidth: (w: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onClear: () => void;
  /** Step between a student's pieces. */
  artwork?: { index: number; count: number; onStep: (dir: -1 | 1) => void };
  /** Step between students; the host decides who is skipped. Omitted → no buttons. */
  student?: { canPrev: boolean; canNext: boolean; onStep: (dir: -1 | 1) => void };
  /** Reset zoom and pan to fit. Omitted → no button. */
  onFrame?: () => void;
  /**
   * Flip between the work under review and reference work from another
   * group (an earlier assignment), or show the pair side by side. Omitted
   * when there is nothing to compare against.
   */
  groups?: {
    /** Name of the reference group, for tooltips. */
    other: string;
    /** True while the reference file is the one on screen. */
    onReference: boolean;
    sideBySide: boolean;
    onFlip: () => void;
    onSideBySide: () => void;
  };
  /** One column and a slimmer rail; same controls, same order. */
  narrow?: boolean;
}

const TOOLS = ["pen", "highlight", "arrow", "line", "rect", "ellipse", "text", "erase"] as const;

/** Two columns, so eight tools and eight colours cost four rows instead of eight. */
const grid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(2, 1fr)",
  gap: 3,
  width: "100%",
};

/**
 * Drawing controls as a vertical rail beside the stage, the way v1 had them.
 *
 * As a horizontal bar under the transport these were the first thing to fall
 * off the bottom of an iPad — the one control set you need continuously during
 * a critique, reachable only by scrolling. Down the side they cost width, which
 * a landscape tablet has, instead of height, which it does not.
 */
export function InkRail({
  tools,
  canUndo,
  canRedo,
  saving,
  onTool,
  onColorPick,
  onWidth,
  onUndo,
  onRedo,
  onClear,
  artwork,
  student,
  onFrame,
  groups,
  narrow = false,
}: InkRailProps) {
  const cols: CSSProperties = narrow ? { ...grid, gridTemplateColumns: "1fr" } : grid;
  return (
    <div
      style={{
        width: narrow ? 44 : 64,
        flexShrink: 0,
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: 6,
        background: C.container,
        borderRadius: 8,
        minHeight: 0,
      }}
    >
      {/* A short window shortens this part and scrolls it; the artwork and
          student buttons below are pinned so they never move or scroll away. */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          // Still scrolls in a very short window (by wheel or touch), but
          // shows no bar: a scrollbar here took width from the buttons.
          scrollbarWidth: "none",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 6,
        }}
      >
      <div style={cols}>
        {TOOLS.map((t) => (
          <button
            key={t}
            title={TOOL_LABELS[t]}
            onClick={() => onTool(t)}
            style={{ ...iconButton(tools.tool === t), width: "100%" }}
          >
            {TOOL_ICONS[t]}
          </button>
        ))}
      </div>

      <Rule />

      <div style={cols}>
        {INK_COLORS.map((c) => (
          <button
            key={c}
            onClick={() => onColorPick(c)}
            title={c}
            style={{
              height: 22,
              borderRadius: 4,
              background: c,
              border:
                tools.color === c ? `2px solid ${C.text}` : "1px solid rgba(255,255,255,0.15)",
              cursor: "pointer",
              padding: 0,
            }}
          />
        ))}
      </div>

      <Rule />

      <div style={cols}>
        {INK_WIDTHS.map((w) => (
          <button
            key={w}
            onClick={() => onWidth(w)}
            title={`${w} px`}
            style={{ ...iconButton(tools.width === w), width: "100%" }}
          >
            <span
              style={{
                display: "block",
                width: Math.min(16, 3 + w),
                height: Math.min(16, 3 + w),
                borderRadius: "50%",
                background: tools.width === w ? "#000" : C.text,
              }}
            />
          </button>
        ))}
      </div>

      <Rule />

      <div style={cols}>
        <button onClick={onUndo} disabled={!canUndo} style={{ ...iconButton(false, !canUndo), width: "100%" }} title="Undo  ⌘Z">
          ↶
        </button>
        <button onClick={onRedo} disabled={!canRedo} style={{ ...iconButton(false, !canRedo), width: "100%" }} title="Redo  ⇧⌘Z">
          ↷
        </button>
      </div>
      <button
        onClick={onClear}
        style={{ ...textButton(), width: "100%", padding: 0, fontSize: 11 }}
        title="Clear your notes on this frame"
      >
        Clear
      </button>

      {saving && <span style={{ ...label, color: C.faint, fontSize: 9 }}>saving…</span>}
      </div>

      <div style={{ flexShrink: 0, display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
      {onFrame && (
        <>
          <Rule />
          <button
            onClick={onFrame}
            style={{ ...textButton(), width: "100%", padding: 0, fontSize: 11 }}
            title="Frame — reset zoom and pan to fit  0"
          >
            Frame
          </button>
        </>
      )}
      {artwork && (
        <>
          <Rule />
          <span style={{ ...label, fontSize: 9 }}>Artwork</span>
          <div style={cols}>
            <button
              onClick={() => artwork.onStep(-1)}
              disabled={artwork.index <= 0}
              style={{ ...iconButton(false, artwork.index <= 0), width: "100%" }}
              title="Previous artwork"
            >
              ◀
            </button>
            <button
              onClick={() => artwork.onStep(1)}
              disabled={artwork.index >= artwork.count - 1}
              style={{ ...iconButton(false, artwork.index >= artwork.count - 1), width: "100%" }}
              title="Next artwork"
            >
              ▶
            </button>
          </div>
        </>
      )}

      {student && (
        <>
          <Rule />
          <span style={{ ...label, fontSize: 9 }}>Student</span>
          <div style={cols}>
            <button
              onClick={() => student.onStep(-1)}
              disabled={!student.canPrev}
              style={{ ...iconButton(false, !student.canPrev), width: "100%" }}
              title="Previous student with work"
            >
              ◀
            </button>
            <button
              onClick={() => student.onStep(1)}
              disabled={!student.canNext}
              style={{ ...iconButton(false, !student.canNext), width: "100%" }}
              title="Next student with work"
            >
              ▶
            </button>
          </div>
        </>
      )}

      {groups && (
        <>
          <Rule />
          <span style={{ ...label, fontSize: 9 }}>Compare</span>
          <div style={cols}>
            <button
              onClick={groups.onFlip}
              style={{ ...iconButton(groups.onReference), width: "100%" }}
              title={
                groups.onReference
                  ? "Back to this assignment  \\"
                  : `Flip to ${groups.other}  \\`
              }
              aria-pressed={groups.onReference}
            >
              ⇄
            </button>
            <button
              onClick={groups.onSideBySide}
              style={{ ...iconButton(groups.sideBySide), width: "100%" }}
              title={groups.sideBySide ? "Close side by side" : `Side by side with ${groups.other}`}
              aria-pressed={groups.sideBySide}
            >
              ◫
            </button>
          </div>
        </>
      )}
      </div>
    </div>
  );
}

/** Horizontal rule for the rail; Divider is the vertical one for the bars. */
function Rule() {
  return <div style={{ width: "80%", height: 1, background: "rgba(255,255,255,0.08)", flexShrink: 0 }} />;
}

function Divider() {
  const s: CSSProperties = {
    width: 1,
    height: 20,
    background: "rgba(255,255,255,0.08)",
    flexShrink: 0,
  };
  return <div style={s} />;
}
