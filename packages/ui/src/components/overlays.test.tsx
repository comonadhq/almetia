import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, userEvent, waitFor } from "../test/setup";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./alert-dialog";
import { Button } from "./button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from "./drawer";
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "./popover";

afterEach(cleanup);

describe("Overlay parts", () => {
  test("Dialog traps focus inside content and closes on Escape", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Button type="button">Outside action</Button>
        <Dialog>
          <DialogTrigger>Open dialog</DialogTrigger>
          <DialogBackdrop />
          <DialogContent>
            <DialogTitle>Document details</DialogTitle>
            <DialogDescription>Edit saved metadata.</DialogDescription>
            <Button type="button">Save details</Button>
            <DialogClose>Close</DialogClose>
          </DialogContent>
        </Dialog>
      </div>,
    );

    const trigger = screen.getByRole("button", { name: "Open dialog" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", {
      name: "Document details",
    });
    const saveButton = screen.getByRole("button", { name: "Save details" });
    const closeButton = screen.getByRole("button", { name: "Close" });
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(
      document.activeElement === saveButton ||
        document.activeElement === closeButton,
    ).toBe(true);

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  test("AlertDialog traps focus inside content and closes on Escape", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Button type="button">Outside button</Button>
        <AlertDialog>
          <AlertDialogTrigger>Revoke token</AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <AlertDialogTitle>Revoke this token?</AlertDialogTitle>
            <AlertDialogDescription>
              Clients using this token will lose access immediately.
            </AlertDialogDescription>
            <AlertDialogClose>Cancel</AlertDialogClose>
            <AlertDialogClose variant="destructive" value="confirm">
              Revoke permanently
            </AlertDialogClose>
          </AlertDialogContent>
        </AlertDialog>
      </div>,
    );

    await user.click(screen.getByRole("button", { name: "Revoke token" }));
    const alert = await screen.findByRole("alertdialog", {
      name: "Revoke this token?",
    });
    await waitFor(() => {
      expect(alert.contains(document.activeElement)).toBe(true);
    });

    await user.tab();
    expect(alert.contains(document.activeElement)).toBe(true);
    await user.tab();
    expect(alert.contains(document.activeElement)).toBe(true);

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
  });

  test("Drawer traps focus inside content and closes on Escape", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Button type="button">Outside control</Button>
        <Drawer side="left">
          <DrawerTrigger>Open navigation</DrawerTrigger>
          <DrawerBackdrop />
          <DrawerContent>
            <DrawerTitle>Navigation</DrawerTitle>
            <DrawerDescription>Move between portal views.</DrawerDescription>
            <Button type="button">Inbox</Button>
            <DrawerClose>Close menu</DrawerClose>
          </DrawerContent>
        </Drawer>
      </div>,
    );

    await user.click(screen.getByRole("button", { name: "Open navigation" }));
    const drawer = await screen.findByRole("dialog", { name: "Navigation" });
    await waitFor(() => {
      expect(drawer.contains(document.activeElement)).toBe(true);
    });

    await user.tab();
    expect(drawer.contains(document.activeElement)).toBe(true);
    await user.tab();
    expect(drawer.contains(document.activeElement)).toBe(true);

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  test("Popover traps focus when modal and closes on Escape", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Button type="button">Outside trigger</Button>
        <Popover modal>
          <PopoverTrigger>Highlight note</PopoverTrigger>
          <PopoverContent>
            <PopoverTitle>Edit note</PopoverTitle>
            <PopoverDescription>
              Add context to this passage.
            </PopoverDescription>
            <Button type="button">Save note</Button>
            <PopoverClose>Done</PopoverClose>
          </PopoverContent>
        </Popover>
      </div>,
    );

    await user.click(screen.getByRole("button", { name: "Highlight note" }));
    const popover = await screen.findByRole("dialog", { name: "Edit note" });
    await waitFor(() => {
      expect(popover.contains(document.activeElement)).toBe(true);
    });

    await user.tab();
    expect(popover.contains(document.activeElement)).toBe(true);
    await user.tab();
    expect(popover.contains(document.activeElement)).toBe(true);

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });
});
