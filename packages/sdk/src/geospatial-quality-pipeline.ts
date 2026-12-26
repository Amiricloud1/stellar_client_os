/**
 * Geospatial Evidence Quality Pipeline for Planting Sites (#346)
 *
 * Validates coordinate reference system, polygon bounds, self-intersection,
 * duplicate geometry, coordinate precision policy, and evidence linkage at
 * ingestion. Invalid or overly precise records are quarantined with
 * actionable reasons before they can be used in maps or impact totals.
 */

export const PLANTING_SITE_QUALITY_SCHEMA_VERSION = "1.0.0" as const;

export type LonLat = readonly [number, number];

export type QuarantineReasonCode =
  | "INVALID_CRS"
  | "UNCLOSED_POLYGON"
  | "INSUFFICIENT_VERTICES"
  | "OUT_OF_BOUNDS_COORDINATE"
  | "NON_FINITE_COORDINATE"
  | "SELF_INTERSECTING_POLYGON"
  | "DEGENERATE_AREA"
  | "OVERLY_PRECISE_COORDINATES"
  | "DUPLICATE_GEOMETRY"
  | "MISSING_EVIDENCE_LINKAGE";

export interface QuarantineReason {
  code: QuarantineReasonCode;
  message: string;
  actionableFix: string;
}

export interface SiteEvidenceLink {
  evidenceId: string;
  uri: string;
  sha256: string;
}

export interface PlantingSiteIngestionInput {
  siteId: string;
  campaignId: string;
  crs: string;
  /** Exterior polygon ring in [longitude, latitude] order. */
  polygon: readonly LonLat[];
  declaredAreaHectares: number;
  evidenceLinks: readonly SiteEvidenceLink[];
}

export interface GeospatialQualityPolicy {
  /** Allowed coordinate reference systems (defaults to EPSG:4326 / WGS84). */
  allowedCrs: readonly string[];
  /** Maximum allowed decimal places per coordinate to prevent overly precise leakage. */
  maxDecimalPlaces: number;
  /** Minimum non-degenerate polygon area in square degrees (approximate). */
  minAreaSqDeg: number;
}

export const DEFAULT_GEOSPATIAL_QUALITY_POLICY: GeospatialQualityPolicy = {
  allowedCrs: ["EPSG:4326", "WGS84"],
  maxDecimalPlaces: 5,
  minAreaSqDeg: 1e-10,
};

export interface ApprovedPlantingSite {
  schemaVersion: typeof PLANTING_SITE_QUALITY_SCHEMA_VERSION;
  status: "approved";
  siteId: string;
  campaignId: string;
  crs: string;
  polygon: readonly LonLat[];
  declaredAreaHectares: number;
  evidenceLinks: readonly SiteEvidenceLink[];
  geometryFingerprint: string;
  ingestedAt: string;
}

export interface QuarantinedPlantingSite {
  schemaVersion: typeof PLANTING_SITE_QUALITY_SCHEMA_VERSION;
  status: "quarantined";
  siteId: string;
  campaignId: string;
  crs: string;
  reasons: readonly QuarantineReason[];
  quarantinedAt: string;
}

export type IngestionResult = ApprovedPlantingSite | QuarantinedPlantingSite;

function countDecimalPlaces(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const str = value.toString();
  if (str.includes("e-") || str.includes("E-")) {
    const [, exp] = str.split(/e-/i);
    return Number.parseInt(exp, 10);
  }
  const dot = str.indexOf(".");
  return dot === -1 ? 0 : str.length - dot - 1;
}

function orientation(a: LonLat, b: LonLat, c: LonLat): number {
  const val = (b[1] - a[1]) * (c[0] - b[0]) - (b[0] - a[0]) * (c[1] - b[1]);
  if (Math.abs(val) < 1e-12) return 0;
  return val > 0 ? 1 : 2;
}

function onSegment(a: LonLat, b: LonLat, c: LonLat): boolean {
  return (
    b[0] <= Math.max(a[0], c[0]) + 1e-12 &&
    b[0] >= Math.min(a[0], c[0]) - 1e-12 &&
    b[1] <= Math.max(a[1], c[1]) + 1e-12 &&
    b[1] >= Math.min(a[1], c[1]) - 1e-12
  );
}

function segmentsIntersect(
  p1: LonLat,
  q1: LonLat,
  p2: LonLat,
  q2: LonLat,
): boolean {
  const o1 = orientation(p1, q1, p2);
  const o2 = orientation(p1, q1, q2);
  const o3 = orientation(p2, q2, p1);
  const o4 = orientation(p2, q2, q1);

  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, q1)) return true;
  if (o2 === 0 && onSegment(p1, q2, q1)) return true;
  if (o3 === 0 && onSegment(p2, p1, q2)) return true;
  if (o4 === 0 && onSegment(p2, q1, q2)) return true;
  return false;
}

function hasSelfIntersection(ring: readonly LonLat[]): boolean {
  const edgeCount = ring.length - 1;
  for (let i = 0; i < edgeCount; i++) {
    for (let j = i + 1; j < edgeCount; j++) {
      // Skip adjacent edges and the first/last edge sharing the closing vertex
      if (Math.abs(i - j) <= 1 || (i === 0 && j === edgeCount - 1)) {
        continue;
      }
      if (segmentsIntersect(ring[i], ring[i + 1], ring[j], ring[j + 1])) {
        return true;
      }
    }
  }
  return false;
}

function computeShoelaceAreaSqDeg(ring: readonly LonLat[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(sum) / 2;
}

/**
 * Produces a rotation- and direction-invariant canonical fingerprint for a
 * closed polygon ring so duplicate geometries are detected even if vertices
 * are shifted or reversed.
 */
export function computeGeometryFingerprint(ring: readonly LonLat[]): string {
  const open = ring.slice(0, -1).map(([lon, lat]) => `${lon.toFixed(6)},${lat.toFixed(6)}`);
  if (open.length === 0) return "";

  const canonicalize = (pts: string[]): string => {
    let best = "";
    for (let i = 0; i < pts.length; i++) {
      const rotated = [...pts.slice(i), ...pts.slice(0, i)].join("|");
      if (best === "" || rotated < best) {
        best = rotated;
      }
    }
    return best;
  };

  const forward = canonicalize(open);
  const reversed = canonicalize([...open].reverse());
  return forward < reversed ? forward : reversed;
}

export class GeospatialQualityPipeline {
  private readonly policy: GeospatialQualityPolicy;
  private readonly clock: () => Date;
  private readonly approved = new Map<string, ApprovedPlantingSite>();
  private readonly quarantined = new Map<string, QuarantinedPlantingSite>();
  private readonly fingerprints = new Map<string, string>();

  constructor(
    policy: GeospatialQualityPolicy = DEFAULT_GEOSPATIAL_QUALITY_POLICY,
    clock: () => Date = () => new Date(),
  ) {
    this.policy = policy;
    this.clock = clock;
  }

  public ingestSite(input: PlantingSiteIngestionInput): IngestionResult {
    const reasons: QuarantineReason[] = [];

    // 1. Coordinate Reference System check
    if (!this.policy.allowedCrs.includes(input.crs)) {
      reasons.push({
        code: "INVALID_CRS",
        message: `Unsupported CRS '${input.crs}'`,
        actionableFix: `Reproject site geometry to one of: ${this.policy.allowedCrs.join(", ")}`,
      });
    }

    // 2. Evidence linkage check
    const hasValidEvidence =
      input.evidenceLinks.length > 0 &&
      input.evidenceLinks.every(
        (e) => e.evidenceId.trim() && e.uri.trim() && e.sha256.trim(),
      );
    if (!hasValidEvidence) {
      reasons.push({
        code: "MISSING_EVIDENCE_LINKAGE",
        message: "Site record is missing valid linked evidence references",
        actionableFix:
          "Attach at least one evidenceLink with non-empty evidenceId, uri, and sha256",
      });
    }

    // 3. Structural & coordinate bounds checks
    const ring = input.polygon;
    let coordinatesStructurallyValid = true;
    if (ring.length < 4) {
      coordinatesStructurallyValid = false;
      reasons.push({
        code: "INSUFFICIENT_VERTICES",
        message: `Polygon ring has ${ring.length} vertices; at least 4 are required`,
        actionableFix:
          "Provide a closed linear ring with at least 3 distinct vertices plus the closing vertex",
      });
    }

    let hasNonFinite = false;
    let hasOutOfBounds = false;
    let hasOverlyPrecise = false;

    for (const [lon, lat] of ring) {
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
        hasNonFinite = true;
        coordinatesStructurallyValid = false;
        continue;
      }
      if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
        hasOutOfBounds = true;
        coordinatesStructurallyValid = false;
      }
      if (
        countDecimalPlaces(lon) > this.policy.maxDecimalPlaces ||
        countDecimalPlaces(lat) > this.policy.maxDecimalPlaces
      ) {
        hasOverlyPrecise = true;
      }
    }

    if (hasNonFinite) {
      reasons.push({
        code: "NON_FINITE_COORDINATE",
        message: "Polygon contains NaN or infinite coordinate values",
        actionableFix: "Replace all non-finite coordinates with valid WGS84 numbers",
      });
    }

    if (hasOutOfBounds) {
      reasons.push({
        code: "OUT_OF_BOUNDS_COORDINATE",
        message: "Polygon contains coordinates outside WGS84 bounds (lon [-180,180], lat [-90,90])",
        actionableFix: "Ensure coordinates are ordered [longitude, latitude] within valid WGS84 bounds",
      });
    }

    if (hasOverlyPrecise) {
      reasons.push({
        code: "OVERLY_PRECISE_COORDINATES",
        message: `Coordinates exceed maximum allowed precision of ${this.policy.maxDecimalPlaces} decimal places`,
        actionableFix: `Round coordinates to at most ${this.policy.maxDecimalPlaces} decimal places before ingestion`,
      });
    }

    if (coordinatesStructurallyValid) {
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (first[0] !== last[0] || first[1] !== last[1]) {
        coordinatesStructurallyValid = false;
        reasons.push({
          code: "UNCLOSED_POLYGON",
          message: "Polygon ring is not closed (first vertex does not equal last vertex)",
          actionableFix: "Repeat the first [lon, lat] vertex as the final vertex of the ring",
        });
      }
    }

    let fingerprint = "";
    if (coordinatesStructurallyValid) {
      if (hasSelfIntersection(ring)) {
        reasons.push({
          code: "SELF_INTERSECTING_POLYGON",
          message: "Polygon ring has self-intersecting edges",
          actionableFix: "Repair topology so exterior ring edges do not cross",
        });
      }

      const areaSqDeg = computeShoelaceAreaSqDeg(ring);
      if (areaSqDeg < this.policy.minAreaSqDeg || input.declaredAreaHectares <= 0) {
        reasons.push({
          code: "DEGENERATE_AREA",
          message: "Polygon has zero or degenerate area",
          actionableFix: "Provide a non-degenerate polygon with positive declaredAreaHectares",
        });
      }

      fingerprint = computeGeometryFingerprint(ring);
      const existingSiteId = this.fingerprints.get(fingerprint);
      if (existingSiteId) {
        reasons.push({
          code: "DUPLICATE_GEOMETRY",
          message: `Polygon geometry duplicates existing approved site '${existingSiteId}'`,
          actionableFix: "Verify site boundaries and remove duplicate geometry submissions",
        });
      }
    }

    const nowIso = this.clock().toISOString();
    if (reasons.length > 0) {
      const quarantinedRecord: QuarantinedPlantingSite = {
        schemaVersion: PLANTING_SITE_QUALITY_SCHEMA_VERSION,
        status: "quarantined",
        siteId: input.siteId,
        campaignId: input.campaignId,
        crs: input.crs,
        reasons,
        quarantinedAt: nowIso,
      };
      this.quarantined.set(input.siteId, quarantinedRecord);
      return quarantinedRecord;
    }

    const approvedRecord: ApprovedPlantingSite = {
      schemaVersion: PLANTING_SITE_QUALITY_SCHEMA_VERSION,
      status: "approved",
      siteId: input.siteId,
      campaignId: input.campaignId,
      crs: input.crs,
      polygon: ring.map(([lon, lat]) => [lon, lat] as const),
      declaredAreaHectares: input.declaredAreaHectares,
      evidenceLinks: input.evidenceLinks.map((e) => ({ ...e })),
      geometryFingerprint: fingerprint,
      ingestedAt: nowIso,
    };

    this.approved.set(input.siteId, approvedRecord);
    this.fingerprints.set(fingerprint, input.siteId);
    return approvedRecord;
  }

  public getApprovedSites(campaignId?: string): readonly ApprovedPlantingSite[] {
    const all = Array.from(this.approved.values());
    return campaignId ? all.filter((s) => s.campaignId === campaignId) : all;
  }

  public getQuarantinedSites(
    campaignId?: string,
  ): readonly QuarantinedPlantingSite[] {
    const all = Array.from(this.quarantined.values());
    return campaignId ? all.filter((s) => s.campaignId === campaignId) : all;
  }

  public getApprovedAreaHectares(campaignId: string): number {
    return this.getApprovedSites(campaignId).reduce(
      (sum, site) => sum + site.declaredAreaHectares,
      0,
    );
  }
}
