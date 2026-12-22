import { describe, expect, it } from "vitest";
import {
  API_FIELD_PROVENANCE_SCHEMA_VERSION,
  assertPublicFieldPath,
  buildDonationTotalProvenance,
  buildFieldProvenance,
  buildFieldProvenanceExportManifest,
  buildImpactFigureProvenance,
  buildPaginatedFieldProvenance,
  buildSettlementStatusProvenance,
  DONATION_TOTAL_FIELD_PROVENANCE,
  FIELD_PROVENANCE_JSON_SCHEMA,
  FIELD_PROVENANCE_SOURCES,
  FieldProvenanceError,
  fieldProvenanceCacheKey,
  fieldProvenanceExportRows,
  fieldProvenanceFingerprint,
  fieldProvenanceToCsv,
  IMPACT_FIGURE_FIELD_PROVENANCE,
  isCachedProvenanceFresh,
  isFieldProvenanceError,
  isFieldProvenanceMetadata,
  normalizeFieldProvenance,
  SETTLEMENT_STATUS_FIELD_PROVENANCE,
  stampCachedResponse,
  withFieldProvenance,
  withPaginatedFieldProvenance,
} from "../api-field-provenance";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return isFieldProvenanceError(error) ? error.code : "UNKNOWN";
  }
}

describe("field provenance schema", () => {
  it("publishes a JSON schema covering all four provenance sources", () => {
    expect(FIELD_PROVENANCE_JSON_SCHEMA.$schema).toContain("json-schema.org");
    expect(FIELD_PROVENANCE_JSON_SCHEMA.required).toEqual([
      "schemaVersion",
      "domain",
      "fields",
    ]);
    const fieldsSchema = FIELD_PROVENANCE_JSON_SCHEMA.properties.fields.additionalProperties;
    expect(fieldsSchema.properties.source.enum).toEqual([...FIELD_PROVENANCE_SOURCES]);
    expect(fieldsSchema.properties.derivedFrom.minItems).toBe(1);
    expect(fieldsSchema.allOf[0].if.properties.source.const).toBe("derived");
    expect(fieldsSchema.allOf[0].then.required).toEqual(["derivedFrom"]);
  });

  it("ships stable metadata for donation totals, impact figures and settlement statuses", () => {
    const domains = [
      DONATION_TOTAL_FIELD_PROVENANCE,
      IMPACT_FIGURE_FIELD_PROVENANCE,
      SETTLEMENT_STATUS_FIELD_PROVENANCE,
    ];

    for (const metadata of domains) {
      expect(metadata.schemaVersion).toBe(API_FIELD_PROVENANCE_SCHEMA_VERSION);
      expect(isFieldProvenanceMetadata(metadata)).toBe(true);
      expect(Object.keys(metadata.fields).length).toBeGreaterThan(0);
      const serialized = JSON.stringify(metadata);
      // No UUIDs, hex identifiers or internal-name segments leak into metadata.
      expect(serialized).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i);
      expect(serialized).not.toMatch(/[0-9a-f]{32,}/i);
      expect(serialized).not.toMatch(/"(id|internal|database|db|row|record|secret|wallet|email|phone|tenant|account|session)"/i);

      for (const [field, entry] of Object.entries(metadata.fields)) {
        expect(assertPublicFieldPath(field)).toBe(field);
        if (entry.source === "derived") {
          expect(entry.derivedFrom?.length).toBeGreaterThan(0);
          for (const source of entry.derivedFrom ?? []) {
            expect(assertPublicFieldPath(source)).toBe(source);
          }
        } else {
          expect(entry.derivedFrom).toBeUndefined();
        }
      }
    }

    const sources = new Set(
      [
        ...Object.values(DONATION_TOTAL_FIELD_PROVENANCE.fields),
        ...Object.values(IMPACT_FIGURE_FIELD_PROVENANCE.fields),
        ...Object.values(SETTLEMENT_STATUS_FIELD_PROVENANCE.fields),
      ].map((entry) => entry.source),
    );
    expect([...sources].sort()).toEqual([...FIELD_PROVENANCE_SOURCES].sort());
  });

  it("distinguishes each source for donation, impact and settlement fields", () => {
    expect(DONATION_TOTAL_FIELD_PROVENANCE.domain).toBe("donation_total");
    expect(DONATION_TOTAL_FIELD_PROVENANCE.fields).toMatchObject({
      "donation.amount": { source: "user_entered" },
      "donation.count": { source: "indexed" },
      "donation.confirmedAmount": { source: "contract_confirmed" },
      "donation.totalAmount": {
        source: "derived",
        derivedFrom: ["donation.confirmedAmount", "donation.pendingAmount"],
      },
    });

    expect(IMPACT_FIGURE_FIELD_PROVENANCE.fields).toMatchObject({
      "impact.treeCount": { source: "indexed" },
      "impact.areaHectares": { source: "user_entered" },
      "impact.fundingRaisedAmount": { source: "contract_confirmed" },
      "impact.co2Tonnes": {
        source: "derived",
        derivedFrom: ["impact.species", "impact.treeCount"],
      },
    });

    expect(SETTLEMENT_STATUS_FIELD_PROVENANCE.fields).toMatchObject({
      "settlement.status": {
        source: "derived",
        derivedFrom: ["settlement.ledgerState", "settlement.providerStatus"],
      },
      "settlement.ledgerState": { source: "contract_confirmed" },
      "settlement.providerStatus": { source: "indexed" },
      "settlement.currency": { source: "user_entered" },
    });
  });

  it("normalizes field and derivedFrom ordering deterministically", () => {
    const a = buildFieldProvenance("impact_figure", {
      "impact.co2Tonnes": {
        source: "derived",
        derivedFrom: ["impact.treeCount", "impact.species", "impact.treeCount"],
      },
      "impact.treeCount": { source: "indexed" },
    });
    const b = buildFieldProvenance("impact_figure", {
      "impact.treeCount": { source: "indexed" },
      "impact.co2Tonnes": {
        source: "derived",
        derivedFrom: ["impact.species", "impact.treeCount"],
      },
    });

    expect(a).toEqual(b);
    expect(a.fields["impact.co2Tonnes"].derivedFrom).toEqual([
      "impact.species",
      "impact.treeCount",
    ]);
    expect(Object.keys(a.fields)).toEqual(["impact.co2Tonnes", "impact.treeCount"]);
  });

  it("supports additive observation timestamps without affecting stability", () => {
    const provenance = buildImpactFigureProvenance({
      asOf: "2026-12-22T10:00:00.000Z",
    });
    expect(provenance.fields["impact.treeCount"].asOf).toBe("2026-12-22T10:00:00.000Z");
    expect(normalizeFieldProvenance(provenance)).toEqual(provenance);
  });
});

describe("field provenance validation failures", () => {
  it.each([
    ["null metadata", null, "INVALID_SCHEMA"],
    ["wrong schema version", { schemaVersion: 2, domain: "impact_figure", fields: {} }, "INVALID_SCHEMA"],
    ["invalid domain", { schemaVersion: 1, domain: "Impact Figure", fields: {} }, "INVALID_DOMAIN"],
    ["internal domain", { schemaVersion: 1, domain: "internal_impact", fields: {} }, "INTERNAL_IDENTIFIER"],
    ["missing fields", { schemaVersion: 1, domain: "impact_figure" }, "INVALID_SCHEMA"],
  ])("rejects %s", (_label, value, expectedCode) => {
    expect(codeOf(() => normalizeFieldProvenance(value))).toBe(expectedCode);
  });

  it("rejects invalid sources, derived rules and timestamps", () => {
    expect(
      codeOf(() =>
        buildFieldProvenance("impact_figure", {
          "impact.treeCount": { source: "guessed" as never },
        }),
      ),
    ).toBe("INVALID_SOURCE");

    expect(
      codeOf(() =>
        buildFieldProvenance("impact_figure", {
          "impact.co2Tonnes": { source: "derived" },
        }),
      ),
    ).toBe("MISSING_DERIVED_FROM");

    expect(
      codeOf(() =>
        buildFieldProvenance("impact_figure", {
          "impact.co2Tonnes": { source: "derived", derivedFrom: [] },
        }),
      ),
    ).toBe("MISSING_DERIVED_FROM");

    expect(
      codeOf(() =>
        buildFieldProvenance("impact_figure", {
          "impact.treeCount": { source: "indexed", derivedFrom: ["impact.species"] },
        }),
      ),
    ).toBe("UNEXPECTED_DERIVED_FROM");

    expect(
      codeOf(() =>
        buildFieldProvenance("impact_figure", {
          "impact.treeCount": { source: "indexed", asOf: "not-a-date" },
        }),
      ),
    ).toBe("INVALID_AS_OF");
  });

  it.each([
    "campaignId",
    "campaign.id",
    "internal.record",
    "donation.walletAddress",
    "settlement.txHash",
    "donor.email",
    "donation.totalsByToken",
    "db.row",
    "items[].recordId",
    "donation._id",
    "bad path",
    "",
  ])("rejects internal or malformed field path %s", (path) => {
    expect(() => assertPublicFieldPath(path)).toThrowError(FieldProvenanceError);
  });

  it("rejects internal identifiers inside derivedFrom and unexpected entry keys", () => {
    expect(
      codeOf(() =>
        buildFieldProvenance("impact_figure", {
          "impact.co2Tonnes": {
            source: "derived",
            derivedFrom: ["impact.treeCount", "campaign.internalId"],
          },
        }),
      ),
    ).toBe("INTERNAL_IDENTIFIER");

    expect(
      codeOf(() =>
        normalizeFieldProvenance({
          schemaVersion: 1,
          domain: "impact_figure",
          fields: {
            "impact.treeCount": { source: "indexed", internalId: "abc" },
          },
        }),
      ),
    ).toBe("INTERNAL_IDENTIFIER");
  });
});

describe("response and cache helpers", () => {
  it("attaches validated metadata without mutating the source body", () => {
    const body = { success: true, data: { treeCount: 100 } };
    const annotated = withFieldProvenance(body, IMPACT_FIGURE_FIELD_PROVENANCE);

    expect(body).toEqual({ success: true, data: { treeCount: 100 } });
    expect(annotated.success).toBe(true);
    expect(annotated.fieldProvenance).toEqual(IMPACT_FIGURE_FIELD_PROVENANCE);
    expect(isCachedProvenanceFresh(annotated, IMPACT_FIGURE_FIELD_PROVENANCE)).toBe(true);
  });

  it("builds cache keys that change with provenance metadata", () => {
    const base = fieldProvenanceCacheKey("impact:camp-1:page-1", IMPACT_FIGURE_FIELD_PROVENANCE);
    const same = fieldProvenanceCacheKey("impact:camp-1:page-1", buildImpactFigureProvenance());
    const changed = fieldProvenanceCacheKey(
      "impact:camp-1:page-1",
      buildImpactFigureProvenance({ asOf: "2026-12-22T10:00:00.000Z" }),
    );

    expect(base).toBe(same);
    expect(base).not.toBe(changed);
    expect(base).toContain(":pv:");
    expect(() => fieldProvenanceCacheKey("  ", IMPACT_FIGURE_FIELD_PROVENANCE)).toThrowError(
      FieldProvenanceError,
    );
  });

  it("detects stale cached provenance and stamps fresh metadata on read", () => {
    const staleBody = {
      success: true,
      data: { treeCount: 100 },
      fieldProvenance: buildImpactFigureProvenance({ asOf: "2026-01-01T00:00:00.000Z" }),
    };
    const freshMetadata = buildImpactFigureProvenance({ asOf: "2026-12-22T10:00:00.000Z" });

    expect(isCachedProvenanceFresh(staleBody, freshMetadata)).toBe(false);
    expect(isCachedProvenanceFresh({ data: {} }, freshMetadata)).toBe(false);
    expect(isCachedProvenanceFresh({ fieldProvenance: "garbage" }, freshMetadata)).toBe(false);

    const stamped = stampCachedResponse(staleBody, freshMetadata);
    expect(stamped).not.toBe(staleBody);
    expect(stamped.fieldProvenance).toEqual(freshMetadata);
    expect(isCachedProvenanceFresh(stamped, freshMetadata)).toBe(true);
    // Original cached body was not mutated.
    expect(staleBody.fieldProvenance).not.toEqual(freshMetadata);
  });
});

describe("pagination helpers", () => {
  it("prefixes field paths and keeps metadata identical across pages", () => {
    const pageOne = withPaginatedFieldProvenance(
      { items: [{ treeCount: 10 }], page: 1, pageSize: 10, total: 2 },
      IMPACT_FIGURE_FIELD_PROVENANCE,
    );
    const pageTwo = withPaginatedFieldProvenance(
      { items: [{ treeCount: 20 }], page: 2, pageSize: 10, total: 2 },
      IMPACT_FIGURE_FIELD_PROVENANCE,
    );

    expect(pageOne.fieldProvenance).toEqual(pageTwo.fieldProvenance);
    expect(pageOne.fieldProvenance.fields["items[].impact.treeCount"]).toEqual({
      source: "indexed",
    });
    expect(pageOne.fieldProvenance.fields["items[].impact.co2Tonnes"].derivedFrom).toEqual([
      "items[].impact.species",
      "items[].impact.treeCount",
    ]);
    // No page number or cursor leaks into provenance metadata.
    expect(JSON.stringify(pageOne.fieldProvenance)).not.toContain("page");
    expect(JSON.stringify(pageOne.fieldProvenance)).not.toContain("cursor");
  });

  it("does not double-prefix already paginated fields", () => {
    const once = buildPaginatedFieldProvenance(IMPACT_FIGURE_FIELD_PROVENANCE);
    const twice = buildPaginatedFieldProvenance(once);
    expect(twice).toEqual(once);
  });
});

describe("report export helpers", () => {
  it("produces sorted provenance rows and a stable manifest", () => {
    const rows = fieldProvenanceExportRows(DONATION_TOTAL_FIELD_PROVENANCE);
    expect(rows.map((row) => row.field)).toEqual([
      "donation.amount",
      "donation.confirmedAmount",
      "donation.count",
      "donation.latestAt",
      "donation.pendingAmount",
      "donation.totalAmount",
    ]);
    expect(rows.find((row) => row.field === "donation.totalAmount")).toEqual({
      field: "donation.totalAmount",
      source: "derived",
      derivedFrom: ["donation.confirmedAmount", "donation.pendingAmount"],
      asOf: null,
    });
    expect(rows.find((row) => row.field === "donation.amount")?.derivedFrom).toEqual([]);

    const manifest = buildFieldProvenanceExportManifest(IMPACT_FIGURE_FIELD_PROVENANCE, {
      exportedAt: "2026-12-22T10:00:00.000Z",
    });
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      domain: "impact_figure",
      exportedAt: "2026-12-22T10:00:00.000Z",
    });
    expect(manifest.fields.length).toBe(Object.keys(IMPACT_FIGURE_FIELD_PROVENANCE.fields).length);
    expect(buildFieldProvenanceExportManifest(IMPACT_FIGURE_FIELD_PROVENANCE)).toEqual(
      buildFieldProvenanceExportManifest(IMPACT_FIGURE_FIELD_PROVENANCE, { exportedAt: undefined }),
    );
  });

  it("serializes provenance to deterministic CSV", () => {
    const csv = fieldProvenanceToCsv(SETTLEMENT_STATUS_FIELD_PROVENANCE);
    const lines = csv.trimEnd().split("\n");

    expect(lines[0]).toBe("field,source,derived_from,as_of");
    expect(lines).toHaveLength(
      Object.keys(SETTLEMENT_STATUS_FIELD_PROVENANCE.fields).length + 1,
    );
    expect(lines).toContain(
      "settlement.status,derived,settlement.ledgerState|settlement.providerStatus,",
    );
    expect(csv).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);
  });

  it("rejects an invalid export timestamp", () => {
    expect(
      codeOf(() =>
        buildFieldProvenanceExportManifest(IMPACT_FIGURE_FIELD_PROVENANCE, {
          exportedAt: "yesterday",
        }),
      ),
    ).toBe("INVALID_AS_OF");
  });
});

describe("fingerprint stability", () => {
  it("is stable for equivalent metadata built in different key orders", () => {
    const first = buildFieldProvenance("impact_figure", {
      "impact.treeCount": { source: "indexed" },
      "impact.species": { source: "user_entered" },
    });
    const second = buildFieldProvenance("impact_figure", {
      "impact.species": { source: "user_entered" },
      "impact.treeCount": { source: "indexed" },
    });
    expect(fieldProvenanceFingerprint(first)).toBe(fieldProvenanceFingerprint(second));
  });
});
