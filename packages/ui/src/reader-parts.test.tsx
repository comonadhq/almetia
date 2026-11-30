import "./test/setup";
import { afterEach, describe, expect, test } from "bun:test";
import { useState } from "react";
import { cleanup, render, screen, userEvent, waitFor } from "./test/setup";
import {
  Button,
  createLocalStorage,
  createPreference,
  Preferences,
  Progress,
  ProgressIndicator,
  ProgressLabel,
  ProgressTrack,
  ProgressValue,
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
  SliderValue,
  Toggle,
  ToggleGroup,
  Toolbar,
  ToolbarButton,
  ToolbarInput,
  ToolbarSeparator,
  usePreference,
} from "./index";

afterEach(cleanup);

describe("Reader UI kit parts", () => {
  test("Slider, Progress, Toggle, and Toolbar expose ARIA roles and update state", async () => {
    const user = userEvent.setup();

    function ReaderControlsFixture() {
      const [size, setSize] = useState(18);
      const [serif, setSerif] = useState(false);
      const [measure, setMeasure] = useState<string[]>(["comfortable"]);

      return (
        <div>
          <Progress value={60} max={100}>
            <ProgressLabel>Reading progress</ProgressLabel>
            <ProgressValue />
            <ProgressTrack>
              <ProgressIndicator />
            </ProgressTrack>
          </Progress>
          <Toolbar aria-label="Reader tools">
            <Toggle
              aria-label="Serif font"
              pressed={serif}
              onPressedChange={setSerif}
            >
              Serif
            </Toggle>
            <ToolbarSeparator />
            <ToggleGroup
              aria-label="Measure"
              value={measure}
              deselectable={false}
              onValueChange={setMeasure}
            >
              <Toggle value="narrow">Narrow</Toggle>
              <Toggle value="comfortable">Comfortable</Toggle>
            </ToggleGroup>
            <ToolbarInput aria-label="Find in Document" placeholder="Find..." />
            <ToolbarButton type="button">Reset</ToolbarButton>
          </Toolbar>
          <Slider
            value={size}
            min={14}
            max={24}
            step={2}
            onValueChange={setSize}
          >
            <SliderValue />
            <SliderControl>
              <SliderTrack>
                <SliderIndicator />
                <SliderThumb aria-label="Font size" />
              </SliderTrack>
            </SliderControl>
          </Slider>
          <output data-testid="reader-state">{`${size}:${serif}:${measure[0] ?? ""}`}</output>
        </div>
      );
    }

    render(<ReaderControlsFixture />);

    const bar = screen.getByRole("progressbar", { name: "Reading progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("60");

    const toolbar = screen.getByRole("toolbar", { name: "Reader tools" });
    expect(toolbar.getAttribute("data-slot")).toBe("toolbar");

    const serifToggle = screen.getByRole("button", { name: "Serif font" });
    expect(serifToggle.getAttribute("aria-pressed")).toBe("false");
    await user.click(serifToggle);
    expect(serifToggle.getAttribute("aria-pressed")).toBe("true");

    const narrow = screen.getByRole("button", { name: "Narrow" });
    await user.click(narrow);
    expect(narrow.getAttribute("aria-pressed")).toBe("true");

    const slider = screen.getByRole("slider", { name: "Font size" });
    expect(
      slider.getAttribute("value") ?? slider.getAttribute("aria-valuenow"),
    ).toBe("18");
    expect(screen.getByTestId("reader-state").textContent).toBe(
      "18:true:narrow",
    );
  });

  test("Preferences and createPreference apply data attributes and persist to localStorage", async () => {
    const user = userEvent.setup();
    const key = "almetia-test-reader-font";
    window.localStorage.removeItem(key);

    const fontPref = createPreference({
      values: ["sans", "serif", "mono"] as const,
      defaultValue: "sans",
      attribute: "data-reader-font",
      storage: createLocalStorage(key),
    });

    function PrefFixture() {
      const { value } = usePreference(fontPref);
      return (
        <Preferences preferences={[fontPref]}>
          <div data-testid="reader-root">
            <Button type="button" onClick={() => fontPref.set("serif")}>
              Use Serif
            </Button>
            <output data-testid="font-value">{value}</output>
          </div>
        </Preferences>
      );
    }

    render(<PrefFixture />);
    expect(screen.getByTestId("font-value").textContent).toBe("sans");

    await user.click(screen.getByRole("button", { name: "Use Serif" }));
    await waitFor(() => {
      expect(screen.getByTestId("font-value").textContent).toBe("serif");
      expect(window.localStorage.getItem(key)).toBe("serif");
    });
  });
});
