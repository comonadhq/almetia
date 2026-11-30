import { afterEach, describe, expect, test } from "bun:test";
import { useEffect, useState } from "react";
import { cleanup, render, screen, userEvent, waitFor } from "../test/setup";
import { Button } from "./button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "./command";
import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu";
import { createToaster, Toaster } from "./toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

afterEach(cleanup);

describe("Menu, Command, Tooltip, and Toast keyboard interaction", () => {
  test("Menu opens from keyboard and invokes action with Enter", async () => {
    const user = userEvent.setup();
    let chosen = "";
    render(
      <Menu
        onAction={(value) => {
          chosen = value;
        }}
      >
        <MenuTrigger>Row actions</MenuTrigger>
        <MenuContent>
          <MenuItem value="archive">Archive</MenuItem>
          <MenuItem value="promote">Promote</MenuItem>
        </MenuContent>
      </Menu>,
    );

    await user.tab();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    expect(menu).toBeTruthy();

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(chosen).toBe("archive");
    });
  });

  test("Command palette opens via keyboard shortcut and filters commands", async () => {
    const user = userEvent.setup();
    let ran = "";
    function PaletteFixture() {
      const [open, setOpen] = useState(false);
      return (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger shortcut="mod+k">Command palette</DialogTrigger>
          <DialogBackdrop />
          <DialogContent>
            <DialogTitle>Jump to destination</DialogTitle>
            <Command
              onAction={(value) => {
                ran = value;
                setOpen(false);
              }}
            >
              <CommandInput aria-label="Search destinations" />
              <CommandEmpty>No matches.</CommandEmpty>
              <CommandList>
                <CommandItem value="inbox">Inbox</CommandItem>
                <CommandItem value="settings">Settings</CommandItem>
              </CommandList>
            </Command>
          </DialogContent>
        </Dialog>
      );
    }

    render(<PaletteFixture />);
    await user.tab();
    await user.keyboard("{Enter}");
    const input = await screen.findByRole("combobox", {
      name: "Search destinations",
    });
    await user.type(input, "set");
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(ran).toBe("settings");
    });
  });

  test("Tooltip opens on keyboard focus and closes on Escape", async () => {
    const user = userEvent.setup();
    render(
      <Tooltip>
        <TooltipTrigger render={<Button variant="outline" />}>
          Save link
        </TooltipTrigger>
        <TooltipContent>Cache this page offline</TooltipContent>
      </Tooltip>,
    );

    await user.tab();
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Cache this page offline");
    expect(tooltip.hasAttribute("data-open")).toBe(true);

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(tooltip.hasAttribute("data-open")).toBe(false);
    });
  });

  test("Toast opens from keyboard activation of a trigger button", async () => {
    const user = userEvent.setup();
    function ToastFixture() {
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
            onClick={() =>
              toaster.error("Could not load documents", {
                description: "Check your connection.",
              })
            }
          >
            Trigger notice
          </Button>
          <Toaster toaster={toaster} />
        </>
      );
    }

    render(<ToastFixture />);
    await user.tab();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Could not load documents")).toBeTruthy();
    expect(screen.getByText("Check your connection.")).toBeTruthy();
  });
});
