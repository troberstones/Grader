"use client";

import type { SessionApi } from "../useSession";
import { badge, C, label, textButton } from "../styles";

/**
 * Who is connected, who is driving, and how far away they are.
 *
 * Master governs transport only — a follower drawing on the projector is a
 * first-class author, so the controls here never gate annotation.
 */
export function Presence({
  session,
  part = "all",
}: {
  session: SessionApi;
  /**
   * Lets a cramped row keep part of this and put the rest in a menu:
   * "status" is the dot and badge, "controls" the buttons and Follow view,
   * "stats" the peer count and latency.
   */
  part?: "all" | "status" | "controls" | "stats";
}) {
  const { role, isMaster, peers, masterName, connected, rttMs } = session;
  const status = part === "all" || part === "status";
  const controls = part === "all" || part === "controls";
  const stats = part === "all" || part === "stats";

  // One row, always. It sits in rows that clip rather than grow, so wrapping
  // here stacks the buttons into a column that the row then cuts off.
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, whiteSpace: "nowrap" }}>
      {status && (
        <span
          title={connected ? "Connected to the review channel" : "Disconnected — reconnecting"}
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            background: connected ? C.good : C.danger,
            flexShrink: 0,
          }}
        />
      )}

      {status &&
        (isMaster ? (
          <span style={badge(C.primary)}>Master</span>
        ) : role === "free" ? (
          <span style={badge(C.high, C.text)}>Browsing alone</span>
        ) : (
          <span style={badge(C.high, C.muted)}>
            {masterName ? `Following ${masterName}` : "Following"}
          </span>
        ))}

      {controls &&
        (isMaster ? (
          <button onClick={session.release} style={textButton()} title="Give up control  M">
            Release
          </button>
        ) : (
          <button onClick={session.claim} style={textButton()} title="Take control  M">
            Take control
          </button>
        ))}

      {controls && role === "follower" && !isMaster && (
        <button onClick={session.breakAway} style={textButton()} title="Browse independently">
          Break away
        </button>
      )}
      {controls && role === "free" && (
        <button onClick={session.rejoin} style={textButton()} title="Snap back to the master">
          Rejoin
        </button>
      )}

      {controls && (
        <label
          style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer" }}
          title="Also mirror the master's zoom and pan"
        >
          <input
            type="checkbox"
            checked={session.followView}
            onChange={(e) => session.setFollowView(e.target.checked)}
            style={{ accentColor: C.primary }}
          />
          <span style={label}>Follow view</span>
        </label>
      )}

      {/* Always drawn, at a fixed width: these used to appear only while
          another machine was connected, and coming and going they shoved the
          whole top row sideways. */}
      {stats && (
        <span
          style={{ ...label, color: C.faint, display: "inline-block", minWidth: "8ch", textAlign: "right", opacity: peers.length ? 1 : 0.5 }}
          title={peers.length ? peers.map((p) => p.name).join(", ") : "No other machines connected"}
        >
          {peers.length ? `${peers.length} other${peers.length === 1 ? "" : "s"}` : "0 others"}
        </span>
      )}
      {stats && (
        <span
          style={{ ...label, color: C.faint, display: "inline-block", minWidth: "6ch", textAlign: "right", opacity: rttMs !== null ? 1 : 0.5 }}
          title="Round-trip latency"
        >
          {rttMs !== null ? `${rttMs} ms` : "— ms"}
        </span>
      )}
    </div>
  );
}
