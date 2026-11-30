import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, userEvent, waitFor } from "../test/setup";
import { createThemePreference, ThemePreferences, ThemeSwitch } from "./theme";

afterEach(cleanup);

describe("ThemeSwitch and ThemePreferences", () => {
  test("switches between light, dark, and system and persists across reload", async () => {
    const key = "almetia-test-theme-persistence";
    window.localStorage.removeItem(key);
    document.documentElement.removeAttribute("data-color-scheme");

    const user = userEvent.setup();
    const firstPreference = createThemePreference(key);
    const firstRender = render(
      <ThemePreferences preference={firstPreference}>
        <ThemeSwitch preference={firstPreference} />
      </ThemePreferences>,
    );

    const group = screen.getByRole("radiogroup", { name: "Theme" });
    expect(group).toBeTruthy();

    const darkOption = screen.getByRole("radio", { name: "Dark" });
    await user.click(darkOption);
    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-color-scheme")).toBe(
        "dark",
      );
    });
    expect(window.localStorage.getItem(key)).toBe("dark");

    const lightOption = screen.getByRole("radio", { name: "Light" });
    await user.click(lightOption);
    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-color-scheme")).toBe(
        "light",
      );
    });
    expect(window.localStorage.getItem(key)).toBe("light");

    await user.click(darkOption);
    await waitFor(() => {
      expect(window.localStorage.getItem(key)).toBe("dark");
    });

    firstRender.unmount();
    document.documentElement.removeAttribute("data-color-scheme");

    const reloadedPreference = createThemePreference(key);
    render(
      <ThemePreferences preference={reloadedPreference}>
        <ThemeSwitch preference={reloadedPreference} />
      </ThemePreferences>,
    );

    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-color-scheme")).toBe(
        "dark",
      );
      expect(
        screen
          .getByRole("radio", { name: "Dark" })
          .getAttribute("aria-checked"),
      ).toBe("true");
    });

    const systemOption = screen.getByRole("radio", { name: "System" });
    await user.click(systemOption);
    await waitFor(() => {
      expect(document.documentElement.getAttribute("data-color-scheme")).toBe(
        "system",
      );
      expect(window.localStorage.getItem(key)).toBe("system");
    });
  });
});
