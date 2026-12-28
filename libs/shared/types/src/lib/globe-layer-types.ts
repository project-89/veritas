export type GlobeLayerGeometryKind = 'points' | 'polylines' | 'polygons' | 'heat-cells';

export interface GlobePointObject {
  id: string;
  lat: number;
  lng: number;
  altitude?: number;
  color?: string;
  headingDeg?: number;
  size?: number;
  label?: string;
  data?: unknown;
}

export interface GlobePolylineObject {
  id: string;
  coordinates: ReadonlyArray<readonly [number, number]>;
  altitude?: number;
  color?: string;
  opacity?: number;
  label?: string;
  data?: unknown;
}

export interface GlobePolygonObject {
  id: string;
  ring: ReadonlyArray<readonly [number, number]>;
  altitude?: number;
  strokeColor?: string;
  fillColor?: string;
  fillOpacity?: number;
  label?: string;
  data?: unknown;
}

export interface GlobeHeatCellObject {
  id: string;
  lat: number;
  lng: number;
  cellDeg: number;
  intensity: number;
  altitude?: number;
  color?: string;
  label?: string;
  data?: unknown;
}

export interface GlobeLayerBudget {
  maxObjects: number;
  maxVertices?: number;
  minFps?: number;
}

export interface GlobeLayerCapabilityGate {
  status: 'loading' | 'available' | 'unavailable' | 'error';
  source?: string;
  missingEnv?: string[];
  pluginId?: string;
  detail?: string;
}

export interface GlobeObjectSelection<TData = unknown> {
  layerId: string;
  layerName: string;
  kind: GlobeLayerGeometryKind;
  objectId: string;
  label: string;
  lat: number;
  lng: number;
  accentColor: string;
  data: TData;
}

export interface GlobeObjectInspection {
  title: string;
  subtitle?: string;
  categoryLabel: string;
  accentColor: string;
  coordinates: { lat: number; lng: number };
  updatedAt?: number | null;
  notice?: string | null;
  fields: ReadonlyArray<{ label: string; value: string }>;
}

export interface GlobeLayerDefinition<TData = unknown> {
  id: string;
  name: string;
  shortLabel?: string;
  description?: string;
  kind: GlobeLayerGeometryKind;
  accentColor: string;
  enabled: boolean;
  loading?: boolean;
  capped?: boolean;
  error?: string | null;
  updatedAt?: number | null;
  legend?: ReadonlyArray<{ label: string; color: string }>;
  budget?: Partial<GlobeLayerBudget>;
  capability: GlobeLayerCapabilityGate;
  points?: ReadonlyArray<GlobePointObject>;
  polylines?: ReadonlyArray<GlobePolylineObject>;
  polygons?: ReadonlyArray<GlobePolygonObject>;
  heatCells?: ReadonlyArray<GlobeHeatCellObject>;
  itemCount?: number;
  formatInspection?: (selection: GlobeObjectSelection<TData>) => GlobeObjectInspection;
}
