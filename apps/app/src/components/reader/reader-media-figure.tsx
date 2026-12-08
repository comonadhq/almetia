"use client";

import type { ReaderMediaSlot } from "@almetia/schemas";
import {
  Button,
  cn,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
  Skeleton,
} from "@almetia/ui";
import { ImageOff, Maximize2, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";

export interface ResolvedReaderMediaItem {
  readonly mediaId: string;
  readonly signedUrl: string;
  readonly mimeType: string;
  readonly width: number | null;
  readonly height: number | null;
}

export interface ReaderMediaFigureProps {
  readonly slot: ReaderMediaSlot;
  readonly resolved: ResolvedReaderMediaItem | undefined;
  readonly loading: boolean;
  readonly onRequestRefreshUrl?: (mediaId: string) => Promise<string | null>;
  readonly caption?: ReactNode;
  readonly inline?: boolean;
}

function formatLightboxTitle(alt: string): string {
  const trimmed = alt.trim();
  return trimmed.length > 0 ? trimmed : "Document figure";
}

function ReaderInlineMedia({
  mediaId,
  activeUrl,
  hasFailed,
  altLabel,
  width,
  height,
  onError,
}: {
  readonly mediaId: string;
  readonly activeUrl: string | null;
  readonly hasFailed: boolean;
  readonly altLabel: string;
  readonly width: number | undefined;
  readonly height: number | undefined;
  readonly onError: () => void;
}) {
  if (activeUrl !== null && !hasFailed) {
    return (
      <span
        data-slot="reader-inline-media"
        data-media-id={mediaId}
        className="mx-1 inline-flex align-middle"
      >
        <img
          src={activeUrl}
          alt={altLabel}
          width={width}
          height={height}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={onError}
          className="inline-block max-h-24 max-w-full rounded-material-small border border-border bg-white p-0.5 align-middle"
        />
      </span>
    );
  }
  return (
    <span
      data-slot="reader-inline-media-fallback"
      data-media-id={mediaId}
      className="mx-1 inline-flex items-center rounded-material-small bg-gray-alpha-100 px-1.5 py-0.5 text-xs text-muted-foreground"
    >
      {altLabel}
    </span>
  );
}

export function ReaderMediaFigure({
  slot,
  resolved,
  loading,
  onRequestRefreshUrl,
  caption,
  inline = false,
}: ReaderMediaFigureProps) {
  const [zoomOpen, setZoomOpen] = useState(false);
  const retriedMediaIdRef = useRef<string | null>(null);
  const [failedMediaId, setFailedMediaId] = useState<string | null>(null);

  const activeUrl = resolved?.signedUrl ?? null;
  const hasFailed = activeUrl !== null && failedMediaId === slot.mediaId;
  const altLabel =
    slot.alt.trim().length > 0 ? slot.alt.trim() : "Document image";
  const imgWidth = resolved?.width ?? undefined;
  const imgHeight = resolved?.height ?? undefined;

  function handleImageError() {
    if (activeUrl === null) return;
    if (
      retriedMediaIdRef.current !== slot.mediaId &&
      onRequestRefreshUrl !== undefined
    ) {
      retriedMediaIdRef.current = slot.mediaId;
      const failedAttemptUrl = activeUrl;
      const targetMediaId = slot.mediaId;
      void onRequestRefreshUrl(targetMediaId)
        .then((nextUrl) => {
          if (nextUrl === null || nextUrl === failedAttemptUrl) {
            setFailedMediaId(targetMediaId);
          }
        })
        .catch(() => {
          setFailedMediaId(targetMediaId);
        });
      return;
    }
    setFailedMediaId(slot.mediaId);
  }

  if (inline) {
    return (
      <ReaderInlineMedia
        mediaId={slot.mediaId}
        activeUrl={activeUrl}
        hasFailed={hasFailed}
        altLabel={altLabel}
        width={imgWidth}
        height={imgHeight}
        onError={handleImageError}
      />
    );
  }

  return (
    <figure
      data-slot="reader-media-figure"
      data-media-id={slot.mediaId}
      className="my-6 overflow-hidden rounded-material-base border border-border bg-background-subtle"
    >
      {loading && activeUrl === null ? (
        <div className="p-4">
          <Skeleton className="h-56 w-full rounded-material-small" />
        </div>
      ) : activeUrl !== null && !hasFailed ? (
        <div className="group relative flex justify-center bg-white p-3 sm:p-5">
          <img
            src={activeUrl}
            alt={altLabel}
            width={resolved?.width ?? undefined}
            height={resolved?.height ?? undefined}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={handleImageError}
            className="h-auto max-h-[680px] max-w-full object-contain"
          />
          <div className="absolute top-2.5 right-2.5 opacity-90 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              aria-label={`Expand ${formatLightboxTitle(slot.alt)}`}
              onClick={() => setZoomOpen(true)}
            >
              <Maximize2 className="size-3.5" aria-hidden="true" />
              <span className="sr-only">Expand</span>
            </Button>
          </div>
        </div>
      ) : (
        <div
          data-slot="reader-media-fallback"
          style={
            resolved?.width !== null &&
            resolved?.width !== undefined &&
            resolved?.height !== null &&
            resolved?.height !== undefined
              ? { aspectRatio: `${resolved.width} / ${resolved.height}` }
              : undefined
          }
          className="flex min-h-28 flex-col items-center justify-center gap-2 bg-gray-alpha-100/60 px-4 py-6 text-center text-xs text-muted-foreground"
        >
          <ImageOff className="size-4" aria-hidden="true" />
          <span>{altLabel}</span>
        </div>
      )}

      {caption !== undefined ? (
        <div
          className={cn(
            "border-t border-border/70 px-4 py-2 text-center text-xs text-muted-foreground",
          )}
        >
          {caption}
        </div>
      ) : null}

      {activeUrl !== null && !hasFailed ? (
        <Dialog open={zoomOpen} onOpenChange={setZoomOpen}>
          <DialogBackdrop />
          <DialogContent className="max-h-[92vh] max-w-6xl overflow-hidden">
            <div className="flex items-center justify-between gap-3">
              <DialogTitle className="truncate text-base">
                {formatLightboxTitle(slot.alt)}
              </DialogTitle>
              <DialogClose aria-label="Close figure preview">
                <X className="size-4" aria-hidden="true" />
              </DialogClose>
            </div>
            <div className="flex max-h-[78vh] justify-center overflow-auto rounded-material-base border border-border bg-white p-4">
              <img
                src={activeUrl}
                alt={altLabel}
                width={resolved?.width ?? undefined}
                height={resolved?.height ?? undefined}
                referrerPolicy="no-referrer"
                className="h-auto max-w-none sm:max-w-full"
              />
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </figure>
  );
}
