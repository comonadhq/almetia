import "./test/setup";
import { afterEach, describe, expect, test } from "bun:test";
import { useState } from "react";
import {
  Button,
  createHoverCardController,
  Field,
  FieldControl,
  FieldLabel,
  HoverCard,
  HoverCardArrow,
  HoverCardContent,
  HoverCardTrigger,
  Switch,
  SwitchThumb,
  TriggerMenu,
  TriggerMenuContent,
  type TriggerMenuDataItem,
  TriggerMenuEmpty,
  TriggerMenuInput,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuStatus,
} from "./index";
import { cleanup, render, screen, userEvent, waitFor } from "./test/setup";

afterEach(cleanup);

function isTriggerMenuDataItem(
  item: unknown,
): item is TriggerMenuDataItem<string> {
  return (
    typeof item === "object" &&
    item !== null &&
    "value" in item &&
    typeof item.value === "string" &&
    "label" in item &&
    typeof item.label === "string"
  );
}

describe("Notes UI kit parts", () => {
  test("TriggerMenu with wrapped TriggerMenuInput suggests on @ and inserts canonical reference", async () => {
    const user = userEvent.setup();
    const targets = [
      {
        value: "almetia://document/11111111-1111-4111-8111-111111111111",
        label: "Spaced Repetition",
      },
      {
        value: "almetia://note/33333333-3333-4333-8333-333333333333",
        label: "Evergreen Synthesis",
      },
    ];

    function MentionFixture() {
      const [body, setBody] = useState("");
      return (
        <div>
          <TriggerMenu
            triggers={[
              {
                char: "@",
                items: targets,
                insert: (item) => `[${item.label}](${item.value}) `,
              },
            ]}
          >
            <Field>
              <FieldLabel>Note body</FieldLabel>
              <FieldControl
                render={
                  <TriggerMenuInput
                    value={body}
                    onChange={(event) => setBody(event.currentTarget.value)}
                    placeholder="Write Markdown or type @"
                  />
                }
              />
            </Field>
            <TriggerMenuStatus />
            <TriggerMenuContent>
              <TriggerMenuEmpty>No matching targets</TriggerMenuEmpty>
              <TriggerMenuList>
                {(state) =>
                  (Array.isArray(state.items) ? state.items : [])
                    .filter(isTriggerMenuDataItem)
                    .map((item) => (
                      <TriggerMenuItem
                        key={item.value}
                        value={item.value}
                        label={item.label}
                      >
                        {item.label}
                      </TriggerMenuItem>
                    ))
                }
              </TriggerMenuList>
            </TriggerMenuContent>
          </TriggerMenu>
          <output data-testid="note-body-state">{body}</output>
        </div>
      );
    }

    render(<MentionFixture />);

    const editor = screen.getByRole("textbox", { name: "Note body" });
    expect(editor.getAttribute("data-slot")).toBe("trigger-menu-input");

    await user.click(editor);
    await user.type(editor, "See @Spaced");
    await user.keyboard("{Control>} {/Control}");

    const option = await screen.findByRole("option", {
      name: "Spaced Repetition",
    });
    expect(option.getAttribute("data-slot")).toBe("trigger-menu-item");

    await user.keyboard("{Enter}");

    await waitFor(() => {
      if (!(editor instanceof HTMLTextAreaElement)) {
        throw new Error("Expected HTMLTextAreaElement");
      }
      const expected =
        "See [Spaced Repetition](almetia://document/11111111-1111-4111-8111-111111111111) ";
      expect(editor.value).toBe(expected);
      expect(screen.getByTestId("note-body-state").textContent).toBe(expected);
    });
  });

  test("Switch paired with FieldLabel toggles via click and Space and exposes switch ARIA state", async () => {
    const user = userEvent.setup();

    function SwitchFixture() {
      const [preview, setPreview] = useState(false);
      return (
        <div>
          <Field>
            <FieldLabel>Live Markdown preview</FieldLabel>
            <Switch checked={preview} onCheckedChange={setPreview}>
              <SwitchThumb />
            </Switch>
          </Field>
          <output data-testid="switch-state">{String(preview)}</output>
        </div>
      );
    }

    render(<SwitchFixture />);

    const toggle = screen.getByRole("switch", {
      name: "Live Markdown preview",
    });
    expect(toggle.getAttribute("data-slot")).toBe("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    await user.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.hasAttribute("data-checked")).toBe(true);
    expect(screen.getByTestId("switch-state").textContent).toBe("true");

    await user.keyboard(" ");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("switch-state").textContent).toBe("false");
  });

  test("HoverCard keeps link semantics on trigger and opens preview content via controller", async () => {
    const user = userEvent.setup();

    function HoverCardFixture() {
      const [controller] = useState(() => createHoverCardController<string>());
      return (
        <div>
          <Button
            type="button"
            onClick={() => {
              void controller.open({ payload: "Spaced Repetition summary" });
            }}
          >
            Preview link
          </Button>
          <HoverCard controller={controller} delay={0} closeDelay={0}>
            <HoverCardTrigger href="/documents/11111111-1111-4111-8111-111111111111">
              Spaced Repetition
            </HoverCardTrigger>
            <HoverCardContent>
              <HoverCardArrow />
              <p>Document preview body</p>
            </HoverCardContent>
          </HoverCard>
        </div>
      );
    }

    render(<HoverCardFixture />);

    const trigger = screen.getByRole("link", { name: "Spaced Repetition" });
    expect(trigger.getAttribute("data-slot")).toBe("hover-card-trigger");
    expect(trigger.getAttribute("href")).toBe(
      "/documents/11111111-1111-4111-8111-111111111111",
    );

    await user.click(screen.getByRole("button", { name: "Preview link" }));

    await waitFor(() => {
      expect(screen.getByText("Document preview body")).toBeDefined();
    });
  });
});
