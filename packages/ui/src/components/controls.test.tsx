import { afterEach, describe, expect, test } from "bun:test";
import { useState } from "react";
import { cleanup, render, screen, userEvent } from "../test/setup";
import { Field, FieldDescription, FieldError, FieldLabel } from "./field";
import { Input } from "./input";
import { OTPInput, OTPInputGroup, OTPInputSlot } from "./otp-input";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "./segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./select";

afterEach(cleanup);

describe("Form controls", () => {
  test("Field links label, input, description, and error by accessible name", async () => {
    const user = userEvent.setup();
    render(
      <Field invalid>
        <FieldLabel>Article URL</FieldLabel>
        <Input placeholder="https://example.com" />
        <FieldDescription>Paste a web link to cache offline.</FieldDescription>
        <FieldError match>Enter a valid link.</FieldError>
      </Field>,
    );

    const textbox = screen.getByRole("textbox", { name: "Article URL" });
    await user.type(textbox, "https://almetia.com");
    expect(textbox.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Enter a valid link.")).toBeTruthy();
  });

  test("Select exposes combobox by label and updates selected item", async () => {
    const user = userEvent.setup();
    function ScopePicker() {
      const [scope, setScope] = useState<string | null>("evergreen");
      return (
        <Field>
          <FieldLabel>Search scope</FieldLabel>
          <Select value={scope} onValueChange={setScope}>
            <SelectTrigger>
              <SelectValue placeholder="Choose scope" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="evergreen">Evergreen</SelectItem>
              <SelectItem value="all">All documents</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      );
    }

    render(<ScopePicker />);
    const trigger = screen.getByRole("combobox", { name: "Search scope" });
    await user.click(trigger);
    const option = await screen.findByRole("option", { name: "All documents" });
    await user.click(option);
    expect(trigger.textContent).toContain("All documents");
  });

  test("OTPInput finds textbox by label and commits full 6-digit code", async () => {
    const user = userEvent.setup();
    let committed = "";
    render(
      <Field>
        <FieldLabel>Verification code</FieldLabel>
        <OTPInput
          maxLength={6}
          onValueCommit={(code) => {
            committed = code;
          }}
        >
          <OTPInputGroup>
            {[0, 1, 2, 3, 4, 5].map((index) => (
              <OTPInputSlot key={index} index={index} />
            ))}
          </OTPInputGroup>
        </OTPInput>
      </Field>,
    );

    const input = screen.getByRole("textbox", { name: "Verification code" });
    await user.type(input, "482913");
    expect(committed).toBe("482913");
  });

  test("SegmentedControl exposes radiogroup and radios by accessible name", async () => {
    const user = userEvent.setup();
    let selected: string | null = "evergreen";
    render(
      <SegmentedControl
        aria-label="Brain scope"
        defaultValue="evergreen"
        onValueChange={(next) => {
          selected = next;
        }}
      >
        <SegmentedControlIndicator />
        <SegmentedControlItem value="evergreen">Evergreen</SegmentedControlItem>
        <SegmentedControlItem value="all">All</SegmentedControlItem>
      </SegmentedControl>,
    );

    const group = screen.getByRole("radiogroup", { name: "Brain scope" });
    expect(group).toBeTruthy();

    const allRadio = screen.getByRole("radio", { name: "All" });
    await user.click(allRadio);
    expect(allRadio.getAttribute("aria-checked")).toBe("true");
    expect(selected).toBe("all");
  });
});
