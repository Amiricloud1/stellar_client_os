import { describe, expect, it } from "vitest";
import { GET } from "./route";

describe("GET /api/read-consistency", () => {
  it("returns all classes, endpoint routes, and header names", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0",
    );
    const body = await response.json();
    expect(body.classes.map((c: { class: string }) => c.class)).toEqual([
      "strong",
      "bounded-stale",
      "eventual",
    ]);
    expect(body.endpoints.length).toBeGreaterThan(0);
    expect(
      body.endpoints.find(
        (e: { pattern: string }) =>
          e.pattern === "/api/settlements/:id/status",
      ),
    ).toMatchObject({ consistency: "strong" });
    expect(
      body.endpoints.find(
        (e: { pattern: string }) => e.pattern === "/api/campaigns/leaderboard",
      ),
    ).toMatchObject({ consistency: "eventual" });
    expect(body.headers.consistencyClass).toBe("X-Read-Consistency");
  });

  it("does not expose replica topology or credentials", async () => {
    const response = await GET();
    const body = await response.json();
    expect(body).not.toHaveProperty("replicas");
    expect(body).not.toHaveProperty("topology");
    expect(JSON.stringify(body)).not.toMatch(/primary-1|us-east|password/i);
  });
});
