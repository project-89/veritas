'use client';

import type { VesselRecord } from '../../lib/api';
import { hasValidCourse, hasValidSpeed, VESSEL_COLORS } from '../../lib/vessel-globe-math';

export interface VesselDetailFlyoutProps {
  vessel: VesselRecord | null;
  outsideCap?: boolean;
  onClose: () => void;
}

const CLASS_LABEL: Record<VesselRecord['shipClass'], string> = {
  cargo: 'CARGO',
  tanker: 'TANKER',
  other: 'VESSEL',
};

export function formatRelativeFreshness(updatedAt: number, nowMs = Date.now()): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return 'Unavailable';
  const diffSec = Math.max(0, Math.floor((nowMs - updatedAt) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function formatUtcTimestamp(updatedAt: number): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return 'Unavailable';
  const d = new Date(updatedAt);
  if (!Number.isFinite(d.getTime())) return 'Unavailable';
  return `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

export function formatCourse(cog: number | undefined): string {
  if (!hasValidCourse(cog)) return 'Unavailable';
  const rounded = Math.round(cog * 10) / 10;
  const normalized = rounded >= 360 ? 0 : rounded;
  return `${normalized.toFixed(1)}\u00B0`;
}

export function VesselDetailFlyout({ vessel, outsideCap = false, onClose }: VesselDetailFlyoutProps) {
  if (!vessel) return null;

  const trimmedName = vessel.name.trim();
  const displayName =
    trimmedName.length > 0 && trimmedName !== String(vessel.mmsi)
      ? trimmedName
      : `MMSI ${vessel.mmsi}`;
  const accent = VESSEL_COLORS[vessel.shipClass] ?? VESSEL_COLORS.other;
  const destination = vessel.destination?.trim() || 'Not reported';

  return (
    <div className="w-[320px] shrink-0 bg-nerv-bg-panel border-l border-nerv-border flex flex-col overflow-y-auto animate-in slide-in-from-right duration-200">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2.5 border-b border-nerv-border">
        <span className="text-[12px] font-mono uppercase tracking-widest text-nerv-text-secondary">
          Vessel Detail
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close vessel detail"
          className="w-6 h-6 flex items-center justify-center text-nerv-text-muted hover:text-nerv-text transition-colors rounded-sm hover:bg-nerv-bg-elevated"
        >
          <span className="text-sm font-mono">{'\u00D7'}</span>
        </button>
      </div>

      {/* Content */}
      <div className="flex-1 p-3 space-y-4">
        {/* Title */}
        <h2 className="text-sm font-mono font-bold text-nerv-text leading-tight">{displayName}</h2>

        {outsideCap && (
          <div className="px-2.5 py-1.5 bg-nerv-amber/10 border border-nerv-amber/30 rounded-sm text-[11px] font-mono text-nerv-amber">
            Outside newest 500 cap — showing last-known position
          </div>
        )}

        {/* Badges */}
        <div className="flex items-center gap-2 flex-wrap">
          <span
            className="px-2 py-0.5 rounded-sm text-[11px] font-mono uppercase tracking-wider"
            style={{
              background: `${accent}20`,
              color: accent,
              border: `1px solid ${accent}40`,
            }}
          >
            {CLASS_LABEL[vessel.shipClass] ?? CLASS_LABEL.other}
          </span>
          <span className="px-2 py-0.5 rounded-sm text-[11px] font-mono uppercase tracking-wider bg-nerv-bg border border-nerv-border text-nerv-text-secondary tabular-nums">
            MMSI {vessel.mmsi}
          </span>
        </div>

        {/* Position */}
        <div className="bg-nerv-bg border border-nerv-border rounded-sm p-2.5">
          <div className="text-[11px] font-mono uppercase tracking-widest text-nerv-text-muted mb-1.5">
            Position
          </div>
          <div className="text-[13px] font-mono text-nerv-text tabular-nums">
            {vessel.lat.toFixed(4)}, {vessel.lng.toFixed(4)}
          </div>
        </div>

        {/* Telemetry */}
        <div className="bg-nerv-bg border border-nerv-border rounded-sm divide-y divide-nerv-border">
          <div className="flex items-center justify-between px-2.5 py-1.5">
            <span className="text-[11px] font-mono uppercase tracking-wider text-nerv-text-muted">
              Speed (SOG)
            </span>
            <span className="text-[12px] font-mono text-nerv-text-secondary tabular-nums">
              {hasValidSpeed(vessel.sog) ? `${vessel.sog.toFixed(1)} kn` : 'Unavailable'}
            </span>
          </div>
          <div className="flex items-center justify-between px-2.5 py-1.5">
            <span className="text-[11px] font-mono uppercase tracking-wider text-nerv-text-muted">
              Course (COG)
            </span>
            <span className="text-[12px] font-mono text-nerv-text-secondary tabular-nums">
              {formatCourse(vessel.cog)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
            <span className="text-[11px] font-mono uppercase tracking-wider text-nerv-text-muted shrink-0">
              Destination
            </span>
            <span className="text-[12px] font-mono text-nerv-text-secondary text-right truncate">
              {destination}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
            <span className="text-[11px] font-mono uppercase tracking-wider text-nerv-text-muted shrink-0">
              Updated
            </span>
            <div className="text-right">
              <div className="text-[12px] font-mono text-nerv-text-secondary tabular-nums">
                {formatRelativeFreshness(vessel.updatedAt)}
              </div>
              <div className="text-[10px] font-mono text-nerv-text-muted tabular-nums">
                {formatUtcTimestamp(vessel.updatedAt)}
              </div>
            </div>
          </div>
        </div>

        {/* Provenance */}
        <div className="bg-nerv-bg border border-nerv-border rounded-sm p-2.5 space-y-1">
          <div className="text-[11px] font-mono uppercase tracking-widest text-nerv-text-muted">
            Provenance
          </div>
          <div className="text-[12px] font-mono text-nerv-text-secondary">
            AISStream · Chokepoint commercial traffic
          </div>
          <div className="text-[10px] font-mono text-nerv-text-muted leading-snug">
            Continuous AIS position telemetry, distinct from discrete GlobalEvent records.
          </div>
        </div>
      </div>
    </div>
  );
}
