/**
 * Deterministic helpers for evidence image handling.
 * - Rotation is derived from EXIF orientation.
 * - Metadata stripping/redaction decisions are represented explicitly.
 */

export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export interface RotationTransform {
  rotationDegrees: 0 | 90 | 180 | 270;
  flipHorizontal: boolean;
  flipVertical: boolean;
}

export function orientationToTransform(orientation: number | null | undefined): RotationTransform {
  switch (orientation) {
    case 2:
      return { rotationDegrees: 0, flipHorizontal: true, flipVertical: false };
    case 3:
      return { rotationDegrees: 180, flipHorizontal: false, flipVertical: false };
    case 4:
      return { rotationDegrees: 0, flipHorizontal: false, flipVertical: true };
    case 5:
      return { rotationDegrees: 90, flipHorizontal: true, flipVertical: false };
    case 6:
      return { rotationDegrees: 90, flipHorizontal: false, flipVertical: false };
    case 7:
      return { rotationDegrees: 270, flipHorizontal: true, flipVertical: false };
    case 8:
      return { rotationDegrees: 270, flipHorizontal: false, flipVertical: false };
    case 1:
    default:
      return { rotationDegrees: 0, flipHorizontal: false, flipVertical: false };
  }
}

export function shouldStripLocationMetadata(choice: { redactLocation: boolean }): boolean {
  return choice.redactLocation === true;
}

export interface EvidencePublishPlan {
  uploadFile: File;
  includeLocation: boolean;
  retainOriginalLocally: boolean;
}

/**
 * Computes the publish plan. We never mutate the original File object.
 * Actual binary EXIF stripping happens server-side/quarantine pipeline; the
 * client enforces the explicit choice and omits location fields from payloads.
 */
export function buildEvidencePublishPlan(
  original: File,
  choice: { redactLocation: boolean; retainOriginalLocally: boolean },
): EvidencePublishPlan {
  return {
    uploadFile: original,
    includeLocation: !shouldStripLocationMetadata(choice),
    retainOriginalLocally: choice.retainOriginalLocally === true,
  };
}
