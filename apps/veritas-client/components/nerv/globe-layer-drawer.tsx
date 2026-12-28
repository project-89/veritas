'use client';

import type { GlobeLayerDefinition, GlobeLayerGeometryKind } from '@veritas/shared/types';
import { useState } from 'react';
import {
  formatLayerFreshness,
  resolveLayerBudget,
} from '../../lib/globe-layer-registry';

export interface GlobeLayerDrawerProps {
  layers: readonly GlobeLayerDefinition[];
  onToggleLayer: (layerId: string) => void;
  fpsInfo?: { fps: number; scale: number };
}

const KIND_BADGE: Record<GlobeLayerGeometryKind, string> = {
  points: 'PTS',
  polylines: 'LINE',
  polygons: 'POLY',
  'heat-cells': 'HEAT',
};

export function GlobeLayerDrawer({ layers, onToggleLayer, fpsInfo }: GlobeLayerDrawerProps) {
  const [isOpen, setIsOpen] = useState(false);

  const activeCount = layers.filter(
    (layer) => layer.enabled && layer.capability.status === 'available',
  ).length;
  const isShedding = fpsInfo !== undefined && fpsInfo.scale < 1;

  return (
    <div className="absolute bottom-3 left-3 z-20 flex flex-col items-start gap-2">
      {isOpen && (
        <div
          data-testid="globe-layer-drawer"
          className="w-[290px] max-h-[60vh] overflow-y-auto rounded-sm border border-nerv-border bg-nerv-bg-panel/95 backdrop-blur-sm divide-y divide-nerv-border"
        >
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-[11px] font-mono uppercase tracking-widest text-nerv-text-secondary">
              Overlay Layers
            </span>
            {isShedding && fpsInfo && (
              <span className="px-1.5 py-0.5 rounded-sm bg-nerv-amber/15 border border-nerv-amber/40 text-[9px] font-mono uppercase tracking-wider text-nerv-amber tabular-nums">
                {fpsInfo.fps} FPS · {Math.round(fpsInfo.scale * 100)}%
              </span>
            )}
          </div>

          {layers.length === 0 ? (
            <div className="px-3 py-4 text-[11px] font-mono text-nerv-text-muted">
              No overlay layers registered.
            </div>
          ) : (
            layers.map((layer) => {
              const status = layer.capability.status;
              const isUnavailable = status === 'unavailable';
              const isLoading = status === 'loading';
              const isError = status === 'error';
              const isDisabled = isLoading || isUnavailable;
              const count =
                layer.itemCount ??
                layer.points?.length ??
                layer.polylines?.length ??
                layer.polygons?.length ??
                layer.heatCells?.length ??
                0;
              const budget = resolveLayerBudget(layer.kind, layer.budget, fpsInfo?.scale ?? 1);
              const freshness = formatLayerFreshness(layer.updatedAt);

              return (
                <div key={layer.id} className="p-2.5 space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <span
                          className="inline-block h-2 w-2 rounded-full shrink-0"
                          style={{
                            background: layer.accentColor,
                            opacity: layer.enabled && status === 'available' ? 1 : 0.35,
                          }}
                        />
                        <span className="text-[11px] font-mono font-semibold text-nerv-text truncate">
                          {layer.name}
                        </span>
                        <span className="px-1 py-0.5 rounded-sm border border-nerv-border text-[9px] font-mono uppercase tracking-wider text-nerv-text-muted shrink-0">
                          {KIND_BADGE[layer.kind]}
                        </span>
                      </div>
                      {layer.capability.source && (
                        <div className="text-[10px] font-mono text-nerv-text-muted truncate">
                          {layer.capability.source}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={isDisabled}
                      aria-pressed={status === 'available' ? layer.enabled : false}
                      onClick={() => onToggleLayer(layer.id)}
                      className={`shrink-0 rounded-sm border px-2 py-0.5 text-[10px] font-mono uppercase tracking-wider transition-colors ${
                        isError
                          ? 'border-nerv-amber/60 bg-nerv-amber/10 text-nerv-amber hover:bg-nerv-amber/20'
                          : isDisabled
                            ? 'border-nerv-border/40 bg-nerv-bg/40 text-nerv-text-muted/60 cursor-not-allowed'
                            : layer.enabled
                              ? 'border-nerv-orange/60 bg-nerv-orange/15 text-nerv-orange'
                              : 'border-nerv-border text-nerv-text-muted hover:text-nerv-text'
                      }`}
                    >
                      {isLoading
                        ? '...'
                        : isError
                          ? 'RETRY'
                          : isUnavailable
                            ? 'OFF'
                            : layer.enabled
                              ? 'ON'
                              : 'OFF'}
                    </button>
                  </div>

                  <div className="flex items-center justify-between text-[10px] font-mono text-nerv-text-muted tabular-nums">
                    <span>
                      {status === 'available' && layer.enabled
                        ? layer.loading && count === 0
                          ? 'Loading...'
                          : layer.capped
                            ? `${count}+ items`
                            : `${count} items`
                        : status.toUpperCase()}
                    </span>
                    <span className="flex items-center gap-2">
                      <span>cap {budget.maxObjects}</span>
                      <span>{freshness}</span>
                    </span>
                  </div>

                  {layer.enabled && status === 'available' && layer.legend && layer.legend.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      {layer.legend.map((swatch) => (
                        <span
                          key={swatch.label}
                          className="flex items-center gap-1 text-[9px] font-mono uppercase tracking-wider text-nerv-text-muted"
                        >
                          <span
                            className="inline-block h-1.5 w-1.5 rounded-full"
                            style={{ background: swatch.color }}
                          />
                          {swatch.label}
                        </span>
                      ))}
                    </div>
                  )}

                  {isUnavailable && (
                    <div className="rounded-sm border border-nerv-border/60 bg-nerv-bg/70 px-2 py-1 text-[10px] font-mono text-nerv-text-muted space-y-0.5">
                      {layer.capability.missingEnv && layer.capability.missingEnv.length > 0 && (
                        <div className="text-nerv-amber">
                          MISSING ENV: {layer.capability.missingEnv.join(', ')}
                        </div>
                      )}
                      {layer.capability.pluginId && (
                        <div>PLUGIN: {layer.capability.pluginId}</div>
                      )}
                      {layer.capability.detail && (
                        <div className="leading-snug">{layer.capability.detail}</div>
                      )}
                    </div>
                  )}

                  {layer.error && (
                    <div className="rounded-sm border border-nerv-amber/40 bg-nerv-amber/10 px-2 py-1 text-[10px] font-mono text-nerv-amber leading-snug">
                      {layer.error}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((prev) => !prev)}
        className={`flex items-center gap-2 rounded-sm border px-2.5 py-1.5 text-[10px] font-mono uppercase tracking-widest transition-colors ${
          isOpen
            ? 'border-nerv-orange/60 bg-nerv-bg-panel/95 text-nerv-orange'
            : 'border-nerv-border bg-nerv-bg-panel/90 text-nerv-text hover:border-nerv-orange/40'
        }`}
      >
        <span>LAYERS</span>
        <span className="tabular-nums text-nerv-text-muted">
          {activeCount}/{layers.length}
        </span>
      </button>
    </div>
  );
}
