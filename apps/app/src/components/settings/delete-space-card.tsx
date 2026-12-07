"use client";

import { SPACE_DELETE_CONFIRMATION } from "@almetia/schemas";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  toast,
} from "@almetia/ui";
import { AlertCircle, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  createApiClient,
  deleteOwnerSpace,
  writeStoredApiToken,
} from "@/lib/api";
import { signOutAccount } from "@/lib/auth/sign-in";
import { clearOfflineStore } from "@/lib/offline-store";

export function DeleteSpaceCard() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const canConfirm = confirmation === SPACE_DELETE_CONFIRMATION && !deleting;

  function handleOpenChange(nextOpen: boolean) {
    if (deleting && !nextOpen) return;
    setOpen(nextOpen);
    if (!nextOpen) {
      setConfirmation("");
      setDeleteError(null);
    }
  }

  async function handleConfirmDelete() {
    if (!canConfirm) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const client = createApiClient();
      await deleteOwnerSpace(client, {
        confirmation: SPACE_DELETE_CONFIRMATION,
      });
      writeStoredApiToken("");
      toast.success("Your Space and account have been permanently deleted.");
      await signOutAccount({
        clearOffline: clearOfflineStore,
        redirectToLogin: () => {
          router.push("/login");
        },
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Could not delete Space.";
      setDeleteError(message);
      toast.error(message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Card
      id="danger-zone"
      className="scroll-mt-20 border border-destructive/30"
    >
      <CardHeader>
        <CardTitle level={2} className="text-destructive">
          Danger Zone
        </CardTitle>
        <CardDescription>
          Permanently delete your Space, cancel any active subscription, wipe
          local offline caches, and remove your account. This action cannot be
          undone.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <AlertDialog open={open} onOpenChange={handleOpenChange}>
          <AlertDialogTrigger variant="destructive">
            <Trash2 className="size-4" aria-hidden="true" />
            <span>Delete Space</span>
          </AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <AlertDialogTitle>Delete your Space permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              This cancels any active subscription and permanently deletes every
              Document, Snapshot, Highlight, Note, Project, Recall history
              record, API token, and your account login.
            </AlertDialogDescription>

            <div className="flex flex-col gap-4">
              {deleteError !== null ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-material-base bg-destructive-surface px-3 py-2.5 text-sm text-destructive"
                >
                  <AlertCircle
                    className="mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{deleteError}</span>
                </div>
              ) : null}

              <Field>
                <FieldLabel>Type {SPACE_DELETE_CONFIRMATION}</FieldLabel>
                <Input
                  value={confirmation}
                  onValueChange={setConfirmation}
                  placeholder={SPACE_DELETE_CONFIRMATION}
                  disabled={deleting}
                  autoComplete="off"
                />
                <FieldDescription>
                  Enter the exact uppercase phrase to enable permanent deletion.
                </FieldDescription>
              </Field>

              <div className="flex justify-end gap-2">
                <AlertDialogClose disabled={deleting}>Cancel</AlertDialogClose>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={!canConfirm}
                  onClick={() => void handleConfirmDelete()}
                >
                  {deleting ? "Deleting..." : "Delete Space permanently"}
                </Button>
              </div>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}
