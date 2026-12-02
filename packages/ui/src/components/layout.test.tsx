import { afterEach, describe, expect, test } from "bun:test";
import { useEffect, useState } from "react";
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
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
} from "./menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./select";
import { Switch, SwitchThumb } from "./switch";
import { createToaster, Toaster } from "./toast";

afterEach(cleanup);

describe("Kit layout alignment with UI SDK web.css", () => {
  test("ToastRegion does not override web.css width and edge positioning", async () => {
    const user = userEvent.setup();
    function ToastHost() {
      const [toaster] = useState(() => createToaster());
      useEffect(
        () => () => {
          toaster.dismiss();
        },
        [toaster],
      );
      return (
        <>
          <Button
            type="button"
            onClick={() => toaster.success("Document updated.")}
          >
            Notify
          </Button>
          <Toaster toaster={toaster} />
        </>
      );
    }

    render(<ToastHost />);
    await user.click(screen.getByRole("button", { name: "Notify" }));
    await screen.findByText("Document updated.");

    const region = document.querySelector("[data-slot='toast-region']");
    expect(region).not.toBeNull();
    expect(region?.classList.contains("w-full")).toBe(false);
    expect(region?.classList.contains("right-4")).toBe(false);
    expect(region?.classList.contains("bottom-4")).toBe(false);
  });

  test("DialogContent and AlertDialogContent preserve web.css inset centering", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Dialog>
          <DialogTrigger>Open dialog</DialogTrigger>
          <DialogBackdrop />
          <DialogContent>
            <DialogTitle>Centered dialog</DialogTitle>
            <DialogDescription>Uses SDK inset centering.</DialogDescription>
          </DialogContent>
        </Dialog>
        <AlertDialog>
          <AlertDialogTrigger>Open alert</AlertDialogTrigger>
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <AlertDialogTitle>Centered alert</AlertDialogTitle>
            <AlertDialogDescription>
              Uses SDK inset centering.
            </AlertDialogDescription>
            <AlertDialogClose>Cancel</AlertDialogClose>
          </AlertDialogContent>
        </AlertDialog>
      </div>,
    );

    await user.click(screen.getByRole("button", { name: "Open dialog" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Centered dialog",
    });
    for (const forbidden of [
      "top-1/2",
      "left-1/2",
      "-translate-x-1/2",
      "-translate-y-1/2",
      "w-full",
    ]) {
      expect(dialog.classList.contains(forbidden)).toBe(false);
    }
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "Open alert" }));
    const alert = await screen.findByRole("alertdialog", {
      name: "Centered alert",
    });
    for (const forbidden of [
      "top-1/2",
      "left-1/2",
      "-translate-x-1/2",
      "-translate-y-1/2",
      "w-full",
    ]) {
      expect(alert.classList.contains(forbidden)).toBe(false);
    }
  });

  test("SelectContent, MenuContent, and MenuSubContent keep vertical overflow scrollable", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Select defaultValue="one">
          <SelectTrigger aria-label="Choose item">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="one">One</SelectItem>
            <SelectItem value="two">Two</SelectItem>
          </SelectContent>
        </Select>
        <Menu>
          <MenuTrigger>Actions</MenuTrigger>
          <MenuContent>
            <MenuItem value="archive">Archive</MenuItem>
            <MenuSub>
              <MenuSubTrigger>Move to</MenuSubTrigger>
              <MenuSubContent>
                <MenuItem value="inbox">Inbox</MenuItem>
              </MenuSubContent>
            </MenuSub>
          </MenuContent>
        </Menu>
      </div>,
    );

    await user.click(screen.getByRole("combobox", { name: "Choose item" }));
    const selectContent = await screen.findByRole("listbox");
    expect(selectContent.classList.contains("overflow-hidden")).toBe(false);
    expect(selectContent.classList.contains("overflow-y-auto")).toBe(true);
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Actions" }));
    const menuContent = await screen.findByRole("menu");
    expect(menuContent.classList.contains("overflow-hidden")).toBe(false);
    expect(menuContent.classList.contains("overflow-y-auto")).toBe(true);

    const subTrigger = screen.getByRole("menuitem", { name: "Move to" });
    await user.hover(subTrigger);
    await user.click(subTrigger);
    await waitFor(() => {
      const menus = screen.getAllByRole("menu");
      expect(menus.length).toBeGreaterThanOrEqual(2);
      const subMenu = menus[1];
      expect(subMenu?.classList.contains("overflow-hidden")).toBe(false);
      expect(subMenu?.classList.contains("overflow-y-auto")).toBe(true);
    });
  });

  test("Switch overrides web.css checked margin-inline-start so SwitchThumb translates inside the track [control:switch-thumb-alignment]", () => {
    render(
      <Switch defaultChecked aria-label="Enrol in learning">
        <SwitchThumb />
      </Switch>,
    );

    const switchEl = screen.getByRole("switch", { name: "Enrol in learning" });
    expect(switchEl.classList.contains("border-0")).toBe(true);
    expect(switchEl.classList.contains("bg-gray-alpha-200")).toBe(true);
    expect(switchEl.classList.contains("bg-gray-alpha-300")).toBe(false);

    const thumbEl = switchEl.querySelector('[data-slot="switch-thumb"]');
    expect(thumbEl).not.toBeNull();
    expect(thumbEl?.classList.contains("ms-0")).toBe(true);
    expect(thumbEl?.classList.contains("data-checked:translate-x-4")).toBe(
      true,
    );
    expect(thumbEl?.classList.contains("transition-[translate]")).toBe(true);
    expect(
      thumbEl?.classList.contains("data-checked:bg-primary-foreground"),
    ).toBe(true);
  });
});
