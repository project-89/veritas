'use client';

import type {
  GlobeLayerDefinition,
  GlobeLayerGeometryKind,
  GlobeObjectSelection,
} from '@veritas/shared/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VesselRecord } from '../../lib/api';
import type { GlobalEvent } from '../../lib/global-event.types';
import { EVENT_COLORS } from '../../lib/global-event.types';
import {
  createFpsBudgetController,
  createMaritimeVesselsLayerDefinition,
  GLOBAL_MAX_OVERLAY_OBJECTS,
  normalizeHeatCellLayerObjects,
  normalizePointLayerObjects,
  normalizePolygonLayerObjects,
  normalizePolylineLayerObjects,
  pickNearestFrontFacingObject,
  type ProjectedObjectCandidate,
  resolveLayerBudget,
} from '../../lib/globe-layer-registry';
import {
  computeVesselMarkerScale,
  computeVesselOrientationBasis,
  VESSEL_PICK_RADIUS_PX,
} from '../../lib/vessel-globe-math';

export interface EventGlobeProps {
  events: GlobalEvent[];
  onEventClick?: (event: GlobalEvent) => void;
  layers?: readonly GlobeLayerDefinition[];
  onObjectClick?: (selection: GlobeObjectSelection) => void;
  onFpsBudgetChange?: (info: { fps: number; scale: number }) => void;
  vessels?: VesselRecord[];
  onVesselClick?: (vessel: VesselRecord) => void;
  /** When set (a fresh object), the globe rotates to bring this point to front. */
  focusLocation?: { lat: number; lng: number } | null;
}

const SEVERITY_SIZE: Record<string, number> = { critical: 1.5, high: 1.0, medium: 0.7, low: 0.4 };
const NERV_COLORS = { bgDeep: 0x0a0a0f, orange: 0xff6b2b };
const COUNTRIES_URL = '/geo/ne_110m_admin_0_countries.geojson';
const LABEL_HEIGHT = 34;
const LABEL_SPACING = 8;
const SIDE_WIDTH = 340;
const SIDE_MARGIN = 10;
const LABEL_TOP_MARGIN = 52;
const LABEL_MIN = 8; // labels shown when fully zoomed out (clusters carry the rest)
const LABEL_ZOOM_SPAN = 16; // additional labels earned as you zoom all the way in
const LABEL_ANCHOR_ALTITUDE = 0.007;
// A label only shows while its location is on the hemisphere facing the
// viewer: it appears once the pin is well onto the near face and leaves before
// it reaches the limb. Both thresholds stay positive (front-facing only); the
// gap between them is hysteresis so a pin near the edge doesn't strobe.
const LABEL_ENTER_DOT = 0.26;
const LABEL_EXIT_DOT = 0.12;
const LABEL_OFFSCREEN_MARGIN = 40;
const LABEL_FADE_MS = 300; // label box fade in / out duration
const LABEL_DOT_FADE_MS = 130; // pin dots snap fast so back-facing ones don't linger/show through
// While the globe is actively being dragged, the docked label boxes + leader
// lines whip around; hide them during interaction and settle them back after.
const LABEL_INTERACTION_SETTLE_MS = 280;
const LEADER_STUB_MIN = 16; // min horizontal run off the label / into the pin
const CLUSTER_PX = 48; // events within this screen distance merge into one density badge
const CLUSTER_MIN = 2; // show a count badge once a cluster holds at least this many events

type LabelOverlayNode = {
  wrapper: HTMLDivElement;
  inner: HTMLDivElement;
  text: HTMLDivElement;
  path: SVGPathElement;
  dot: SVGCircleElement;
};

type LabelSide = 'left' | 'right';
type ActiveLabel = {
  side: LabelSide;
  slot: number;
  phase: 'in' | 'out';
  sx: number;
  sy: number;
  color: string;
  outSince: number;
};

interface GlobePointData {
  lat: number;
  lng: number;
  color: string;
  size: number;
  eventId: string;
  title: string;
}

export function EventGlobe({
  events,
  onEventClick,
  layers,
  onObjectClick,
  onFpsBudgetChange,
  vessels,
  onVesselClick,
  focusLocation,
}: EventGlobeProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const globeRef = useRef<unknown>(null);
  const mouseDown = useRef(false);
  const lastInteractionAtRef = useRef(0);
  const autoRotate = useRef(true);
  const targetRotationX = useRef<number | null>(null);
  const targetRotationY = useRef<number | null>(null);
  const resumeSchedulerRef = useRef<((delayMs: number) => void) | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Refs for render-loop access (no React re-renders)
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const onClickRef = useRef(onEventClick);
  onClickRef.current = onEventClick;
  const effectiveLayers = useMemo<GlobeLayerDefinition[]>(() => {
    const out: GlobeLayerDefinition[] = layers ? [...layers] : [];
    if (vessels !== undefined && !out.some((l) => l.id === 'maritime-vessels')) {
      out.push(
        createMaritimeVesselsLayerDefinition({
          vessels,
          maritimeStatus: 'available',
          maritimeSource: 'AISStream',
          showVessels: true,
        }),
      );
    }
    return out;
  }, [layers, vessels]);

  const effectiveLayersRef = useRef<GlobeLayerDefinition[]>(effectiveLayers);
  effectiveLayersRef.current = effectiveLayers;
  const onObjectClickRef = useRef(onObjectClick);
  onObjectClickRef.current = onObjectClick;
  const onVesselClickRef = useRef(onVesselClick);
  onVesselClickRef.current = onVesselClick;
  const onFpsBudgetChangeRef = useRef(onFpsBudgetChange);
  onFpsBudgetChangeRef.current = onFpsBudgetChange;
  const layerManagerRef = useRef<{
    syncLayers: (list: readonly GlobeLayerDefinition[], fpsScale?: number) => void;
  } | null>(null);
  const overlayNodesRef = useRef<Record<string, LabelOverlayNode>>({});
  // Sticky placement: each label owns a fixed side + vertical slot from the
  // moment it appears until it fades out, so labels never reorder or jump sides
  // while the globe turns. Slot arrays are indexed by slot; value = eventId.
  const activeLabelsRef = useRef<Map<string, ActiveLabel>>(new Map());
  const leftSlotsRef = useRef<(string | null)[]>([]);
  const rightSlotsRef = useRef<(string | null)[]>([]);
  const interactingRef = useRef(false);
  // Pooled SVG nodes for density-cluster count badges (reused frame to frame).
  const badgeNodesRef = useRef<
    Array<{ g: SVGGElement; circle: SVGCircleElement; text: SVGTextElement }>
  >([]);
  const points = useMemo<GlobePointData[]>(
    () =>
      events.flatMap((ev) => {
        if (!Number.isFinite(ev.location?.lat) || !Number.isFinite(ev.location?.lng)) {
          return [];
        }
        // The globe only plots events whose location actually means something. Skip
        // global-scope events (e.g. crypto markets) that carry a placeholder
        // "Global" location at (20, 0) — they'd just pile up in one meaningless spot.
        if (ev.location.region === 'global' || ev.location.label === 'Global') {
          return [];
        }

        return [
          {
            lat: Math.max(-90, Math.min(90, ev.location.lat)),
            lng: ((((ev.location.lng + 180) % 360) + 360) % 360) - 180,
            color: EVENT_COLORS[ev.category] ?? '#ffffff',
            size: SEVERITY_SIZE[ev.severity] ?? 0.4,
            eventId: ev.id,
            title: ev.title,
          },
        ];
      }),
    [events],
  );
  const pointsRef = useRef<GlobePointData[]>(points);
  pointsRef.current = points;

  // Store Three.js objects for render loop
  const threeRef = useRef<{ camera: unknown; globe: unknown; Vector3: unknown } | null>(null);

  const initGlobe = useCallback(
    async (signal: AbortSignal): Promise<(() => void) | undefined> => {
      if (!containerRef.current || signal.aborted) return undefined;
      const disposers: Array<() => void> = [];
      let disposedAll = false;
      const runDisposers = () => {
        if (disposedAll) return;
        disposedAll = true;
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          try {
            disposers[i]?.();
          } catch {
            /* ignore cleanup errors */
          }
        }
      };
      try {
        const THREE = await import('three');
        const { default: ThreeGlobe } = await import('three-globe');
        const { OrbitControls } = await import('three/examples/jsm/controls/OrbitControls.js');
        if (signal.aborted || !containerRef.current) return undefined;

        let geoJsonFeatures: unknown[] = [];
        try {
          const geoRes = await fetch(COUNTRIES_URL, { signal });
          if (signal.aborted) return undefined;
          const geoJson = (await geoRes.json()) as { features?: unknown[] };
          if (Array.isArray(geoJson.features)) {
            geoJsonFeatures = geoJson.features;
          }
        } catch {
          if (signal.aborted) return undefined;
          /* cosmetic */
        }

        const container = containerRef.current;
        if (!container || signal.aborted) return undefined;

        let localFrameId = 0;
        let localDisposed = false;
        let localResumeTimeout: number | null = null;
        const scheduleAutoRotateResume = (delayMs: number) => {
          if (localDisposed || signal.aborted) return;
          if (localResumeTimeout !== null) {
            window.clearTimeout(localResumeTimeout);
          }
          localResumeTimeout = window.setTimeout(() => {
            localResumeTimeout = null;
            if (!localDisposed && !signal.aborted) {
              autoRotate.current = true;
            }
          }, delayMs);
        };

        const w = container.clientWidth;
        const h = container.clientHeight;

        const scene = new THREE.Scene();
        scene.background = null;
        const camera = new THREE.PerspectiveCamera(50, w / h, 0.1, 2000);
        camera.position.set(0, 0, 340);

        const renderer = new THREE.WebGLRenderer({
          antialias: true,
          alpha: true,
          powerPreference: 'high-performance',
        });
        disposers.push(() => {
          renderer.dispose();
          renderer.domElement.remove();
        });
        renderer.setSize(w, h);
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        container.insertBefore(renderer.domElement, container.firstChild);

        // Globe — register disposer immediately so configuration failures still clean up.
        const globe = new ThreeGlobe({ animateIn: true });
        disposers.push(() => {
          const globeInstance = globe as unknown as {
            pauseAnimation?: () => void;
            _destructor?: () => void;
          };
          globeInstance.pauseAnimation?.();
          globeInstance._destructor?.();
          if (threeRef.current?.globe === globe) {
            threeRef.current = null;
          }
          if (resumeSchedulerRef.current === scheduleAutoRotateResume) {
            resumeSchedulerRef.current = null;
          }
          if (globeRef.current === globe) {
            globeRef.current = null;
            for (const eventId of Object.keys(overlayNodesRef.current)) {
              removeOverlayNode(eventId);
            }
            for (const badge of badgeNodesRef.current) {
              badge.g.remove();
            }
            badgeNodesRef.current = [];
          }
        });
        globe
          .showGlobe(true)
          .showAtmosphere(true)
          .atmosphereColor('#FF6B2B')
          .atmosphereAltitude(0.18);
        const gMat = globe.globeMaterial() as InstanceType<typeof THREE.MeshPhongMaterial>;
        gMat.color.setHex(NERV_COLORS.bgDeep);
        gMat.transparent = true;
        gMat.opacity = 0.85;
        gMat.shininess = 0.4;

        if (geoJsonFeatures.length > 0) {
          globe
            .polygonsData(geoJsonFeatures as object[])
            .polygonCapColor(() => '#12122a')
            .polygonSideColor(() => '#1a1a3a')
            .polygonStrokeColor(() => '#2a2a55')
            .polygonAltitude(0.006);
        }

      globe
        .pointsData(pointsRef.current)
        .pointLat((d: unknown) => (d as GlobePointData).lat)
        .pointLng((d: unknown) => (d as GlobePointData).lng)
        .pointAltitude(0.007)
        .pointRadius((d: unknown) => 0.4 + (d as GlobePointData).size * 0.6)
        .pointColor((d: unknown) => (d as GlobePointData).color)
        .pointResolution(8)
        .pointsTransitionDuration(0);

      scene.add(globe);
      globeRef.current = globe;
      threeRef.current = { camera, globe, Vector3: THREE.Vector3 };
      resumeSchedulerRef.current = scheduleAutoRotateResume;

      // Declarative multi-layer overlay manager (shared geometry + cached materials disposed on cleanup)
      const pointDirectionalGeom = new THREE.ConeGeometry(0.65, 1.85, 3);
      pointDirectionalGeom.scale(1, 1, 0.45);
      const pointDotGeom = new THREE.OctahedronGeometry(0.6, 0);
      pointDotGeom.scale(1, 1, 0.45);

      const meshMaterials = new Map<string, InstanceType<typeof THREE.MeshBasicMaterial>>();
      const lineMaterials = new Map<string, InstanceType<typeof THREE.LineBasicMaterial>>();
      const getMeshMaterial = (color: string, opacity = 1, doubleSide = false) => {
        const key = `${color}|${opacity.toFixed(2)}|${doubleSide ? '2' : '1'}`;
        let mat = meshMaterials.get(key);
        if (!mat) {
          mat = new THREE.MeshBasicMaterial({
            color,
            transparent: opacity < 0.999,
            opacity,
            side: doubleSide ? THREE.DoubleSide : THREE.FrontSide,
          });
          meshMaterials.set(key, mat);
        }
        return mat;
      };
      const getLineMaterial = (color: string, opacity = 0.85) => {
        const key = `${color}|${opacity.toFixed(2)}`;
        let mat = lineMaterials.get(key);
        if (!mat) {
          mat = new THREE.LineBasicMaterial({
            color,
            transparent: opacity < 0.999,
            opacity,
          });
          lineMaterials.set(key, mat);
        }
        return mat;
      };

      interface ManagedLayerEntry {
        group: InstanceType<typeof THREE.Group>;
        disposables: Array<() => void>;
        kind: GlobeLayerGeometryKind;
      }
      const managedLayers = new Map<string, ManagedLayerEntry>();
      const clearManagedLayer = (entry: ManagedLayerEntry) => {
        for (const dispose of entry.disposables) {
          try {
            dispose();
          } catch {
            /* ignore disposal errors */
          }
        }
        entry.disposables.length = 0;
        entry.group.clear();
      };

      let lastPointScale = computeVesselMarkerScale(camera.position.length());
      let activeFpsScale = 1;
      const basisMatrix = new THREE.Matrix4();
      const rightVec = new THREE.Vector3();
      const forwardVec = new THREE.Vector3();
      const upVec = new THREE.Vector3();

      const syncLayers = (nextLayers: readonly GlobeLayerDefinition[], fpsScale = activeFpsScale) => {
        activeFpsScale = fpsScale;
        lastPointScale = computeVesselMarkerScale(camera.position.length());
        const activeIds = new Set<string>();
        let globalRemaining = GLOBAL_MAX_OVERLAY_OBJECTS;

        for (const layer of nextLayers) {
          activeIds.add(layer.id);
          let entry = managedLayers.get(layer.id);
          if (!entry) {
            const group = new THREE.Group();
            group.name = layer.id;
            globe.add(group);
            entry = { group, disposables: [], kind: layer.kind };
            managedLayers.set(layer.id, entry);
          } else {
            entry.kind = layer.kind;
            clearManagedLayer(entry);
          }

          if (!layer.enabled || layer.capability.status !== 'available' || globalRemaining <= 0) {
            continue;
          }

          const budget = resolveLayerBudget(layer.kind, layer.budget, fpsScale);
          const layerMaxObjects = Math.max(0, Math.min(budget.maxObjects, globalRemaining));
          if (layerMaxObjects <= 0) continue;

          if (layer.kind === 'points') {
            const { items } = normalizePointLayerObjects(
              layer.points ?? [],
              layerMaxObjects,
              layer.accentColor,
            );
            for (const item of items) {
              const geom = item.hasHeading ? pointDirectionalGeom : pointDotGeom;
              const mat = getMeshMaterial(item.color, 1, false);
              const mesh = new THREE.Mesh(geom, mat);
              const coords = globe.getCoords(item.lat, item.lng, item.altitude);
              mesh.position.set(coords.x, coords.y, coords.z);
              const basis = computeVesselOrientationBasis(item.lat, item.lng, item.headingDeg);
              rightVec.set(basis.right[0], basis.right[1], basis.right[2]);
              forwardVec.set(basis.forward[0], basis.forward[1], basis.forward[2]);
              upVec.set(basis.up[0], basis.up[1], basis.up[2]);
              basisMatrix.makeBasis(rightVec, forwardVec, upVec);
              mesh.quaternion.setFromRotationMatrix(basisMatrix);
              mesh.scale.setScalar(lastPointScale * item.size);
              const selection: GlobeObjectSelection = {
                layerId: layer.id,
                layerName: layer.name,
                kind: layer.kind,
                objectId: item.id,
                label: item.label,
                lat: item.lat,
                lng: item.lng,
                accentColor: item.color,
                data: item.data,
              };
              mesh.userData = {
                selection,
                baseSize: item.size,
                ...(layer.id === 'maritime-vessels' ? { vessel: item.data } : {}),
              };
              entry.group.add(mesh);
            }
            globalRemaining -= items.length;
          } else if (layer.kind === 'polylines') {
            const { items } = normalizePolylineLayerObjects(
              layer.polylines ?? [],
              layerMaxObjects,
              budget.maxVertices,
              layer.accentColor,
            );
            for (const item of items) {
              const positions = new Float32Array(item.coordinates.length * 3);
              for (let i = 0; i < item.coordinates.length; i += 1) {
                const coord = item.coordinates[i]!;
                const pt = globe.getCoords(coord[0], coord[1], item.altitude);
                positions[i * 3] = pt.x;
                positions[i * 3 + 1] = pt.y;
                positions[i * 3 + 2] = pt.z;
              }
              const geom = new THREE.BufferGeometry();
              geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
              entry.disposables.push(() => geom.dispose());
              const line = new THREE.Line(geom, getLineMaterial(item.color, item.opacity));
              const midPt = globe.getCoords(item.midLat, item.midLng, item.altitude);
              const selection: GlobeObjectSelection = {
                layerId: layer.id,
                layerName: layer.name,
                kind: layer.kind,
                objectId: item.id,
                label: item.label,
                lat: item.midLat,
                lng: item.midLng,
                accentColor: item.color,
                data: item.data,
              };
              line.userData = {
                selection,
                pickLocalPos: new THREE.Vector3(midPt.x, midPt.y, midPt.z),
              };
              entry.group.add(line);
            }
            globalRemaining -= items.length;
          } else if (layer.kind === 'polygons') {
            const { items } = normalizePolygonLayerObjects(
              layer.polygons ?? [],
              layerMaxObjects,
              budget.maxVertices,
              layer.accentColor,
            );
            for (const item of items) {
              const ringPositions = new Float32Array(item.ring.length * 3);
              const ringPts: Array<{ x: number; y: number; z: number }> = [];
              for (let i = 0; i < item.ring.length; i += 1) {
                const coord = item.ring[i]!;
                const pt = globe.getCoords(coord[0], coord[1], item.altitude);
                ringPts.push(pt);
                ringPositions[i * 3] = pt.x;
                ringPositions[i * 3 + 1] = pt.y;
                ringPositions[i * 3 + 2] = pt.z;
              }
              const outlineGeom = new THREE.BufferGeometry();
              outlineGeom.setAttribute('position', new THREE.BufferAttribute(ringPositions, 3));
              entry.disposables.push(() => outlineGeom.dispose());
              const outline = new THREE.LineLoop(
                outlineGeom,
                getLineMaterial(item.strokeColor, 0.9),
              );
              const centerPt = globe.getCoords(item.centerLat, item.centerLng, item.altitude);
              const selection: GlobeObjectSelection = {
                layerId: layer.id,
                layerName: layer.name,
                kind: layer.kind,
                objectId: item.id,
                label: item.label,
                lat: item.centerLat,
                lng: item.centerLng,
                accentColor: item.strokeColor,
                data: item.data,
              };
              outline.userData = {
                selection,
                pickLocalPos: new THREE.Vector3(centerPt.x, centerPt.y, centerPt.z),
              };
              entry.group.add(outline);

              if (item.fillOpacity > 0 && ringPts.length >= 3) {
                const fanPositions = new Float32Array(ringPts.length * 9);
                for (let i = 0; i < ringPts.length; i += 1) {
                  const a = ringPts[i]!;
                  const b = ringPts[(i + 1) % ringPts.length]!;
                  const offset = i * 9;
                  fanPositions[offset] = centerPt.x;
                  fanPositions[offset + 1] = centerPt.y;
                  fanPositions[offset + 2] = centerPt.z;
                  fanPositions[offset + 3] = a.x;
                  fanPositions[offset + 4] = a.y;
                  fanPositions[offset + 5] = a.z;
                  fanPositions[offset + 6] = b.x;
                  fanPositions[offset + 7] = b.y;
                  fanPositions[offset + 8] = b.z;
                }
                const fillGeom = new THREE.BufferGeometry();
                fillGeom.setAttribute('position', new THREE.BufferAttribute(fanPositions, 3));
                entry.disposables.push(() => fillGeom.dispose());
                const fillMesh = new THREE.Mesh(
                  fillGeom,
                  getMeshMaterial(item.fillColor, item.fillOpacity, true),
                );
                entry.group.add(fillMesh);
              }
            }
            globalRemaining -= items.length;
          } else if (layer.kind === 'heat-cells') {
            const { items } = normalizeHeatCellLayerObjects(
              layer.heatCells ?? [],
              layerMaxObjects,
              layer.accentColor,
            );
            for (const item of items) {
              const half = item.cellDeg / 2;
              const minLat = Math.max(-90, item.lat - half);
              const maxLat = Math.min(90, item.lat + half);
              const minLng = item.lng - half;
              const maxLng = item.lng + half;
              const c0 = globe.getCoords(minLat, minLng, item.altitude);
              const c1 = globe.getCoords(minLat, maxLng, item.altitude);
              const c2 = globe.getCoords(maxLat, maxLng, item.altitude);
              const c3 = globe.getCoords(maxLat, minLng, item.altitude);
              const positions = new Float32Array([
                c0.x, c0.y, c0.z,
                c1.x, c1.y, c1.z,
                c2.x, c2.y, c2.z,
                c0.x, c0.y, c0.z,
                c2.x, c2.y, c2.z,
                c3.x, c3.y, c3.z,
              ]);
              const geom = new THREE.BufferGeometry();
              geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
              entry.disposables.push(() => geom.dispose());
              const mesh = new THREE.Mesh(
                geom,
                getMeshMaterial(item.color, item.opacity, true),
              );
              const centerPt = globe.getCoords(item.lat, item.lng, item.altitude);
              const selection: GlobeObjectSelection = {
                layerId: layer.id,
                layerName: layer.name,
                kind: layer.kind,
                objectId: item.id,
                label: item.label,
                lat: item.lat,
                lng: item.lng,
                accentColor: item.color,
                data: item.data,
              };
              mesh.userData = {
                selection,
                pickLocalPos: new THREE.Vector3(centerPt.x, centerPt.y, centerPt.z),
              };
              entry.group.add(mesh);
            }
            globalRemaining -= items.length;
          }
        }

        for (const [id, entry] of managedLayers) {
          if (activeIds.has(id)) continue;
          clearManagedLayer(entry);
          globe.remove(entry.group);
          managedLayers.delete(id);
        }
      };

      const layerManager = { syncLayers };
      disposers.push(() => {
        for (const entry of managedLayers.values()) {
          clearManagedLayer(entry);
          globe.remove(entry.group);
        }
        managedLayers.clear();
        pointDirectionalGeom.dispose();
        pointDotGeom.dispose();
        for (const mat of meshMaterials.values()) mat.dispose();
        meshMaterials.clear();
        for (const mat of lineMaterials.values()) mat.dispose();
        lineMaterials.clear();
        if (layerManagerRef.current === layerManager) {
          layerManagerRef.current = null;
        }
      });
      syncLayers(effectiveLayersRef.current, 1);
      layerManagerRef.current = layerManager;

      // Lights
      scene.add(new THREE.AmbientLight(0x444466, 1.2));
      const dl = new THREE.DirectionalLight(0xffffff, 0.6);
      dl.position.set(200, 200, 200);
      scene.add(dl);
      const al = new THREE.PointLight(NERV_COLORS.orange, 0.3, 800);
      al.position.set(-200, 100, 200);
      scene.add(al);

      // Stars
      const sg = new THREE.BufferGeometry();
      disposers.push(() => sg.dispose());
      const sp = new Float32Array(1500 * 3);
      for (let i = 0; i < 1500 * 3; i += 3) {
        const t = Math.random() * Math.PI * 2;
        const p = Math.acos(2 * Math.random() - 1);
        const r = 600 + Math.random() * 400;
        sp[i] = r * Math.sin(p) * Math.cos(t);
        sp[i + 1] = r * Math.sin(p) * Math.sin(t);
        sp[i + 2] = r * Math.cos(p);
      }
      sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
      const starMat = new THREE.PointsMaterial({
        color: 0x6b6b8a,
        size: 0.6,
        transparent: true,
        opacity: 0.5,
      });
      disposers.push(() => starMat.dispose());
      scene.add(new THREE.Points(sg, starMat));

      // Controls
      const controls = new OrbitControls(camera, renderer.domElement);
      disposers.push(() => controls.dispose());
      controls.enableDamping = true;
      // Higher damping factor = the camera settles faster after a zoom/drag, so
      // the projected label anchors catch up quickly instead of drifting for a
      // second or two while a very low factor eases in.
      controls.dampingFactor = 0.14;
      controls.enablePan = false;
      controls.minDistance = 150;
      controls.maxDistance = 600;
      controls.rotateSpeed = 0.5;
      controls.zoomSpeed = 1.1;
      const pickGlobeCenter = new THREE.Vector3();
      const pickWorldPos = new THREE.Vector3();
      const pickProjected = new THREE.Vector3();
      const pickToCamera = new THREE.Vector3();
      const pickNormal = new THREE.Vector3();
      let pointerDownPos: { x: number; y: number } | null = null;
      let maxDragDist = 0;
      const markInteraction = () => {
        lastInteractionAtRef.current = performance.now();
      };
      const handleMouseDown = (e: MouseEvent) => {
        mouseDown.current = true;
        if (e.button === 0) {
          pointerDownPos = { x: e.clientX, y: e.clientY };
          maxDragDist = 0;
        } else {
          pointerDownPos = null;
          maxDragDist = 0;
        }
        markInteraction();
      };
      const handleMouseMove = (e: MouseEvent) => {
        if (pointerDownPos === null) return;
        const dist = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
        if (dist > maxDragDist) maxDragDist = dist;
      };
      const handleMouseUp = (e: MouseEvent) => {
        mouseDown.current = false;
        const downPos = pointerDownPos;
        const dragDist = downPos
          ? Math.max(maxDragDist, Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y))
          : Infinity;
        pointerDownPos = null;
        maxDragDist = 0;
        markInteraction();
        if (
          e.button !== 0 ||
          !downPos ||
          dragDist >= 6 ||
          managedLayers.size === 0 ||
          (!onObjectClickRef.current && !onVesselClickRef.current)
        ) {
          return;
        }
        const rect = renderer.domElement.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const clickX = e.clientX - rect.left;
        const clickY = e.clientY - rect.top;
        camera.updateMatrixWorld();
        globe.updateMatrixWorld(true);
        globe.getWorldPosition(pickGlobeCenter);
        const candidates: ProjectedObjectCandidate[] = [];
        for (const entry of managedLayers.values()) {
          for (const child of entry.group.children) {
            const sel = child.userData?.['selection'] as GlobeObjectSelection | undefined;
            if (!sel) continue;
            const pickLocalPos = child.userData?.['pickLocalPos'] as
              | InstanceType<typeof THREE.Vector3>
              | undefined;
            if (pickLocalPos) {
              pickWorldPos.copy(pickLocalPos);
              globe.localToWorld(pickWorldPos);
            } else {
              child.getWorldPosition(pickWorldPos);
            }
            pickToCamera.copy(camera.position).sub(pickWorldPos);
            pickNormal.copy(pickWorldPos).sub(pickGlobeCenter);
            const facingDot = pickToCamera.dot(pickNormal);
            pickProjected.copy(pickWorldPos).project(camera);
            candidates.push({
              selection: sel,
              sx: (pickProjected.x * 0.5 + 0.5) * rect.width,
              sy: (-pickProjected.y * 0.5 + 0.5) * rect.height,
              ndcZ: pickProjected.z,
              facingDot,
            });
          }
        }
        if (candidates.length === 0) return;
        const picked = pickNearestFrontFacingObject(
          candidates,
          clickX,
          clickY,
          VESSEL_PICK_RADIUS_PX,
        );
        if (!picked) return;
        autoRotate.current = false;
        targetRotationX.current = null;
        targetRotationY.current = null;
        scheduleAutoRotateResume(10000);
        onObjectClickRef.current?.(picked);
        if (picked.layerId === 'maritime-vessels') {
          onVesselClickRef.current?.(picked.data as VesselRecord);
        }
      };
      renderer.domElement.addEventListener('mousedown', handleMouseDown);
      renderer.domElement.addEventListener('mousemove', handleMouseMove);
      renderer.domElement.addEventListener('mouseup', handleMouseUp);
      controls.addEventListener('start', markInteraction);
      controls.addEventListener('change', markInteraction);
      controls.addEventListener('end', markInteraction);
      disposers.push(() => {
        controls.removeEventListener('start', markInteraction);
        controls.removeEventListener('change', markInteraction);
        controls.removeEventListener('end', markInteraction);
        renderer.domElement.removeEventListener('mousedown', handleMouseDown);
        renderer.domElement.removeEventListener('mousemove', handleMouseMove);
        renderer.domElement.removeEventListener('mouseup', handleMouseUp);
      });

      // --- RENDER LOOP ---
      const getOverlayNode = (eventId: string) => {
        const existing = overlayNodesRef.current[eventId];
        if (existing || !svgRef.current || !labelsRef.current) return existing;

        const wrapper = document.createElement('div');
        wrapper.dataset.eid = eventId;
        wrapper.style.position = 'absolute';
        wrapper.style.pointerEvents = 'auto';
        wrapper.style.cursor = 'pointer';
        wrapper.style.opacity = '0';
        wrapper.style.transition = `opacity ${LABEL_FADE_MS}ms ease-out`;

        const inner = document.createElement('div');
        inner.style.display = 'flex';
        inner.style.alignItems = 'center';
        inner.style.width = '100%';
        inner.style.height = '100%';
        inner.style.boxSizing = 'border-box';
        inner.style.padding = '0 10px';
        inner.style.background = 'rgba(10,10,15,0.92)';

        const text = document.createElement('div');
        text.style.width = '100%';
        text.style.fontFamily = 'monospace';
        text.style.fontSize = '9.5px';
        text.style.lineHeight = '1.15';
        text.style.textAlign = 'left';
        text.style.whiteSpace = 'normal';
        text.style.overflow = 'hidden';
        text.style.overflowWrap = 'anywhere';
        text.style.wordBreak = 'break-word';
        text.style.letterSpacing = '0.02em';

        inner.appendChild(text);
        wrapper.appendChild(inner);

        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke-width', '1');
        path.style.opacity = '0';
        path.style.transition = `opacity ${LABEL_INTERACTION_SETTLE_MS}ms ease-out`;

        const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        dot.setAttribute('r', '3');
        dot.style.opacity = '0';
        dot.style.transition = `opacity ${LABEL_DOT_FADE_MS}ms ease-out`;

        wrapper.addEventListener('click', () => {
          const ev = eventsRef.current.find((e) => e.id === eventId);
          if (!ev) return;
          autoRotate.current = false;
          targetRotationX.current = ev.location.lat * (Math.PI / 180);
          targetRotationY.current = -ev.location.lng * (Math.PI / 180);
          scheduleAutoRotateResume(10000);
          onClickRef.current?.(ev);
        });

        labelsRef.current.appendChild(wrapper);
        svgRef.current.appendChild(path);
        svgRef.current.appendChild(dot);

        const created = { wrapper, inner, text, path, dot };
        overlayNodesRef.current[eventId] = created;
        return created;
      };

      const removeOverlayNode = (eventId: string) => {
        const node = overlayNodesRef.current[eventId];
        if (!node) return;
        node.wrapper.remove();
        node.path.remove();
        node.dot.remove();
        delete overlayNodesRef.current[eventId];
      };

      const slotsFor = (side: LabelSide) =>
        side === 'left' ? leftSlotsRef.current : rightSlotsRef.current;

      const firstFreeSlot = (side: LabelSide, maxSlots: number): number => {
        const slots = slotsFor(side);
        for (let i = 0; i < maxSlots; i += 1) {
          if (!slots[i]) return i;
        }
        return -1;
      };

      // Prefer the side the pin is on; fall back to the other side if full.
      const claimSlot = (
        preferred: LabelSide,
        maxSlots: number,
      ): { side: LabelSide; slot: number } | null => {
        let slot = firstFreeSlot(preferred, maxSlots);
        if (slot >= 0) return { side: preferred, slot };
        const other: LabelSide = preferred === 'left' ? 'right' : 'left';
        slot = firstFreeSlot(other, maxSlots);
        if (slot >= 0) return { side: other, slot };
        return null;
      };

      const setNodeOpacity = (eventId: string, on: boolean) => {
        const node = overlayNodesRef.current[eventId];
        if (!node) return;
        node.wrapper.style.opacity = on ? '1' : '0';
        node.path.style.opacity = on ? '0.5' : '0';
        node.dot.style.opacity = on ? '0.85' : '0';
      };

      const SVG_NS = 'http://www.w3.org/2000/svg';
      const getBadgeNode = (index: number) => {
        const existing = badgeNodesRef.current[index];
        if (existing || !svgRef.current) return existing;
        const g = document.createElementNS(SVG_NS, 'g');
        g.style.cursor = 'pointer';
        g.style.pointerEvents = 'auto';
        const circle = document.createElementNS(SVG_NS, 'circle');
        circle.setAttribute('stroke', '#0a0a0f');
        circle.setAttribute('stroke-width', '1.5');
        const text = document.createElementNS(SVG_NS, 'text');
        text.setAttribute('text-anchor', 'middle');
        text.setAttribute('dominant-baseline', 'central');
        text.setAttribute('font-family', 'monospace');
        text.setAttribute('font-size', '10');
        text.setAttribute('font-weight', 'bold');
        text.setAttribute('fill', '#0a0a0f');
        text.style.pointerEvents = 'none';
        g.appendChild(circle);
        g.appendChild(text);
        // Click a dense cluster to rotate it front-and-centre so it can be
        // zoomed into and read individually.
        g.addEventListener('click', () => {
          const repId = g.dataset.rep;
          if (!repId) return;
          const ev = eventsRef.current.find((e) => e.id === repId);
          if (!ev) return;
          autoRotate.current = false;
          targetRotationX.current = ev.location.lat * (Math.PI / 180);
          targetRotationY.current = -ev.location.lng * (Math.PI / 180);
          scheduleAutoRotateResume(10000);
        });
        svgRef.current.appendChild(g);
        const created = { g, circle, text };
        badgeNodesRef.current[index] = created;
        return created;
      };

      const fpsController = createFpsBudgetController(30);
      let lastFrameAt = performance.now();

      const animate = () => {
        if (localDisposed || signal.aborted) return;
        localFrameId = requestAnimationFrame(animate);

        const frameNow = performance.now();
        const deltaMs = frameNow - lastFrameAt;
        lastFrameAt = frameNow;
        const fpsTick = fpsController.recordFrame(deltaMs);
        if (fpsTick.changed) {
          syncLayers(effectiveLayersRef.current, fpsTick.scale);
          onFpsBudgetChangeRef.current?.({ fps: fpsTick.fps, scale: fpsTick.scale });
        }

        // Globe rotation
        if (targetRotationX.current !== null || targetRotationY.current !== null) {
          if (targetRotationX.current !== null) {
            const diffX = targetRotationX.current - globe.rotation.x;
            if (Math.abs(diffX) < 0.003) {
              globe.rotation.x = targetRotationX.current;
              targetRotationX.current = null;
            } else {
              globe.rotation.x += diffX * 0.08;
            }
          }

          if (targetRotationY.current !== null) {
            const diff = targetRotationY.current - globe.rotation.y;
            const short = ((diff + Math.PI) % (2 * Math.PI)) - Math.PI;
            if (Math.abs(short) < 0.005) {
              globe.rotation.y = targetRotationY.current;
              targetRotationY.current = null;
            } else {
              globe.rotation.y += short * 0.08;
            }
          }
        } else if (autoRotate.current && !mouseDown.current) {
          globe.rotation.y += 0.0004;
        }

        controls.update();
        const nextPointScale = computeVesselMarkerScale(camera.position.length());
        if (Math.abs(nextPointScale - lastPointScale) > 0.002) {
          lastPointScale = nextPointScale;
          for (const entry of managedLayers.values()) {
            if (entry.kind !== 'points') continue;
            for (const child of entry.group.children) {
              const baseSize =
                typeof child.userData?.['baseSize'] === 'number'
                  ? (child.userData['baseSize'] as number)
                  : 1;
              child.scale.setScalar(nextPointScale * baseSize);
            }
          }
        }
        renderer.render(scene, camera);

        // --- SCREEN-SPACE LABELS: sticky slot, fade in / stable / fade out ---
        if (svgRef.current && labelsRef.current) {
          const now = performance.now();

          // While actively spinning/dragging, hide the docked label boxes + their
          // leader lines (which otherwise whip around); the pin dots keep tracking
          // so you can still see where things are, and labels settle back on stop.
          const interacting =
            mouseDown.current || now - lastInteractionAtRef.current < LABEL_INTERACTION_SETTLE_MS;
          if (interacting !== interactingRef.current) {
            interactingRef.current = interacting;
            labelsRef.current.style.opacity = interacting ? '0' : '1';
            for (const [eventId, label] of activeLabelsRef.current) {
              const node = overlayNodesRef.current[eventId];
              if (node) node.path.style.opacity = interacting ? '0' : label.phase === 'in' ? '0.5' : '0';
            }
          }
          const cw = container.clientWidth;
          const ch = container.clientHeight;
          const centerX = cw / 2;
          const maxSlots = Math.max(
            1,
            Math.floor(
              (ch - LABEL_TOP_MARGIN - SIDE_MARGIN + LABEL_SPACING) /
                (LABEL_HEIGHT + LABEL_SPACING),
            ),
          );
          // Adaptive label density: show more labels the closer you zoom in
          // (fewer events in view, more room, and clusters carry the rest), fewer
          // when zoomed out where the density badges do the summarising.
          const camDist = camera.position.length();
          const zoomT = Math.max(0, Math.min(1, (600 - camDist) / (600 - 150)));
          const maxLabels = Math.min(maxSlots * 2, Math.round(LABEL_MIN + zoomT * LABEL_ZOOM_SPAN));

          // 1) Project every point; collect those currently in view (front-facing
          //    + on-screen), with hysteresis so pins near the horizon don't strobe.
          const inView = new Map<
            string,
            { sx: number; sy: number; color: string; title: string; size: number }
          >();
          // Project against a freshly-inverted camera matrix so zoom (dolly) and
          // resize are reflected the same frame they happen — otherwise the pins
          // can lag the globe when the camera distance changes.
          camera.updateMatrixWorld();
          const globeCenter = new THREE.Vector3();
          globe.getWorldPosition(globeCenter);
          for (const pt of pointsRef.current) {
            const local = globe.getCoords(pt.lat, pt.lng, LABEL_ANCHOR_ALTITUDE);
            const v = new THREE.Vector3(local.x, local.y, local.z);
            globe.localToWorld(v);
            const toCamera = camera.position.clone().sub(v).normalize();
            const normal = v.clone().sub(globeCenter).normalize();
            const facingDot = toCamera.dot(normal);
            const existing = activeLabelsRef.current.get(pt.eventId);
            const wasShowing = Boolean(existing && existing.phase === 'in');
            const requiredDot = wasShowing ? LABEL_EXIT_DOT : LABEL_ENTER_DOT;
            const projected = v.clone().project(camera);
            const inDepth = projected.z >= -1 && projected.z <= 1;
            const sx = (projected.x * 0.5 + 0.5) * cw;
            const sy = (-projected.y * 0.5 + 0.5) * ch;
            const margin = wasShowing ? LABEL_OFFSCREEN_MARGIN : 0;
            const inBounds =
              sx >= -margin && sx <= cw + margin && sy >= -margin && sy <= ch + margin;
            if (facingDot > requiredDot && inDepth && inBounds) {
              inView.set(pt.eventId, {
                sx,
                sy,
                color: pt.color,
                title: pt.title,
                size: pt.size,
              });
            }
          }

          // 1b) Density clustering: greedily group in-view pins by screen
          //     distance and draw a count badge wherever events pile up. This is
          //     zoom-aware for free — screen distances shrink as you zoom in, so
          //     clusters split apart. Click a badge to swing it to the front.
          const clusters: Array<{
            cx: number;
            cy: number;
            sumX: number;
            sumY: number;
            count: number;
            color: string;
            sev: number;
            rep: string;
          }> = [];
          for (const [id, v] of inView) {
            let target: (typeof clusters)[number] | null = null;
            for (const c of clusters) {
              const dx = c.cx - v.sx;
              const dy = c.cy - v.sy;
              if (dx * dx + dy * dy <= CLUSTER_PX * CLUSTER_PX) {
                target = c;
                break;
              }
            }
            if (target) {
              target.count += 1;
              target.sumX += v.sx;
              target.sumY += v.sy;
              target.cx = target.sumX / target.count;
              target.cy = target.sumY / target.count;
              if (v.size > target.sev) {
                target.sev = v.size;
                target.color = v.color;
                target.rep = id;
              }
            } else {
              clusters.push({
                cx: v.sx,
                cy: v.sy,
                sumX: v.sx,
                sumY: v.sy,
                count: 1,
                color: v.color,
                sev: v.size,
                rep: id,
              });
            }
          }
          const badges = clusters.filter((c) => c.count >= CLUSTER_MIN);
          const badgeSlots = Math.max(badges.length, badgeNodesRef.current.length);
          for (let i = 0; i < badgeSlots; i += 1) {
            const c = badges[i];
            if (!c) {
              const idle = badgeNodesRef.current[i];
              if (idle) idle.g.style.display = 'none';
              continue;
            }
            const node = getBadgeNode(i);
            if (!node) continue;
            const r = Math.min(20, 11 + Math.log2(c.count) * 2.5);
            node.circle.setAttribute('cx', `${c.cx}`);
            node.circle.setAttribute('cy', `${c.cy}`);
            node.circle.setAttribute('r', `${r}`);
            node.circle.setAttribute('fill', c.color);
            node.circle.setAttribute('fill-opacity', '0.88');
            node.text.setAttribute('x', `${c.cx}`);
            node.text.setAttribute('y', `${c.cy}`);
            node.text.textContent = c.count > 99 ? '99+' : String(c.count);
            node.g.dataset.rep = c.rep;
            node.g.style.display = 'block';
          }

          // 2) Update active labels: follow their pin, revive if the pin came
          //    back, or start fading out if the pin left the view.
          for (const [eventId, label] of activeLabelsRef.current) {
            const seen = inView.get(eventId);
            if (seen) {
              label.sx = seen.sx;
              label.sy = seen.sy;
              label.color = seen.color;
              if (label.phase === 'out') {
                label.phase = 'in';
                setNodeOpacity(eventId, true);
              }
            } else if (label.phase === 'in') {
              label.phase = 'out';
              label.outSince = now;
              setNodeOpacity(eventId, false);
            }
          }

          // 3) Retire labels that have finished fading out (frees their slot).
          for (const [eventId, label] of [...activeLabelsRef.current]) {
            if (label.phase === 'out' && now - label.outSince > LABEL_FADE_MS) {
              const slots = slotsFor(label.side);
              if (slots[label.slot] === eventId) slots[label.slot] = null;
              activeLabelsRef.current.delete(eventId);
              removeOverlayNode(eventId);
            }
          }

          // 4) Admit newly-visible events into free slots, most severe first.
          if (activeLabelsRef.current.size < maxLabels) {
            const candidates = [...inView.entries()]
              .filter(([eventId]) => !activeLabelsRef.current.has(eventId))
              .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));
            for (const [eventId, seen] of candidates) {
              if (activeLabelsRef.current.size >= maxLabels) break;
              const preferred: LabelSide = seen.sx < centerX ? 'left' : 'right';
              const claimed = claimSlot(preferred, maxSlots);
              if (!claimed) continue;
              slotsFor(claimed.side)[claimed.slot] = eventId;
              activeLabelsRef.current.set(eventId, {
                side: claimed.side,
                slot: claimed.slot,
                phase: 'in',
                sx: seen.sx,
                sy: seen.sy,
                color: seen.color,
                outSince: 0,
              });
              const node = getOverlayNode(eventId);
              if (node) {
                node.text.textContent = seen.title;
                // Defer the opacity flip one frame so the CSS transition runs.
                requestAnimationFrame(() => setNodeOpacity(eventId, true));
              }
            }
          }

          // 5) Position each label at its fixed slot and draw the leader curve to
          //    its pin. The label box never moves; only the curve tracks the pin.
          for (const [eventId, label] of activeLabelsRef.current) {
            const node = overlayNodesRef.current[eventId];
            if (!node) continue;
            const isLeft = label.side === 'left';
            const slotX = isLeft ? SIDE_MARGIN : cw - SIDE_WIDTH - SIDE_MARGIN;
            const slotY = LABEL_TOP_MARGIN + label.slot * (LABEL_HEIGHT + LABEL_SPACING);

            node.wrapper.style.left = `${slotX}px`;
            node.wrapper.style.top = `${slotY}px`;
            node.wrapper.style.width = `${SIDE_WIDTH}px`;
            node.wrapper.style.height = `${LABEL_HEIGHT}px`;
            node.inner.style.color = label.color;
            node.inner.style.borderLeft = isLeft ? 'none' : `2px solid ${label.color}`;
            node.inner.style.borderRight = isLeft ? `2px solid ${label.color}` : 'none';

            // 3-segment leader with angled symmetry: a horizontal stub off the
            // label, a diagonal, then a horizontal stub into the pin. Equal
            // stubs on both ends make it exactly 45° when there's room and keep
            // it symmetric otherwise.
            const labelConnectX = isLeft ? slotX + SIDE_WIDTH : slotX;
            const labelMidY = slotY + LABEL_HEIGHT / 2;
            const dirX = label.sx >= labelConnectX ? 1 : -1;
            const adx = Math.abs(label.sx - labelConnectX);
            const ady = Math.abs(label.sy - labelMidY);
            let stub = (adx - ady) / 2;
            if (stub < LEADER_STUB_MIN) stub = LEADER_STUB_MIN;
            stub = Math.min(stub, adx / 2);
            const kneeAX = labelConnectX + dirX * stub;
            const kneeBX = label.sx - dirX * stub;
            node.path.setAttribute(
              'd',
              `M${labelConnectX},${labelMidY} L${kneeAX},${labelMidY} L${kneeBX},${label.sy} L${label.sx},${label.sy}`,
            );
            node.path.setAttribute('stroke', label.color);
            node.dot.setAttribute('cx', `${label.sx}`);
            node.dot.setAttribute('cy', `${label.sy}`);
            node.dot.setAttribute('fill', label.color);
          }
        }
      };
      disposers.push(() => {
        localDisposed = true;
        cancelAnimationFrame(localFrameId);
        if (localResumeTimeout !== null) {
          window.clearTimeout(localResumeTimeout);
          localResumeTimeout = null;
        }
      });
      animate();

      // Resize
      const ro = new ResizeObserver((entries) => {
        for (const e of entries) {
          const { width: cw, height: ch } = e.contentRect;
          if (cw && ch) {
            camera.aspect = cw / ch;
            camera.updateProjectionMatrix();
            renderer.setSize(cw, ch);
          }
        }
      });
      disposers.push(() => ro.disconnect());
      ro.observe(container);
      if (signal.aborted) {
        runDisposers();
        return undefined;
      }
      setLoaded(true);

      return runDisposers;
    } catch (err) {
      runDisposers();
      if (signal.aborted) return undefined;
      setError(err instanceof Error ? err.message : 'Failed to initialize globe');
      return undefined;
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let cleanup: (() => void) | undefined;
    initGlobe(controller.signal).then((fn) => {
      if (controller.signal.aborted) {
        fn?.();
        return;
      }
      cleanup = fn;
    });
    return () => {
      controller.abort();
      cleanup?.();
    };
  }, [initGlobe]);

  // Update points when events change
  useEffect(() => {
    const globe = globeRef.current as { pointsData: (d: GlobePointData[]) => void } | null;
    if (!globe || !loaded) return;
    globe.pointsData(points);
  }, [points, loaded]);

  // Sync declarative overlay layers when layers change
  useEffect(() => {
    if (!loaded) return;
    layerManagerRef.current?.syncLayers(effectiveLayers);
  }, [effectiveLayers, loaded]);

  // Fly-to: rotate the globe to bring a searched location to the front, then
  // hand control back to auto-rotate after a pause.
  useEffect(() => {
    if (!focusLocation || !loaded) return;
    autoRotate.current = false;
    targetRotationX.current = focusLocation.lat * (Math.PI / 180);
    targetRotationY.current = -focusLocation.lng * (Math.PI / 180);
    resumeSchedulerRef.current?.(12000);
  }, [focusLocation, loaded]);

  return (
    <div className="relative w-full h-full min-h-[400px]">
      {!loaded && !error && (
        <div className="absolute inset-0 flex items-center justify-center z-10">
          <div className="text-[12px] font-mono uppercase tracking-widest text-nerv-orange animate-nerv-pulse">
            INITIALIZING EVENT GLOBE...
          </div>
        </div>
      )}
      {error && (
        <div className="absolute inset-0 flex items-center justify-center z-10">
          <div className="text-[12px] font-mono uppercase tracking-widest text-nerv-red mb-2">
            GLOBE RENDER ERROR
          </div>
          <div className="text-[11px] font-mono text-nerv-text-muted">{error}</div>
        </div>
      )}
      <div ref={containerRef} className="w-full h-full">
        {/* SVG overlay for leader lines */}
        <svg
          ref={svgRef}
          className="absolute inset-0 w-full h-full pointer-events-none"
          style={{ zIndex: 5 }}
        />
        {/* Label container */}
        <div
          ref={labelsRef}
          className="absolute inset-0 pointer-events-none"
          style={{ zIndex: 6, transition: 'opacity 0.2s ease' }}
        />
      </div>
      {/* Scanline overlay */}
      <div
        className="absolute inset-0 pointer-events-none opacity-[0.03]"
        style={{
          backgroundImage:
            'repeating-linear-gradient(0deg, transparent, transparent 2px, rgba(255,107,43,0.1) 2px, rgba(255,107,43,0.1) 4px)',
        }}
      />
    </div>
  );
}
