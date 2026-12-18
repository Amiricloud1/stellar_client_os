import { describe, expect, it } from "vitest";
import { buildEvidencePublishPlan, orientationToTransform, shouldStripLocationMetadata } from "./evidence-image";

describe("evidence image helpers", () => {
  it("maps EXIF orientation to deterministic rotation", () => {
    expect(orientationToTransform(1)).toEqual({ rotationDegrees: 0, flipHorizontal: false, flipVertical: false });
    expect(orientationToTransform(6)).toEqual({ rotationDegrees: 90, flipHorizontal: false, flipVertical: false });
    expect(orientationToTransform(3)).toEqual({ rotationDegrees: 180, flipHorizontal: false, flipVertical: false });
    expect(orientationToTransform(8)).toEqual({ rotationDegrees: 270, flipHorizontal: false, flipVertical: false });
    expect(orientationToTransform(2)).toEqual({ rotationDegrees: 0, flipHorizontal: true, flipVertical: false });
    expect(orientationToTransform(undefined)).toEqual({ rotationDegrees: 0, flipHorizontal: false, flipVertical: false });
  });

  it("strips location metadata only when redaction is chosen", () => {
    expect(shouldStripLocationMetadata({ redactLocation: true })).toBe(true);
    expect(shouldStripLocationMetadata({ redactLocation: false })).toBe(false);
  });

  it("keeps original file and only retains local original on explicit opt-in", () => {
    const file = new File(["x"], "a.jpg", { type: "image/jpeg" });
    expect(buildEvidencePublishPlan(file, { redactLocation: true, retainOriginalLocally: false })).toEqual({
      uploadFile: file,
      includeLocation: false,
      retainOriginalLocally: false,
    });
    expect(buildEvidencePublishPlan(file, { redactLocation: false, retainOriginalLocally: true })).toEqual({
      uploadFile: file,
      includeLocation: true,
      retainOriginalLocally: true,
    });
  });
});
