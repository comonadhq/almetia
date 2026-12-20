import { expect, type Page } from "@playwright/test";
import {
  applyTheme,
  applyViewportAndCheck,
  runSeriousAxeCheck,
  signInPortal,
  smokeTest,
} from "./ui-smoke-helpers";

function observeWrites(page: Page) {
  const calls: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/trpc/")) {
      calls.push(new URL(request.url()).pathname.slice("/trpc/".length));
    }
  });
  return calls;
}

smokeTest(
  "filtered results return to the exact passage without changing the saved place [control:passage-return-browser]",
  async ({ page, seeded }) => {
    await signInPortal(page, seeded.email);
    await page.setViewportSize({ width: 375, height: 660 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/search?q=contrast", { waitUntil: "networkidle" });
    const writes = observeWrites(page);
    const filter = page.getByRole("button", {
      name: "Highlights",
      exact: true,
    });
    await filter.click();
    const project = page.getByRole("combobox", { name: "Project filter" });
    await project.click();
    await page.getByRole("option", { name: "Commonplace Craft" }).click();
    const result = page.getByRole("link", {
      name: /Spaced Memory and Commonplace Reading.*Clear visual contrast/,
    });
    await expect(result).toHaveCount(1);
    await expect(result).toHaveAttribute(
      "href",
      new RegExp(
        `^/documents/${seeded.documentId}\\?highlight=[a-f0-9-]+&from=%2Fsearch%3Fq%3Dcontrast$`,
      ),
    );
    await result.focus();
    const position = await result.evaluate(
      (link) => link.getBoundingClientRect().top,
    );
    await result.press("Enter");
    await expect(page.locator("[data-reader-block-id]:focus")).toContainText(
      "Clear visual contrast",
    );
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("link", { name: "Back to results" }).click();
    await expect(result).toBeFocused();
    await expect(filter).toHaveAttribute("aria-pressed", "true");
    await expect(project).toContainText("Commonplace Craft");
    await expect(
      page.getByRole("textbox", { name: "Search query" }),
    ).toHaveValue("contrast");
    await expect
      .poll(async () =>
        Math.abs(
          (await result.evaluate((link) => link.getBoundingClientRect().top)) -
            position,
        ),
      )
      .toBeLessThanOrEqual(1);
    expect(writes).toEqual([]);
    expect(await runSeriousAxeCheck(page)).toEqual([]);
    await result.click();
    await page.getByRole("button", { name: "More document actions" }).click();
    await page
      .getByRole("menuitem", { name: "Highlights and details" })
      .click();
    const highlightId = new URL(page.url()).searchParams.get("highlight");
    expect(highlightId).toBeTruthy();
    await page
      .getByRole("dialog", { name: "Document inspector" })
      .locator(`a[href^="/highlights/${highlightId}?"]`)
      .click();
    await expect(
      page.getByRole("heading", { name: "Saved Highlight" }),
    ).toBeVisible();
    await expect(
      page.getByRole("article").getByRole("blockquote"),
    ).toContainText("Clear visual contrast");
    await page.getByRole("link", { name: "Back to results" }).click();
    await expect(result).toBeFocused();
    await expect(filter).toHaveAttribute("aria-pressed", "true");
    await expect(project).toContainText("Commonplace Craft");
    expect(writes).toEqual([]);
  },
);

smokeTest(
  "a Note search result returns to the selected row [control:passage-note-return-browser]",
  async ({ page, seeded }) => {
    await signInPortal(page, seeded.email);
    await page.goto("/search?q=synthesis", { waitUntil: "networkidle" });
    const notes = page.getByRole("button", { name: "Notes", exact: true });
    await notes.click();
    const result = page.getByRole("link", {
      name: "Commonplace Synthesis",
      exact: true,
    });
    await expect(result).toHaveAttribute("href", `/notes/${seeded.noteId}`);
    await result.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Commonplace Synthesis", exact: true }),
    ).toBeVisible();
    const back = page.getByRole("link", { name: "Back to results" });
    await expect(back).toHaveAttribute("href", "/search?q=synthesis");
    await back.click();
    await expect(result).toBeFocused();
    await expect(notes).toHaveAttribute("aria-pressed", "true");
  },
);

smokeTest(
  "command search returns to the selected Note result [control:passage-command-browser]",
  async ({ page, seeded }) => {
    await signInPortal(page, seeded.email);
    await page.goto("/library", { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: "Search commands and library" })
      .click();
    await page
      .getByRole("combobox", { name: "Search commands" })
      .fill("synthesis");
    await page
      .getByRole("option", { name: /Commonplace Synthesis/ })
      .filter({ has: page.getByText("Commonplace Synthesis", { exact: true }) })
      .click();
    await expect(page).toHaveURL(`/notes/${seeded.noteId}`);
    await expect(
      page.getByRole("link", { name: "Back to results" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Back to results" }).click();
    const result = page.getByRole("link", {
      name: "Commonplace Synthesis",
      exact: true,
    });
    await expect(result).toBeFocused();
    await expect(
      page.getByRole("textbox", { name: "Search query" }),
    ).toHaveValue("synthesis");
  },
);

smokeTest(
  "a Project opens inherited and standalone passages with one return path [control:passage-project-browser]",
  async ({ page, seeded }, info) => {
    await signInPortal(page, seeded.email);
    await page.goto(`/projects/${seeded.projectId}`, {
      waitUntil: "networkidle",
    });
    const writes = observeWrites(page);
    const inherited = page.getByRole("link", { name: /Clear visual contrast/ });
    await expect(inherited).toBeVisible();
    await inherited.click();
    await expect(page.locator("[data-reader-block-id]:focus")).toContainText(
      "Clear visual contrast",
    );
    await page
      .getByRole("link", { name: "Back to Project", exact: true })
      .click();
    await expect(inherited).toBeFocused();
    const standalone = page.getByRole("link", {
      name: /A commonplace book turns/,
    });
    await standalone.click();
    await expect(
      page.getByRole("heading", { name: "Saved Highlight" }),
    ).toBeVisible();
    await expect(page.getByRole("blockquote")).toHaveText(
      "A commonplace book turns fleeting passages into durable synthesis.",
    );
    await expect(page.getByText("Seneca · Letters from a Stoic")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Commonplace Craft" }),
    ).toHaveAttribute("href", `/projects/${seeded.projectId}`);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    for (const width of [375, 768, 1440]) {
      for (const theme of ["light", "dark"] as const) {
        await applyTheme(page, theme);
        expect(
          await applyViewportAndCheck(page, {
            viewport: { width, height: 812 },
            screenshotPath: info.outputPath(`passage-${width}-${theme}.png`),
          }),
        ).toEqual([]);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
      }
    }
    await page
      .getByRole("link", { name: "Back to Project", exact: true })
      .click();
    await expect(standalone).toBeFocused();
    await standalone.click();
    await page.getByRole("link", { name: "Edit", exact: true }).click();
    await expect(
      page.getByRole("dialog", { name: "Edit Standalone Highlight" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(writes).toEqual([]);
  },
);

smokeTest(
  "a duplicate link returns the existing Document from the mobile Save menu [control:passage-link-browser]",
  async ({ page, seeded }) => {
    await signInPortal(page, seeded.email);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/library", { waitUntil: "networkidle" });
    const writes = observeWrites(page);
    await page
      .getByRole("button", { name: "Save", exact: true })
      .press("Enter");
    await page.getByRole("menuitem", { name: "Save link" }).press("Enter");
    const url = page.getByRole("textbox", { name: "URL", exact: true });
    await expect(url).toBeFocused();
    const later = page.getByRole("tab", { name: "Later" });
    await later.click();
    await url.fill(seeded.documentUrl);
    await page.getByRole("button", { name: "Save Link", exact: true }).click();
    const result = page.getByRole("status", { name: "Link save result" });
    await expect(result).toContainText("Already saved.");
    await expect(result).toContainText("Spaced Memory and Commonplace Reading");
    await result.getByRole("link", { name: "Open Document" }).click();
    await expect(page).toHaveURL(
      `/documents/${seeded.documentId}?from=%2Finbox`,
    );
    await page.getByRole("link", { name: "Back to Inbox" }).click();
    await expect(later).toHaveAttribute("aria-selected", "true");
    const open = result.getByRole("link", { name: "Open Document" });
    await expect(open).toBeFocused();
    await open.press("Enter");
    await page.getByRole("link", { name: "Back to Inbox" }).click();
    await expect(later).toHaveAttribute("aria-selected", "true");
    await expect(open).toBeFocused();
    expect(writes).toEqual(["documents.saveUrl"]);
  },
);

smokeTest(
  "a filtered save opens the new words, then Back restores the starting filter [control:passage-capture-browser]",
  async ({ page, seeded }, info) => {
    await signInPortal(page, seeded.email);
    await page.setViewportSize({ width: 375, height: 667 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/highlights", { waitUntil: "networkidle" });
    const filter = page.getByRole("combobox", { name: "Project filter" });
    await filter.click();
    await page.getByRole("option", { name: "Commonplace Craft" }).click();
    await expect(
      page.getByRole("link", { name: /Clear visual contrast/ }),
    ).toBeVisible();
    const writes = observeWrites(page);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("menuitem", { name: "Save passage" }).click();
    const dialog = page.getByRole("dialog", {
      name: "Save a passage",
    });
    const words = "Space leaves room for the unexpected.";
    const text = dialog.getByRole("textbox", { name: "Passage text" });
    await expect(text).toBeFocused();
    await text.fill(words);
    expect(
      await dialog.evaluate(
        (panel) => getComputedStyle(panel).transitionProperty,
      ),
    ).toBe("none");
    const save = dialog.getByRole("button", {
      name: "Save passage",
    });
    await expect(save).toBeInViewport({ ratio: 1 });
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    expect((await save.boundingBox())?.y).toBe((await cancel.boundingBox())?.y);
    await page.screenshot({ path: info.outputPath("capture-375.png") });
    const source = dialog.getByRole("button", {
      name: /Source and attribution/,
    });
    await source.press("Enter");
    await dialog
      .getByRole("textbox", { name: "Attributed to" })
      .fill("A. Reader");
    await source.press("Enter");
    await expect(source).toContainText("A. Reader");
    await save.click();
    await expect(
      page.getByRole("heading", { name: "Saved Highlight" }),
    ).toBeVisible();
    await expect(page.getByRole("blockquote")).toHaveText(words);
    await expect(page.getByText("A. Reader", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Back to Highlights" }).click();
    await expect(filter).toContainText("Commonplace Craft");
    await expect(
      page.getByRole("button", { name: "New highlight" }),
    ).toBeFocused();
    await expect(page.getByRole("link", { name: words })).toHaveCount(0);
    await page.getByRole("button", { name: "Reset filters" }).click();
    const saved = page.getByRole("link", { name: words });
    await saved.click();
    await expect(
      page.getByRole("heading", { name: "Saved Highlight" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Add to Project" }).click();
    await page
      .getByRole("dialog", { name: "Add Highlight to Project" })
      .getByRole("button", { name: "Add to Project" })
      .click();
    await page.getByRole("link", { name: "Commonplace Craft" }).click();
    await expect(
      page.getByRole("heading", { name: "Commonplace Craft", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("listitem").filter({ has: saved }),
    ).toContainText("Explicit");
    expect(writes).toEqual([
      "highlights.createStandalone",
      "projects.addItems",
    ]);
  },
);

smokeTest(
  "an Evergreen Note cites the saved words and links back to the same Project [control:passage-note-browser]",
  async ({ page, seeded }, info) => {
    await signInPortal(page, seeded.email);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`/projects/${seeded.projectId}`, {
      waitUntil: "networkidle",
    });
    const writes = observeWrites(page);
    await page.getByRole("link", { name: /A commonplace book turns/ }).click();
    await expect(page).toHaveURL(
      `/highlights/${seeded.standaloneHighlightId}?from=%2Fprojects%2F${seeded.projectId}`,
    );
    const passage = page.getByRole("article").getByRole("blockquote");
    await expect(passage).toHaveText(
      "A commonplace book turns fleeting passages into durable synthesis.",
    );
    const notes = page.getByRole("region", { name: "Evergreen Notes" });
    const add = notes.getByRole("button", { name: "Add note" });
    await add.press("Enter");
    const form = page.getByRole("dialog", { name: "New note" });
    const title = form.getByRole("textbox", { name: "Note title" });
    await title.fill("Unfinished");
    await form.getByRole("button", { name: "Cancel" }).click();
    await expect(add).toBeFocused();
    expect(writes).toEqual([]);
    await add.click();
    const name = "How passages become ideas";
    await expect(title).toHaveValue("");
    await title.fill(name);
    await expect(
      form.getByRole("link", { name: "Saved passage" }),
    ).toBeVisible();
    await page.screenshot({ path: info.outputPath("passage-note-375.png") });
    expect(await runSeriousAxeCheck(page)).toEqual([]);
    await page.route(
      "**/trpc/sync.push*",
      async (route) => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.fulfill({ status: 503, body: "Lost reply" });
      },
      { times: 1 },
    );
    const save = form.getByRole("button", { name: "Save note" });
    await save.click();
    await expect(form.getByRole("alert")).toContainText(
      "Could not save this note.",
    );
    await expect(title).toHaveValue(name);
    await save.click();
    const backlink = notes.getByRole("link", { name });
    await expect(backlink).toHaveCount(1);
    const notePath = await backlink.getAttribute("href");
    expect(notePath).toMatch(/^\/notes\/[a-f0-9-]+$/);
    await backlink.click();
    const heading = page.getByRole("heading", { name, exact: true });
    await expect(heading).toBeVisible();
    await page
      .getByRole("link", { name: "Saved passage", exact: true })
      .click();
    const fromNote = `/highlights/${seeded.standaloneHighlightId}?from=${encodeURIComponent(notePath ?? "")}`;
    await expect(page).toHaveURL(fromNote);
    await expect(passage).toHaveText(
      "A commonplace book turns fleeting passages into durable synthesis.",
    );
    await expect(backlink).toHaveCount(1);
    await page.getByRole("link", { name: "Back to Note", exact: true }).click();
    await expect(heading).toBeVisible();
    await page
      .getByRole("link", { name: "Saved passage", exact: true })
      .click();
    await page.getByRole("link", { name: "Commonplace Craft" }).click();
    await expect(page).toHaveURL(`/projects/${seeded.projectId}`);
    expect(writes).toEqual(["sync.push", "sync.push"]);
    await page.goto("/search?q=passages", { waitUntil: "networkidle" });
    const noteFilter = page.getByRole("button", { name: "Notes", exact: true });
    await noteFilter.click();
    const searchedNote = page.getByRole("link", { name, exact: true });
    for (const citation of [
      page.getByRole("link", { name: "Saved passage", exact: true }),
      page.getByRole("link", { name: /A commonplace book turns/ }),
    ]) {
      await searchedNote.click();
      await expect(heading).toBeVisible();
      await citation.click();
      await expect(page).toHaveURL(fromNote);
      await page
        .getByRole("link", { name: "Back to Note", exact: true })
        .click();
      await expect(heading).toBeVisible();
      const back = page.getByRole("link", { name: "Back to results" });
      await expect(back).toBeVisible();
      await back.click();
      await expect(searchedNote).toBeFocused();
      await expect(noteFilter).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.getByRole("textbox", { name: "Search query" }),
      ).toHaveValue("passages");
    }
  },
);
