import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, userEvent } from "../test/setup";
import { Button } from "./button";
import { buttonVariants } from "./button-variants";
import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
} from "./surface";
import { Tabs, TabsList, TabsPanel, TabsTab } from "./tabs";

afterEach(cleanup);

describe("Surface and Tabs parts", () => {
  test("Button uses Geist token classes and handles activation", async () => {
    const user = userEvent.setup();
    let clicked = 0;
    render(
      <Button
        type="button"
        variant="outline"
        onClick={() => {
          clicked += 1;
        }}
      >
        Save link
      </Button>,
    );

    const button = screen.getByRole("button", { name: "Save link" });
    expect(button.className).toContain("border-input");
    expect(button.className).toContain("rounded-material-base");
    expect(buttonVariants({ variant: "destructive" })).toContain(
      "bg-destructive",
    );

    await user.click(button);
    expect(clicked).toBe(1);
  });

  test("Card, Badge, and EmptyState render semantic token classes", () => {
    render(
      <div>
        <Card>
          <CardHeader>
            <CardTitle>Commonplace Reading</CardTitle>
            <CardDescription>
              Stored locally for offline recall.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Badge variant="evergreen">Evergreen</Badge>
          </CardContent>
        </Card>
        <EmptyState
          title="No highlights yet"
          description="Highlight a passage to add it to recall."
          action={<Button type="button">Add highlight</Button>}
        />
      </div>,
    );

    const badge = screen.getByText("Evergreen");
    expect(badge.className).toContain("bg-evergreen-surface");
    expect(badge.className).toContain("text-evergreen");
    expect(screen.getByText("Commonplace Reading")).toBeTruthy();
    expect(screen.getByText("No highlights yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add highlight" })).toBeTruthy();
  });

  test("Tabs switches panel via keyboard arrow navigation", async () => {
    const user = userEvent.setup();
    render(
      <Tabs defaultValue="inbox">
        <TabsList aria-label="Queue views">
          <TabsTab value="inbox">Inbox</TabsTab>
          <TabsTab value="library">Library</TabsTab>
        </TabsList>
        <TabsPanel value="inbox">Inbox queue body</TabsPanel>
        <TabsPanel value="library">Library archive body</TabsPanel>
      </Tabs>,
    );

    expect(screen.getByText("Inbox queue body")).toBeTruthy();
    const inboxTab = screen.getByRole("tab", { name: "Inbox" });
    inboxTab.focus();
    await user.keyboard("{ArrowRight}{Enter}");

    const libraryTab = screen.getByRole("tab", { name: "Library" });
    expect(libraryTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Library archive body")).toBeTruthy();
  });
});
