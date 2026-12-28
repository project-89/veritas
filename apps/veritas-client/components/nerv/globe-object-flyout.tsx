'use client';

import type { GlobeObjectInspection } from '@veritas/shared/types';
import Link from 'next/link';
import { formatLayerFreshness } from '../../lib/globe-layer-registry';
import { formatUtcTimestamp } from './vessel-detail-flyout';

export interface GlobeObjectFlyoutProps {
  inspection: GlobeObjectInspection | null;
  onClose: () => void;
}

export function GlobeObjectFlyout({ inspection, onClose }: GlobeObjectFlyoutProps) {
  if (!inspection) return null;

  return (
    <div className="w-[320px] shrink-0 bg-nerv-bg-panel border-l border-nerv-border flex flex-col overflow-y-auto animate-in slide-in-from-right duration-200">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2.5 border-b border-nerv-border">
        <span className="text-[12px] font-mono uppercase tracking-widest text-nerv-text-secondary">
          Overlay Object
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close overlay object detail"
          className="w-6 h-6 flex items-center justify-center text-nerv-text-muted hover:text-nerv-text transition-colors rounded-sm hover:bg-nerv-bg-elevated"
        >
          <span className="text-sm font-mono">{'\u00D7'}</span>
        </button>
      </div>

      {/* Content */}
      <div className="flex-1 p-3 space-y-4">
        <div className="space-y-1">
          <h2 className="text-sm font-mono font-bold text-nerv-text leading-tight">
            {inspection.title}
          </h2>
          {inspection.subtitle && (
            <div className="text-[11px] font-mono text-nerv-text-muted">{inspection.subtitle}</div>
          )}
        </div>

        {inspection.notice && (
          <div className="px-2.5 py-1.5 bg-nerv-amber/10 border border-nerv-amber/30 rounded-sm text-[11px] font-mono text-nerv-amber">
            {inspection.notice}
          </div>
        )}

        <div className="flex items-center gap-2 flex-wrap">
          <span
            className="px-2 py-0.5 rounded-sm text-[11px] font-mono uppercase tracking-wider"
            style={{
              background: `${inspection.accentColor}20`,
              color: inspection.accentColor,
              border: `1px solid ${inspection.accentColor}40`,
            }}
          >
            {inspection.categoryLabel}
          </span>
          {inspection.updatedAt ? (
            <span className="px-2 py-0.5 rounded-sm text-[11px] font-mono uppercase tracking-wider bg-nerv-bg border border-nerv-border text-nerv-text-secondary tabular-nums">
              {formatLayerFreshness(inspection.updatedAt)}
            </span>
          ) : null}
        </div>

        <div className="bg-nerv-bg border border-nerv-border rounded-sm p-2.5">
          <div className="text-[11px] font-mono uppercase tracking-widest text-nerv-text-muted mb-1.5">
            Coordinates
          </div>
          <div className="text-[13px] font-mono text-nerv-text tabular-nums">
            {inspection.coordinates.lat.toFixed(4)}, {inspection.coordinates.lng.toFixed(4)}
          </div>
          {inspection.updatedAt ? (
            <div className="text-[10px] font-mono text-nerv-text-muted mt-0.5 tabular-nums">
              {formatUtcTimestamp(inspection.updatedAt)}
            </div>
          ) : null}
        </div>

        {inspection.fields.length > 0 && (
          <div className="bg-nerv-bg border border-nerv-border rounded-sm divide-y divide-nerv-border">
            {inspection.fields.map((field) => (
              <div key={field.label} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                <span className="text-[11px] font-mono uppercase tracking-wider text-nerv-text-muted shrink-0">
                  {field.label}
                </span>
                <span className="text-[12px] font-mono text-nerv-text-secondary text-right truncate">
                  {field.value}
                </span>
              </div>
            ))}
          </div>
        )}

        <Link
          href={`/search?q=${encodeURIComponent(inspection.title)}`}
          className="flex items-center justify-center w-full px-4 py-2.5 bg-nerv-orange/15 border border-nerv-orange/30 rounded-sm text-[12px] font-mono uppercase tracking-widest text-nerv-orange hover:bg-nerv-orange/25 transition-colors"
        >
          Investigate This
        </Link>
      </div>
    </div>
  );
}
