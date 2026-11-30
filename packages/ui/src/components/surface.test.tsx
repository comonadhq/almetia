import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, userEvent } from "../test/setup";
import { Button } from "./button";
import { buttonVariants } from "./button-variants";
import { Input } from "./input";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "./segmented-control";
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
  test("Button uses borderless Geist token classes and handles activation", async () => {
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
    expect(button.className).toContain("border-0");
    expect(button.className).toContain("bg-gray-alpha-100");
    expect(button.className).toContain("rounded-material-base");
    expect(button.className).not.toContain("border-input");
    expect(buttonVariants({ variant: "destructive" })).toContain(
      "bg-destructive",
    );
    expect(buttonVariants({ variant: "ghost" })).toContain("border-0");

    await user.click(button);
    expect(clicked).toBe(1);
  });

  test("Card, Badge, EmptyState, Input, and SegmentedControl omit boxy borders", () => {
    const { container } = render(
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
            <Badge variant="outline">web</Badge>
            <Input aria-label="Link URL" placeholder="https://example.com" />
            <SegmentedControl aria-label="View scope" defaultValue="evergreen">
              <SegmentedControlIndicator />
              <SegmentedControlItem value="evergreen">
                Evergreen only
              </SegmentedControlItem>
              <SegmentedControlItem value="all">All</SegmentedControlItem>
            </SegmentedControl>
          </CardContent>
        </Card>
        <EmptyState
          title="No highlights yet"
          description="Highlight a passage to add it to recall."
          action={<Button type="button">Add highlight</Button>}
        />
      </div>,
    );

    const card = container.querySelector("[data-slot='card']");
    const emptyState = container.querySelector("[data-slot='empty-state']");
    const segmentRoot = container.querySelector(
      "[data-slot='segmented-control']",
    );
    const segmentIndicator = container.querySelector(
      "[data-slot='segmented-control-indicator']",
    );
    const input = screen.getByRole("textbox", { name: "Link URL" });
    const evergreenBadge = screen.getByText("Evergreen");
    const outlineBadge = screen.getByText("web");

    expect(card?.className).toContain("border-0");
    expect(card?.className).toContain("bg-gray-alpha-100");
    expect(emptyState?.className).toContain("border-0");
    expect(emptyState?.className).not.toContain("border-dashed");
    expect(segmentRoot?.className).toContain("border-0");
    expect(segmentIndicator?.className).toContain("border-0");
    expect(input.className).toContain("border-0");
    expect(evergreenBadge.className).toContain("bg-evergreen-surface");
    expect(evergreenBadge.className).toContain("text-evergreen");
    expect(outlineBadge.className).toContain("border-0");
    expect(outlineBadge.className).not.toContain("border-input");
    expect(screen.getByText("Commonplace Reading")).toBeTruthy();
    expect(screen.getByText("No highlights yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add highlight" })).toBeTruthy();
  });

  test("Tabs renders borderless pills and switches panel via keyboard arrow navigation", async () => {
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

    const tablist = screen.getByRole("tablist", { name: "Queue views" });
    const inboxTab = screen.getByRole("tab", { name: "Inbox" });
    expect(tablist.className).toContain("border-0");
    expect(inboxTab.className).toContain("border-0");
    expect(inboxTab.className).toContain("data-selected:border-0");

    expect(screen.getByText("Inbox queue body")).toBeTruthy();
    inboxTab.focus();
    await user.keyboard("{ArrowRight}{Enter}");

    const libraryTab = screen.getByRole("tab", { name: "Library" });
    expect(libraryTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Library archive body")).toBeTruthy();
  });
});
