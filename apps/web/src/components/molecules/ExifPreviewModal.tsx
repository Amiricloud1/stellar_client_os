/**
 * ExifPreviewModal - Shows extracted metadata and asks the user to choose
 * whether location metadata is redacted before submission. The local original
 * is retained only when the user explicitly opts in.
 */
import { MapPin, Clock, Smartphone, AlertCircle, ShieldCheck } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import type { ExifPreviewStatus } from '@/hooks/useExifPreview';
import type { ExifSummary } from '@/lib/exif';

export interface EvidenceMetadataChoice {
  redactLocation: boolean;
  retainOriginalLocally: boolean;
}

interface ExifPreviewModalProps {
  open: boolean;
  status: ExifPreviewStatus;
  data: ExifSummary | null;
  error: string | null;
  choice: EvidenceMetadataChoice;
  onChoiceChange: (choice: EvidenceMetadataChoice) => void;
  onConfirm: () => void;
  onCancel: () => void;
  onOpenChange?: (open: boolean) => void;
}

function formatGps(gps: ExifSummary['gps']): string {
  if (!gps) return 'Not available';
  return `${gps.latitude.toFixed(5)}, ${gps.longitude.toFixed(5)}`;
}

export function ExifPreviewModal({
  open,
  status,
  data,
  error,
  choice,
  onChoiceChange,
  onConfirm,
  onCancel,
  onOpenChange,
}: ExifPreviewModalProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Review file metadata</DialogTitle>
          <DialogDescription>
            Review extracted metadata before submission. Choose whether to redact location.
            The unmodified local original is kept only if you explicitly choose to retain it.
          </DialogDescription>
        </DialogHeader>

        {status === 'loading' && (
          <div className="space-y-3" role="status" aria-live="polite">
            <Skeleton className="h-5 w-3/4" />
            <Skeleton className="h-5 w-1/2" />
            <Skeleton className="h-5 w-2/3" />
          </div>
        )}

        {status === 'error' && (
          <div className="flex items-center gap-2 p-3 rounded-lg bg-yellow-500/10 border border-yellow-500/20">
            <AlertCircle className="h-4 w-4 text-yellow-400 shrink-0" />
            <p className="text-sm text-yellow-300">
              {error ?? 'No metadata could be read from this file. You may still submit it.'}
            </p>
          </div>
        )}

        {status === 'success' && data && (
          <div className="space-y-3">
            {data.gps && choice.redactLocation && (
              <div className="flex items-center gap-2 p-3 rounded-lg bg-blue-500/10 border border-blue-500/20">
                <ShieldCheck className="h-4 w-4 text-blue-400 shrink-0" />
                <p className="text-sm text-blue-300">
                  GPS location was found. It will be removed before upload unless you choose to include it.
                </p>
              </div>
            )}

            <MetadataRow
              icon={<MapPin className="h-4 w-4 text-zinc-400" />}
              label="GPS location"
              value={choice.redactLocation ? (data.gps ? 'Will be removed before upload' : 'Not available') : formatGps(data.gps)}
            />
            <MetadataRow
              icon={<Clock className="h-4 w-4 text-zinc-400" />}
              label="Timestamp"
              value={data.timestamp ? new Date(data.timestamp).toLocaleString() : 'Not available'}
            />
            <MetadataRow
              icon={<Smartphone className="h-4 w-4 text-zinc-400" />}
              label="Device"
              value={
                data.device.make || data.device.model
                  ? [data.device.make, data.device.model].filter(Boolean).join(' ')
                  : 'Not available'
              }
            />

            <fieldset className="space-y-2 rounded-lg border border-zinc-700 p-3">
              <legend className="px-1 text-xs font-medium text-zinc-300">Privacy choices</legend>
              <label className="flex items-center gap-2 text-sm text-zinc-200">
                <input
                  type="checkbox"
                  checked={choice.redactLocation}
                  onChange={(e) => onChoiceChange({ ...choice, redactLocation: e.target.checked })}
                />
                Remove location metadata before upload
              </label>
              <label className="flex items-center gap-2 text-sm text-zinc-200">
                <input
                  type="checkbox"
                  checked={choice.retainOriginalLocally}
                  onChange={(e) => onChoiceChange({ ...choice, retainOriginalLocally: e.target.checked })}
                />
                Keep an unmodified local original on this device
              </label>
              {!choice.retainOriginalLocally && (
                <p className="text-xs text-zinc-400">Local original will not be retained after submission.</p>
              )}
            </fieldset>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button onClick={onConfirm} disabled={status === 'loading'}>
            Confirm & Submit
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MetadataRow({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-center justify-between p-3 rounded-lg bg-zinc-800/30 border border-zinc-700">
      <div className="flex items-center gap-2">
        {icon}
        <p className="text-sm font-medium text-zinc-200">{label}</p>
      </div>
      <p className="text-xs text-zinc-400">{value}</p>
    </div>
  );
}
