/**
 * ExifPreviewModalContainer - Self-contained trigger for the EXIF preview
 * flow. Lets a user pick a proof file, extracts GPS/timestamp/device
 * metadata client-side, and shows it in a confirmation modal before the
 * file is handed off to the caller (e.g. a milestone proof upload form).
 */
'use client';

import { useCallback, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { useExifPreview } from '@/hooks/useExifPreview';
import { ExifPreviewModal, type EvidenceMetadataChoice } from './ExifPreviewModal';

export interface EvidenceSubmission {
  file: File;
  redactLocation: boolean;
  retainedOriginal: boolean;
}

interface ExifPreviewModalContainerProps {
  /** Called with the selected file and privacy choices once confirmed. */
  onFileConfirmed: (submission: EvidenceSubmission) => void;
  /** Accepted file types for the underlying input */
  accept?: string;
  disabled?: boolean;
  className?: string;
}

const DEFAULT_CHOICE: EvidenceMetadataChoice = {
  redactLocation: true,
  retainOriginalLocally: false,
};

export function ExifPreviewModalContainer({
  onFileConfirmed,
  accept = 'image/*',
  disabled = false,
  className,
}: ExifPreviewModalContainerProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [choice, setChoice] = useState<EvidenceMetadataChoice>(DEFAULT_CHOICE);
  const { status, data, error, analyze, reset, cancel } = useExifPreview();

  const handleFileSelect = useCallback(
    (files: FileList | null) => {
      if (!files || files.length === 0) return;
      const file = files[0];
      setPendingFile(file);
      setChoice(DEFAULT_CHOICE);
      setOpen(true);
      analyze(file);
    },
    [analyze]
  );

  const handleInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      handleFileSelect(e.target.files);
      e.target.value = '';
    },
    [handleFileSelect]
  );

  const handleConfirm = useCallback(() => {
    if (pendingFile) {
      if (choice.retainOriginalLocally) {
        // Explicit opt-in only: keep an unmodified local original in a session-scoped cache.
        // This is device-local and never uploaded.
        try {
          const key = `fundable:evidence-original:${Date.now()}:${pendingFile.name}`;
          // Store metadata only (name/size/type/lastModified) to avoid large binary persistence;
          // the original File object is handed to the caller for in-memory local use.
          sessionStorage.setItem(
            key,
            JSON.stringify({
              name: pendingFile.name,
              size: pendingFile.size,
              type: pendingFile.type,
              lastModified: pendingFile.lastModified,
              retainedAt: new Date().toISOString(),
            })
          );
        } catch {
          // Storage may be unavailable (private mode/quota). Submission still proceeds.
        }
      }
      onFileConfirmed({
        file: pendingFile,
        redactLocation: choice.redactLocation,
        retainedOriginal: choice.retainOriginalLocally,
      });
    }
    setOpen(false);
    setPendingFile(null);
    setChoice(DEFAULT_CHOICE);
    reset();
  }, [pendingFile, choice, onFileConfirmed, reset]);

  const handleCancel = useCallback(() => {
    cancel();
    setOpen(false);
    setPendingFile(null);
    setChoice(DEFAULT_CHOICE);
  }, [cancel]);

  return (
    <div className={cn('space-y-4', className)}>
      <input
        ref={inputRef}
        id="proof-file-input"
        type="file"
        accept={accept}
        onChange={handleInputChange}
        disabled={disabled}
        className="sr-only"
        aria-label="Upload proof file"
      />
      <Button
        variant="outline"
        onClick={() => inputRef.current?.click()}
        disabled={disabled}
        className="flex items-center gap-2"
      >
        <Upload className="h-4 w-4" />
        Upload proof file
      </Button>

      <ExifPreviewModal
        open={open}
        status={status}
        data={data}
        error={error}
        choice={choice}
        onChoiceChange={setChoice}
        onConfirm={handleConfirm}
        onCancel={handleCancel}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) handleCancel();
        }}
      />
    </div>
  );
}
