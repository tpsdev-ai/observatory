import { useState } from "preact/hooks";
import { tacticalAudio } from "../state/audio.js";
import { formatRelativeTime } from "../state/store.js";
import type { Agent, PresenceActivity } from "../state/types.js";

interface SectorDef {
  readonly id: PresenceActivity | "offline";
  readonly label: string;
  readonly angleDeg: number;
  readonly color: string;
}

const SECTORS: readonly SectorDef[] = [
  { id: "coding", label: "SEC-01 // CODING", angleDeg: -90, color: "#2ee68a" },
  { id: "reviewing", label: "SEC-02 // REVIEW", angleDeg: -30, color: "#22d3ee" },
  { id: "planning", label: "SEC-03 // PLAN", angleDeg: 30, color: "#bfefff" },
  { id: "debugging", label: "SEC-04 // DEBUG", angleDeg: 90, color: "#f5a623" },
  { id: "idle", label: "SEC-05 // IDLE", angleDeg: 150, color: "#90b2c7" },
  { id: "offline", label: "SEC-06 // STALE/OFF", angleDeg: 210, color: "#ff455e" },
];

const CX = 260;
const CY = 210;

interface PlottedNode {
  readonly agent: Agent;
  readonly x: number;
  readonly y: number;
  readonly color: string;
  readonly sectorLabel: string;
  readonly isActive: boolean;
  readonly isStale: boolean;
}

function resolveSectorId(agent: Agent): SectorDef["id"] {
  const status = agent.presence?.status ?? "offline";
  if (status === "stale" || status === "offline") return "offline";
  if (status === "idle") return "idle";
  return agent.presence?.activity ?? "idle";
}

function plotAgents(roster: readonly Agent[]): PlottedNode[] {
  const groups = new Map<SectorDef["id"], Agent[]>();
  for (const s of SECTORS) groups.set(s.id, []);

  for (const agent of roster) {
    const sec = resolveSectorId(agent);
    groups.get(sec)?.push(agent);
  }

  const nodes: PlottedNode[] = [];
  for (const sector of SECTORS) {
    const members = groups.get(sector.id) ?? [];
    const count = members.length;
    for (let i = 0; i < count; i++) {
      const agent = members[i];
      if (!agent) continue;
      // Distribute nodes cleanly across concentric bands with alternating angles so labels never collide.
      const band = i % 3;
      const col = Math.floor(i / 3);
      const bandRadius = band === 0 ? 70 : band === 1 ? 114 : 150;
      const offsetSteps = count <= 1 ? 0 : band === 0 ? -10 : band === 1 ? 13 : -14;
      const spread = count <= 3 ? offsetSteps : offsetSteps + (col - 0.5) * 18;
      const rad = ((sector.angleDeg + spread) * Math.PI) / 180;
      const x = CX + Math.cos(rad) * bandRadius;
      const y = CY + Math.sin(rad) * bandRadius;
      const status = agent.presence?.status ?? "offline";
      const color =
        status === "active"
          ? "#2ee68a"
          : status === "idle"
            ? "#f5a623"
            : status === "stale"
              ? "#ff455e"
              : "#5a7a8f";

      nodes.push({
        agent,
        x,
        y,
        color,
        sectorLabel: sector.label,
        isActive: status === "active",
        isStale: status === "stale",
      });
    }
  }
  return nodes;
}

export function TacticalSectorMap({
  roster,
  onSelectAgent,
}: {
  readonly roster: readonly Agent[];
  readonly onSelectAgent: (agentId: string) => void;
}) {
  const [lockedId, setLockedId] = useState<string | null>(null);
  const nodes = plotAgents(roster);
  const locked = nodes.find((n) => n.agent.id === lockedId) ?? nodes[0] ?? null;

  return (
    <div class="radar-wrap">
      <svg
        viewBox="0 0 520 420"
        class="radar-svg"
        role="img"
        aria-label="Live tactical sector map of active principals and agents"
      >
        <defs>
          <radialGradient id="sweepGrad" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#22d3ee" stop-opacity="0.16" />
            <stop offset="100%" stop-color="#22d3ee" stop-opacity="0" />
          </radialGradient>
        </defs>

        {/* Concentric range rings */}
        {[46, 94, 142, 174].map((r) => (
          <circle
            key={r}
            cx={CX}
            cy={CY}
            r={r}
            fill="none"
            stroke="rgba(125, 185, 215, 0.16)"
            stroke-dasharray={r === 174 ? "3 5" : undefined}
          />
        ))}

        {/* 6 sector boundary spokes */}
        {SECTORS.map((sec) => {
          const boundaryRad = ((sec.angleDeg - 30) * Math.PI) / 180;
          const x2 = CX + Math.cos(boundaryRad) * 176;
          const y2 = CY + Math.sin(boundaryRad) * 176;
          const labelRad = (sec.angleDeg * Math.PI) / 180;
          const lx = CX + Math.cos(labelRad) * 194;
          const ly = CY + Math.sin(labelRad) * 192;
          return (
            <g key={sec.id}>
              <line
                x1={CX}
                y1={CY}
                x2={x2}
                y2={y2}
                stroke="rgba(125, 185, 215, 0.14)"
                stroke-width="1"
              />
              <text
                x={lx}
                y={ly}
                text-anchor="middle"
                dominant-baseline="middle"
                fill="rgba(144, 178, 199, 0.72)"
                font-family="monospace"
                font-size="9"
                letter-spacing="1.2"
              >
                {sec.label}
              </text>
            </g>
          );
        })}

        {/* Rotating radar sweep beam */}
        <g class="radar-sweep">
          <path
            d={`M ${CX} ${CY} L ${CX} ${CY - 172} A 172 172 0 0 1 ${CX + 86} ${CY - 149} Z`}
            fill="url(#sweepGrad)"
          />
          <line
            x1={CX}
            y1={CY}
            x2={CX}
            y2={CY - 172}
            stroke="rgba(34, 211, 238, 0.45)"
            stroke-width="1"
          />
        </g>

        {/* Center hub core */}
        <circle
          cx={CX}
          cy={CY}
          r="14"
          fill="rgba(5, 11, 19, 0.95)"
          stroke="#22d3ee"
          stroke-width="1.2"
        />
        <text
          x={CX}
          y={CY + 1}
          text-anchor="middle"
          dominant-baseline="middle"
          fill="#22d3ee"
          font-family="monospace"
          font-size="8"
          font-weight="700"
        >
          HUB
        </text>

        {/* Target lock reticle */}
        {locked && (
          <g pointer-events="none">
            <line
              x1={CX}
              y1={CY}
              x2={locked.x}
              y2={locked.y}
              stroke="rgba(34, 211, 238, 0.35)"
              stroke-dasharray="3 4"
            />
            <circle
              cx={locked.x}
              cy={locked.y}
              r="18"
              fill="none"
              stroke="#22d3ee"
              stroke-width="1"
              stroke-dasharray="5 3"
            />
          </g>
        )}

        {/* Principal nodes (Diamond = human, Hexagon = agent) */}
        {nodes.map((node) => {
          const isHuman = node.agent.kind === "human";
          const shapePoints = isHuman
            ? `${node.x},${node.y - 9} ${node.x + 9},${node.y} ${node.x},${node.y + 9} ${node.x - 9},${node.y}`
            : `${node.x - 5},${node.y - 8} ${node.x + 5},${node.y - 8} ${node.x + 9},${node.y} ${node.x + 5},${node.y + 8} ${node.x - 5},${node.y + 8} ${node.x - 9},${node.y}`;
          return (
            <a
              key={node.agent.id}
              href={`#principal-${encodeURIComponent(node.agent.id)}`}
              class="radar-node"
              aria-label={`Inspect principal ${node.agent.displayName}`}
              onMouseEnter={() => {
                setLockedId(node.agent.id);
                tacticalAudio.play("lock");
              }}
              onFocus={() => setLockedId(node.agent.id)}
              onClick={(ev) => {
                ev.preventDefault();
                onSelectAgent(node.agent.id);
              }}
            >
              {node.isActive && (
                <circle
                  cx={node.x}
                  cy={node.y}
                  r="13"
                  fill="none"
                  stroke={node.color}
                  stroke-opacity="0.38"
                  stroke-width="1"
                />
              )}
              <polygon
                class="node-core"
                points={shapePoints}
                fill="rgba(7, 13, 24, 0.94)"
                stroke={node.color}
                stroke-width={node.isStale ? "1.6" : "1.4"}
                stroke-dasharray={node.isStale ? "2 2" : undefined}
              />
              <circle cx={node.x} cy={node.y} r="2.5" fill={node.color} />
              <text
                x={node.x}
                y={node.y + 19}
                text-anchor="middle"
                fill="#e7f3f9"
                font-family="monospace"
                font-size="9.5"
              >
                {node.agent.id}
              </text>
            </a>
          );
        })}
      </svg>

      <div class="radar-readout" data-testid="radar-readout">
        {locked ? (
          <>
            <span>
              LOCK {"//"} <strong>{locked.agent.displayName}</strong> (
              {locked.agent.kind.toUpperCase()}){" · "}
              {(locked.agent.presence?.status ?? "offline").toUpperCase()} /{" "}
              {(locked.agent.presence?.activity ?? "idle").toUpperCase()}
            </span>
            <span>
              TASK: <strong>{locked.agent.presence?.currentTask ?? "STANDBY"}</strong>
              {" · "}BEAT: {formatRelativeTime(locked.agent.presence?.lastHeartbeatAt)}
            </span>
          </>
        ) : (
          <span>NO PRINCIPALS DETECTED ON TELEMETRY GRID</span>
        )}
      </div>
    </div>
  );
}
