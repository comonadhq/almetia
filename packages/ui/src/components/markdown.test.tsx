import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  userEvent,
  waitFor,
  within,
} from "../test/setup";
import {
  detectLossyMarkdown,
  isAllowedMarkdownUrl,
  MarkdownContent,
  MarkdownEditor,
  type MarkdownEditorMentionConfig,
  MathFormula,
  MermaidDiagram,
  PassageContent,
  roundTripWysiwyg,
  transformMarkdownUrl,
} from "../index";

const HIGHLIGHT_ID = "11111111-1111-4111-8111-111111111111";
const DOCUMENT_ID = "22222222-2222-4222-8222-222222222222";
const NOTE_ID = "33333333-3333-4333-8333-333333333333";

afterEach(cleanup);

describe("MarkdownContent and URL safety [criterion:B04-CONTENT-1] [control:b04-markdown-xss-gfm]", () => {
  test("transformMarkdownUrl allows valid almetia, http, https, mailto, and fragment URIs and blocks unsafe schemes", () => {
    expect(
      transformMarkdownUrl(`almetia://highlight/${HIGHLIGHT_ID}?rel=supports`),
    ).toBe(`almetia://highlight/${HIGHLIGHT_ID}?rel=supports`);
    expect(transformMarkdownUrl(`almetia://document/${DOCUMENT_ID}`)).toBe(
      `almetia://document/${DOCUMENT_ID}`,
    );
    expect(
      transformMarkdownUrl(`almetia://note/${NOTE_ID}?rel=contradicts`),
    ).toBe(`almetia://note/${NOTE_ID}?rel=contradicts`);
    expect(transformMarkdownUrl("https://almetia.com/docs?q=1")).toBe(
      "https://almetia.com/docs?q=1",
    );
    expect(transformMarkdownUrl("http://localhost:3600/review")).toBe(
      "http://localhost:3600/review",
    );
    expect(transformMarkdownUrl("mailto:reader@almetia.com")).toBe(
      "mailto:reader@almetia.com",
    );
    expect(transformMarkdownUrl("#section-one")).toBe("#section-one");
    for (const validUrl of [
      `almetia://highlight/${HIGHLIGHT_ID}?rel=supports`,
      "https://almetia.com/docs?q=1",
      "https://example.invalid/a b",
      "mailto:reader@almetia.com",
      "#section-one",
    ]) {
      const normalized = transformMarkdownUrl(validUrl);
      expect(transformMarkdownUrl(normalized)).toBe(normalized);
    }

    const blocked = [
      "//evil.example/phish",
      "/\\evil.example/phish",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "almetia://highlight/not-a-uuid",
      "almetia://unknown/11111111-1111-4111-8111-111111111111",
      "almetia://note/11111111-1111-4111-8111-111111111111?rel=evil",
      "file:///etc/passwd",
      "",
    ];
    for (const candidate of blocked) {
      expect(transformMarkdownUrl(candidate)).toBe("");
      expect(isAllowedMarkdownUrl(candidate)).toBe(false);
    }
  });

  test("renders GFM syntax, neutralizes raw HTML and unsafe links, blocks remote images by default, and supports almetia HoverCards", async () => {
    const user = userEvent.setup();
    const markdown = [
      "## Architecture Notes",
      "",
      "~~legacy~~ **bold** and `inline code`.",
      "",
      "| Column | Link |",
      "| :--- | ---: |",
      `| Cell | [Design Doc](almetia://document/${DOCUMENT_ID}?rel=supports) |`,
      "",
      "[Safe external](https://almetia.com) [Bad JS](javascript:alert(1)) [Bad Proto](//evil.example)",
      "",
      "![Architecture diagram](https://cdn.example.com/diagram.png)",
      "![Bad image](javascript:alert(2))",
      "",
      '<script>window.__xss = true;</script><img src="x" onerror="window.__xss=true" />',
    ].join("\n");

    const { container } = render(
      <MarkdownContent
        content={markdown}
        resolveAlmetiaLink={(link) => ({
          href: `/documents/${link.toId}`,
          typeLabel: "Document",
          title: "Designing Deep Modules",
          subtitle: "John Ousterhout",
          relationLabel: link.relation === "supports" ? "Supports" : undefined,
        })}
      />,
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Architecture Notes" }),
    ).toBeTruthy();
    expect(container.querySelector("del")?.textContent).toBe("legacy");
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("table")).not.toBeNull();

    const safeExternal = screen.getByRole("link", { name: "Safe external" });
    expect(safeExternal.getAttribute("href")).toBe("https://almetia.com");
    expect(safeExternal.getAttribute("rel")).toContain("noopener");

    expect(screen.queryByRole("link", { name: "Bad JS" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Bad Proto" })).toBeNull();
    expect(screen.getByText("Bad JS")).toBeTruthy();
    expect(screen.getByText("Bad Proto")).toBeTruthy();

    const blockedImages = container.querySelectorAll(
      '[data-slot="markdown-blocked-image"]',
    );
    expect(blockedImages.length).toBe(2);
    expect(
      screen
        .getByRole("link", { name: "Architecture diagram" })
        .getAttribute("href"),
    ).toBe("https://cdn.example.com/diagram.png");
    expect(screen.queryByRole("link", { name: "Bad image" })).toBeNull();
    expect(screen.getByText("Bad image")).toBeTruthy();

    const almetiaLink = screen.getByRole("link", { name: "Design Doc" });
    expect(almetiaLink.getAttribute("href")).toBe(`/documents/${DOCUMENT_ID}`);
    await user.hover(almetiaLink);
    expect(await screen.findByText("Designing Deep Modules")).toBeTruthy();
    expect(screen.getByText("Supports")).toBeTruthy();

    const contentSource = readFileSync(
      resolve(import.meta.dir, "markdown-content.tsx"),
      "utf8",
    );
    const editorSource = readFileSync(
      resolve(import.meta.dir, "markdown-editor.tsx"),
      "utf8",
    );
    expect(contentSource).not.toContain("dangerouslySetInnerHTML");
    expect(editorSource).not.toContain("dangerouslySetInnerHTML");
    expect(contentSource).not.toContain("rehype-raw");
  });

  test("renders linked blocked images without nested anchors", () => {
    const { container } = render(
      <MarkdownContent content="[![Diagram](https://example.invalid/image.png)](https://example.invalid/page)" />,
    );

    expect(container.querySelector("a a")).toBeNull();
    const outerLink = screen.getByRole("link", { name: "Diagram" });
    expect(outerLink.getAttribute("href")).toBe("https://example.invalid/page");
    expect(
      container.querySelector('a[href="https://example.invalid/image.png"]'),
    ).toBeNull();
  });

  test("renders default HoverCard previews for almetia:// links even without a custom resolver", async () => {
    const user = userEvent.setup();
    render(
      <MarkdownContent
        content={`See [Spaced Repetition](almetia://note/${NOTE_ID}?rel=supports).`}
      />,
    );

    const citationLink = screen.getByRole("link", {
      name: "Spaced Repetition",
    });
    expect(citationLink.getAttribute("href")).toBe(`/notes/${NOTE_ID}`);
    await user.hover(citationLink);
    expect(await screen.findByText("Note")).toBeTruthy();
    expect(screen.getByText("Supports")).toBeTruthy();
  });

  test("preserves the starting number on ordered Markdown lists", () => {
    const { container } = render(
      <MarkdownContent content={"5. Continue here\n6. Next step"} />,
    );
    const list = container.querySelector("ol");
    expect(list).not.toBeNull();
    expect(list?.getAttribute("start")).toBe("5");
  });
});

describe("MarkdownEditor Tiptap v3 WYSIWYG, B15 corpus, and TriggerMenu [criterion:B04-EDITOR-1] [control:b04-tiptap-roundtrip]", () => {
  test("detectLossyMarkdown flags CRLF, tilde fences, images, footnotes, and raw HTML while passing normal GFM and canonical links", () => {
    expect(
      detectLossyMarkdown(
        `## Title\n\nLab 🧪 👩‍🔬 by Inès Moreau at café with \\[draft notes\\] and [Source](almetia://highlight/${HIGHLIGHT_ID}?rel=supports).\n\n\`\`\`md\n[Not a link](almetia://document/${DOCUMENT_ID})\n\`\`\``,
      ),
    ).toBeNull();
    expect(
      detectLossyMarkdown(
        `| Name | Ref |\n| :--- | ---: |\n| A \\| B | [Source](almetia://highlight/${HIGHLIGHT_ID}?rel=supports) |`,
      ),
    ).toBeNull();
    expect(detectLossyMarkdown("Line one.\r\nLine two.")).toBe("crlf");
    expect(detectLossyMarkdown("~~~txt\ncode\n~~~")).toBe("tilde_fence");
    expect(
      detectLossyMarkdown("See ![diagram](https://example.com/a.png)"),
    ).toBe("image");
    expect(detectLossyMarkdown("Note[^1]\n\n[^1]: Footnote")).toBe("footnote");
    expect(detectLossyMarkdown("<div>raw html</div>")).toBe("html");
    expect(
      detectLossyMarkdown(
        "Text\n\n<!-- retain this annotation -->\n\nMore text",
      ),
    ).toBe("html");
    expect(detectLossyMarkdown("<!--\nmultiline\ncomment\n-->")).toBe("html");
    expect(detectLossyMarkdown("`<!-- code comment -->`")).toBeNull();
    expect(detectLossyMarkdown("a\\<!-- escaped comment -->")).toBeNull();
    expect(detectLossyMarkdown("Hello \\[^1\\]")).toBeNull();
    expect(detectLossyMarkdown("a\\<b>literal")).toBeNull();
    expect(detectLossyMarkdown("> - [x] done")).toBe("task_list");
    expect(detectLossyMarkdown("  - [ ] nested task")).toBe("task_list");
    expect(
      detectLossyMarkdown(
        "- Parent\n\n    ![Diagram](https://example.com/diagram.png)",
      ),
    ).toBe("image");
    expect(detectLossyMarkdown("- Parent\n\n    - [x] Nested task")).toBe(
      "task_list",
    );
    expect(
      detectLossyMarkdown(
        "- Parent\n\n      ![Code block image](https://example.com/a.png)",
      ),
    ).toBeNull();
    expect(
      detectLossyMarkdown(
        "- - -\n\n    ![Code after rule](https://example.com/a.png)",
      ),
    ).toBeNull();
    expect(
      detectLossyMarkdown(
        "- Parent\n\nParagraph\n\n    ![Code after list](https://example.com/a.png)",
      ),
    ).toBeNull();
    expect(
      detectLossyMarkdown("- Parent\n\n    ~~~ts\n    code\n    ~~~"),
    ).toBe("tilde_fence");
    expect(detectLossyMarkdown("![alt\nline](https://example.com/a.png)")).toBe(
      "image",
    );
    expect(detectLossyMarkdown("![alt][img-ref]")).toBe("image");
    expect(detectLossyMarkdown("#### Heading four")).toBeNull();
    expect(roundTripWysiwyg("#### Heading four")).toBe("#### Heading four");
    expect(roundTripWysiwyg("##### Heading five")).toBe("##### Heading five");
    expect(roundTripWysiwyg("###### Heading six")).toBe("###### Heading six");
  });

  test("opens normal B15 corpus Markdown in WYSIWYG without no-op onChange and preserves links, tables, code, and Unicode across mode toggles", async () => {
    const user = userEvent.setup();
    const corpus = [
      `Lab 🧪 👩‍🔬 by Inès Moreau at café with \\[draft notes\\] and [Source](almetia://highlight/${HIGHLIGHT_ID}?rel=supports).`,
      "",
      "| Name | Ref |",
      "| :--- | ---: |",
      `| A \\| B | [Doc](almetia://document/${DOCUMENT_ID}?rel=contradicts) |`,
      "",
      "```md",
      `[Literal](almetia://note/${NOTE_ID})`,
      "```",
    ].join("\n");

    const changes: string[] = [];
    const { container } = render(
      <MarkdownEditor
        aria-label="Note body"
        value={corpus}
        onChange={(next) => changes.push(next)}
        toolbar="full"
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(changes).toEqual([]);
    expect(container.querySelector("table")).not.toBeNull();
    expect(
      container.querySelector(
        `a[href="almetia://highlight/${HIGHLIGHT_ID}?rel=supports"]`,
      )?.textContent,
    ).toBe("Source");

    await user.click(screen.getByRole("button", { name: "Raw Markdown" }));
    const rawTextarea = screen.getByRole("textbox", { name: "Note body" });
    if (!(rawTextarea instanceof HTMLTextAreaElement)) {
      throw new Error("Expected raw mode textarea element");
    }
    expect(rawTextarea.value).toBe(corpus);
    expect(changes).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Rich editor" }));
    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(changes).toEqual([]);
  });

  test("opens CRLF and image Markdown in raw mode with lossy notice and preserves exact bytes without emitting onChange", () => {
    const crlfMarkdown = `Line one.\r\n\r\n[Source](almetia://highlight/${HIGHLIGHT_ID}?rel=supports)\r\n`;
    const changes: string[] = [];

    const { container, rerender } = render(
      <MarkdownEditor
        aria-label="CRLF note"
        documentKey="crlf-doc"
        value={crlfMarkdown}
        onChange={(next) => changes.push(next)}
      />,
    );

    const notice = within(container).getByRole("status");
    expect(notice.textContent).toContain("raw Markdown");
    expect(notice.textContent).toContain("CRLF");
    const textarea = screen.getByRole("textbox", { name: "CRLF note" });
    if (!(textarea instanceof HTMLTextAreaElement)) {
      throw new Error("Expected CRLF fallback textarea element");
    }
    expect(textarea.value).toBe(crlfMarkdown.replaceAll("\r\n", "\n"));
    expect(changes).toEqual([]);

    fireEvent.change(textarea, {
      target: {
        value: `Line one edited.\n\n[Source](almetia://highlight/${HIGHLIGHT_ID}?rel=supports)\n`,
      },
    });
    expect(changes.at(-1)).toBe(
      `Line one edited.\r\n\r\n[Source](almetia://highlight/${HIGHLIGHT_ID}?rel=supports)\r\n`,
    );

    const imageChanges: string[] = [];
    const imageMarkdown = "See ![Diagram](https://example.com/diagram.png)";
    rerender(
      <MarkdownEditor
        aria-label="CRLF note"
        documentKey="image-doc"
        value={imageMarkdown}
        onChange={(next) => imageChanges.push(next)}
      />,
    );
    expect(within(container).getByRole("status").textContent).toContain(
      "image syntax",
    );
    const imageBox = screen.getByRole("textbox", { name: "CRLF note" });
    if (!(imageBox instanceof HTMLTextAreaElement)) {
      throw new Error("Expected image fallback textarea element");
    }
    expect(imageBox.value).toBe(imageMarkdown);
    expect(imageChanges).toEqual([]);
  });

  test("roundTripWysiwyg strips unsafe links while preserving GFM tables, Unicode, escaped brackets, and canonical links", () => {
    const safeSample = [
      `Lab 🧪 👩‍🔬 by Inès Moreau at café with \\[draft notes\\] and [Source](almetia://highlight/${HIGHLIGHT_ID}?rel=supports).`,
      "",
      "| Name | Ref |",
      "| :--- | ---: |",
      `| A \\| B | [Doc](almetia://document/${DOCUMENT_ID}?rel=contradicts) |`,
    ].join("\n");
    const roundTripped = roundTripWysiwyg(safeSample);
    expect(roundTripped).toContain("Lab 🧪 👩‍🔬 by Inès Moreau at café");
    expect(roundTripped).toContain("\\[draft notes\\]");
    expect(roundTripped).toContain(
      `[Source](almetia://highlight/${HIGHLIGHT_ID}?rel=supports)`,
    );
    expect(roundTripped).toContain("A \\| B");
    expect(roundTripped).toContain(
      `[Doc](almetia://document/${DOCUMENT_ID}?rel=contradicts)`,
    );
    expect(roundTripWysiwyg(roundTripped)).toBe(roundTripped);

    const unsafeRoundTripped = roundTripWysiwyg(
      `[Bad](javascript:alert(1)) [Proto](//evil.example) [Good](almetia://note/${NOTE_ID})`,
    );
    expect(unsafeRoundTripped).not.toContain("javascript:");
    expect(unsafeRoundTripped).not.toContain("//evil.example");
    expect(unsafeRoundTripped).toContain(`[Good](almetia://note/${NOTE_ID})`);
  });

  test("strips unsafe link marks from Markdown input and syncs external value changes cleanly", async () => {
    const changes: string[] = [];
    const { container, rerender } = render(
      <MarkdownEditor
        aria-label="Body"
        documentKey="doc-1"
        value={`[Bad](javascript:alert(1)) [Proto](//evil.example) [Good](almetia://note/${NOTE_ID})`}
        onChange={(next) => changes.push(next)}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.querySelector('a[href^="//"]')).toBeNull();
    expect(container.querySelector('a[href=""]')).toBeNull();
    expect(
      container.querySelector(`a[href="almetia://note/${NOTE_ID}"]`),
    ).not.toBeNull();
    expect(changes).toEqual([]);

    rerender(
      <MarkdownEditor
        aria-label="Body"
        documentKey="doc-2"
        value="External second document body."
        onChange={(next) => changes.push(next)}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")?.textContent).toContain(
        "External second document body.",
      );
    });
    expect(changes).toEqual([]);
  });

  test("supports Mod-Enter submit shortcut in WYSIWYG and raw modes and suppresses @ TriggerMenu inside code [control:b04-mention-adapter]", async () => {
    const user = userEvent.setup();
    let submitted = 0;
    let latestValue = "Draft ";
    const mentionOpenStates: boolean[] = [];

    const mentions: MarkdownEditorMentionConfig = {
      items: [
        {
          value: `highlight:${HIGHLIGHT_ID}`,
          label: "Deep Modules Highlight",
          subtitle: "Designing Deep Modules",
          badge: "Highlight",
        },
      ],
      formatInsert: (item) => ({
        label: item.label,
        href: `almetia://highlight/${HIGHLIGHT_ID}?rel=supports`,
      }),
      onOpenChange: (open) => {
        mentionOpenStates.push(open);
      },
    };

    const { container } = render(
      <MarkdownEditor
        aria-label="Reflection"
        value={latestValue}
        onChange={(next) => {
          latestValue = next;
        }}
        toolbar="compact"
        mentions={mentions}
        onSubmitShortcut={() => {
          submitted += 1;
        }}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")).not.toBeNull();
    });

    const proseMirror = container.querySelector(".ProseMirror");
    expect(proseMirror).not.toBeNull();
    if (proseMirror !== null) {
      fireEvent.keyDown(proseMirror, {
        key: "Enter",
        code: "Enter",
        metaKey: true,
      });
    }
    expect(submitted).toBe(1);

    await user.click(screen.getByRole("button", { name: "Raw Markdown" }));
    const rawBox = screen.getByRole("textbox", { name: "Reflection" });
    if (!(rawBox instanceof HTMLTextAreaElement)) {
      throw new Error("Expected raw mode reflection textarea");
    }
    await act(async () => {
      fireEvent.keyDown(rawBox, {
        key: "Enter",
        code: "Enter",
        ctrlKey: true,
      });
    });
    expect(submitted).toBe(2);

    await act(async () => {
      fireEvent.change(rawBox, { target: { value: "Inside `code @deep`" } });
      rawBox.setSelectionRange(18, 18);
      fireEvent.select(rawBox);
    });
    expect(
      screen.queryByRole("option", { name: /Deep Modules Highlight/ }),
    ).toBeNull();
    expect(mentionOpenStates.at(-1) ?? false).toBe(false);
  });

  test("inserts canonical almetia:// link via WYSIWYG @ TriggerMenu button, supports single-step undo, and blocks @ inside WYSIWYG code", async () => {
    const user = userEvent.setup();
    let latestValue = "Check ";
    const mentions: MarkdownEditorMentionConfig = {
      items: [
        {
          value: `highlight:${HIGHLIGHT_ID}`,
          label: "Deep Modules",
          subtitle: "Designing Deep Modules",
          badge: "Highlight",
        },
      ],
      formatInsert: (item) => ({
        label: item.label,
        href: `almetia://highlight/${HIGHLIGHT_ID}?rel=supports`,
      }),
    };

    const { container, rerender } = render(
      <MarkdownEditor
        aria-label="WYSIWYG mentions"
        documentKey="mention-doc"
        value={latestValue}
        onChange={(next) => {
          latestValue = next;
        }}
        mentions={mentions}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")).not.toBeNull();
    });

    await user.click(screen.getByRole("button", { name: "Insert @ citation" }));
    const option = await screen.findByRole("option", { name: /Deep Modules/ });
    await user.click(option);

    await waitFor(() => {
      expect(latestValue).toContain(
        `[Deep Modules](almetia://highlight/${HIGHLIGHT_ID}?rel=supports)`,
      );
    });
    expect(
      container.querySelector(
        `a[href="almetia://highlight/${HIGHLIGHT_ID}?rel=supports"]`,
      )?.textContent,
    ).toBe("Deep Modules");

    const proseMirror = container.querySelector(".ProseMirror");
    expect(proseMirror).not.toBeNull();
    if (proseMirror !== null) {
      fireEvent.keyDown(proseMirror, {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
      });
    }
    await waitFor(() => {
      expect(
        container.querySelector(
          `a[href="almetia://highlight/${HIGHLIGHT_ID}?rel=supports"]`,
        ),
      ).toBeNull();
    });

    rerender(
      <MarkdownEditor
        aria-label="WYSIWYG mentions"
        documentKey="code-doc"
        value={"```ts\nconst x = 1;\n```"}
        onChange={(next) => {
          latestValue = next;
        }}
        mentions={mentions}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector("pre code")).not.toBeNull();
    });
    await user.click(screen.getByRole("button", { name: "Insert @ citation" }));
    expect(screen.queryByRole("option", { name: /Deep Modules/ })).toBeNull();
  });

  test("preserves rapid controlled typing without echo-queue loss, opens @ mentions at document start, and syncs aria-disabled [control:b04-echo-queue-mentions]", async () => {
    const user = userEvent.setup();
    const mentions: MarkdownEditorMentionConfig = {
      items: [
        {
          value: `note:${NOTE_ID}`,
          label: "Spaced Repetition Notes",
          badge: "Note",
        },
      ],
      formatInsert: (item) => ({
        label: item.label,
        href: `almetia://note/${NOTE_ID}`,
      }),
    };

    let latestValue = "";
    function ControlledHarness({ disabled }: { readonly disabled: boolean }) {
      const [val, setVal] = useState("");
      return (
        <MarkdownEditor
          aria-label="Controlled body"
          documentKey="rapid-doc"
          value={val}
          disabled={disabled}
          mentions={mentions}
          onChange={(next) => {
            latestValue = next;
            setVal(next);
          }}
        />
      );
    }

    const { rerender } = render(<ControlledHarness disabled={false} />);
    const box = await screen.findByRole("textbox", { name: "Controlled body" });
    await user.click(box);
    await user.type(box, "@Spaced", { skipClick: true });
    const option = await screen.findByRole("option", {
      name: /Spaced Repetition Notes/i,
    });
    expect(screen.queryByText("No matching targets.")).toBeNull();
    await user.click(option);
    await user.type(box, "Spacing multiplies retrieval strength.", {
      skipClick: true,
    });

    await waitFor(() => {
      expect(latestValue).toContain(
        `[Spaced Repetition Notes](almetia://note/${NOTE_ID})`,
      );
      expect(latestValue).toContain("Spacing multiplies retrieval strength.");
    });

    rerender(<ControlledHarness disabled={true} />);
    await waitFor(() => {
      expect(box.getAttribute("aria-disabled")).toBe("true");
      expect(box.getAttribute("contenteditable")).toBe("false");
    });
  });

  test("preserves focus and caret order across two sequential @ mentions and trailing text [control:markdown-sequential-mentions]", async () => {
    const user = userEvent.setup();
    const secondHighlightId = "33333333-3333-4333-8333-333333333302";
    const mentions: MarkdownEditorMentionConfig = {
      items: [
        {
          value: `highlight:${HIGHLIGHT_ID}`,
          label: "Spaced retrieval",
          badge: "Highlight",
        },
        {
          value: `highlight:${secondHighlightId}`,
          label: "Testing effect",
          badge: "Highlight",
        },
      ],
      formatInsert: (item) => {
        const id = item.value.replace(/^highlight:/, "");
        return {
          label: item.label,
          href: `almetia://highlight/${id}?rel=supports`,
        };
      },
    };

    let latestValue = "";
    function SequentialMentionHarness() {
      const [val, setVal] = useState("");
      return (
        <MarkdownEditor
          aria-label="Sequential mentions body"
          documentKey="sequential-mentions-doc"
          value={val}
          mentions={mentions}
          onChange={(next) => {
            latestValue = next;
            setVal(next);
          }}
        />
      );
    }

    render(<SequentialMentionHarness />);
    const box = await screen.findByRole("textbox", {
      name: "Sequential mentions body",
    });
    await user.click(box);
    await user.type(box, "Combining @Spaced", { skipClick: true });
    const firstOption = await screen.findByRole("option", {
      name: /Spaced retrieval/i,
    });
    await user.click(firstOption);
    expect(document.activeElement).toBe(box);

    await user.type(box, "with @Testing", { skipClick: true });
    const secondOption = await screen.findByRole("option", {
      name: /Testing effect/i,
    });
    await user.click(secondOption);
    expect(document.activeElement).toBe(box);

    await user.type(box, "explains durable recall.", { skipClick: true });

    await waitFor(() => {
      expect(latestValue).toBe(
        `Combining [Spaced retrieval](almetia://highlight/${HIGHLIGHT_ID}?rel=supports) with [Testing effect](almetia://highlight/${secondHighlightId}?rel=supports) explains durable recall.`,
      );
    });
  });

  test("keeps raw mode stable when lossy syntax is removed, hydrates ProseMirror on switch to rich mode, and switches to raw on async lossy load", async () => {
    const user = userEvent.setup();
    let latestValue = "Hello ![x](https://example.com/x.png) world";
    function ControlledLossyHarness() {
      const [val, setVal] = useState(latestValue);
      return (
        <MarkdownEditor
          aria-label="Lossy body"
          documentKey="lossy-raw-edit"
          value={val}
          onChange={(next) => {
            latestValue = next;
            setVal(next);
          }}
        />
      );
    }

    const { container, unmount } = render(<ControlledLossyHarness />);
    expect(
      container
        .querySelector('[data-slot="markdown-editor"]')
        ?.getAttribute("data-mode"),
    ).toBe("raw");

    const textarea = screen.getByRole("textbox", { name: "Lossy body" });
    fireEvent.change(textarea, {
      target: { value: "Hello brave new world" },
    });
    expect(latestValue).toBe("Hello brave new world");
    expect(
      container
        .querySelector('[data-slot="markdown-editor"]')
        ?.getAttribute("data-mode"),
    ).toBe("raw");

    await user.click(screen.getByRole("button", { name: "Rich editor" }));
    await waitFor(() => {
      expect(
        container
          .querySelector('[data-slot="markdown-editor"]')
          ?.getAttribute("data-mode"),
      ).toBe("wysiwyg");
      expect(container.querySelector(".ProseMirror")?.textContent).toBe(
        "Hello brave new world",
      );
    });
    unmount();

    const asyncChanges: string[] = [];
    const { container: asyncContainer, rerender: rerenderAsync } = render(
      <MarkdownEditor
        aria-label="Async body"
        documentKey="async-lossy"
        value=""
        onChange={(next) => asyncChanges.push(next)}
      />,
    );
    expect(
      asyncContainer
        .querySelector('[data-slot="markdown-editor"]')
        ?.getAttribute("data-mode"),
    ).toBe("wysiwyg");

    rerenderAsync(
      <MarkdownEditor
        aria-label="Async body"
        documentKey="async-lossy"
        value="Loaded ![diagram](https://example.com/d.png)"
        onChange={(next) => asyncChanges.push(next)}
      />,
    );
    await waitFor(() => {
      expect(
        asyncContainer
          .querySelector('[data-slot="markdown-editor"]')
          ?.getAttribute("data-mode"),
      ).toBe("raw");
    });
    expect(asyncChanges).toEqual([]);
  });

  test("requires explicit confirmation naming the loss before switching a lossy document to rich mode", async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    const { container } = render(
      <MarkdownEditor
        aria-label="Image note"
        documentKey="lossy-confirm-doc"
        value="Hello ![diagram](https://example.com/a.png)"
        onChange={(next) => changes.push(next)}
      />,
    );

    expect(
      container
        .querySelector('[data-slot="markdown-editor"]')
        ?.getAttribute("data-mode"),
    ).toBe("raw");

    await user.click(screen.getByRole("button", { name: "Rich editor" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("image syntax");
    expect(
      container
        .querySelector('[data-slot="markdown-editor"]')
        ?.getAttribute("data-mode"),
    ).toBe("raw");

    await user.click(
      screen.getByRole("button", { name: "Stay in raw Markdown" }),
    );
    expect(
      container
        .querySelector('[data-slot="markdown-editor"]')
        ?.getAttribute("data-mode"),
    ).toBe("raw");

    await user.click(screen.getByRole("button", { name: "Rich editor" }));
    await screen.findByRole("alertdialog");
    await user.click(
      screen.getByRole("button", { name: "Switch to rich editor" }),
    );
    await waitFor(() => {
      expect(
        container
          .querySelector('[data-slot="markdown-editor"]')
          ?.getAttribute("data-mode"),
      ).toBe("wysiwyg");
    });
    expect(changes).toEqual([]);
  });

  test("resets ProseMirror undo history when documentKey changes so undo never restores a previous document", async () => {
    const user = userEvent.setup();
    const docAChanges: string[] = [];
    const docBChanges: string[] = [];

    const { container, rerender } = render(
      <MarkdownEditor
        aria-label="Switched note"
        documentKey="doc-a"
        value="Alpha"
        onChange={(next) => docAChanges.push(next)}
      />,
    );

    const box = await screen.findByRole("textbox", { name: "Switched note" });
    await user.click(box);
    const textNode = box.querySelector("p")?.firstChild;
    const sel = window.getSelection();
    if (sel !== null && textNode !== null && textNode !== undefined) {
      const range = document.createRange();
      range.setStart(textNode, textNode.textContent?.length ?? 0);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    }
    await user.type(box, " edited", { skipClick: true });
    await waitFor(() => {
      expect(docAChanges.at(-1)).toBe("Alpha edited");
    });

    rerender(
      <MarkdownEditor
        aria-label="Switched note"
        documentKey="doc-b"
        value="Beta"
        onChange={(next) => docBChanges.push(next)}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")?.textContent).toBe("Beta");
    });

    const proseMirror = container.querySelector(".ProseMirror");
    expect(proseMirror).not.toBeNull();
    if (proseMirror !== null) {
      fireEvent.keyDown(proseMirror, {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
      });
    }

    expect(container.querySelector(".ProseMirror")?.textContent).toBe("Beta");
    expect(docBChanges).toEqual([]);
  });

  test("applies an external reset to a previously emitted value after a batched a -> ab -> a round-trip", async () => {
    const user = userEvent.setup();
    const emitted: string[] = [];
    function ResetHarness() {
      const [val, setVal] = useState("a");
      return (
        <div>
          <MarkdownEditor
            aria-label="Resettable note"
            documentKey="reset-doc"
            value={val}
            onChange={(next) => {
              emitted.push(next);
              if (next === "a") {
                setVal(next);
              }
            }}
          />
          <button
            type="button"
            onClick={() => {
              setVal("ab");
            }}
          >
            Reset to ab
          </button>
        </div>
      );
    }

    const { container } = render(<ResetHarness />);
    const box = await screen.findByRole("textbox", { name: "Resettable note" });
    await user.click(box);

    const textNode = box.querySelector("p")?.firstChild;
    const sel = window.getSelection();
    if (sel !== null && textNode !== null && textNode !== undefined) {
      const range = document.createRange();
      range.setStart(textNode, textNode.textContent?.length ?? 0);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    await user.type(box, "b", { skipClick: true });
    await waitFor(() => {
      expect(emitted).toEqual(["ab"]);
    });
    await act(async () => {
      fireEvent.keyDown(box, { key: "z", code: "KeyZ", ctrlKey: true });
    });

    await waitFor(() => {
      expect(emitted).toEqual(["ab", "a"]);
      expect(container.querySelector(".ProseMirror")?.textContent).toBe("a");
    });

    await user.click(screen.getByRole("button", { name: "Reset to ab" }));
    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")?.textContent).toBe("ab");
    });
  });

  test("enforces maxLength at the ProseMirror transaction boundary so visible content and emitted Markdown match", async () => {
    const user = userEvent.setup();
    let latestValue = "";
    function BoundedHarness() {
      const [val, setVal] = useState("");
      return (
        <MarkdownEditor
          aria-label="Bounded note"
          documentKey="bounded-doc"
          maxLength={3}
          value={val}
          onChange={(next) => {
            latestValue = next;
            setVal(next);
          }}
        />
      );
    }

    const { container } = render(<BoundedHarness />);
    const box = await screen.findByRole("textbox", { name: "Bounded note" });
    await user.click(box);
    await user.type(box, "abcd", { skipClick: true });

    await waitFor(() => {
      expect(latestValue).toBe("abc");
      expect(container.querySelector(".ProseMirror")?.textContent).toBe("abc");
    });
  });

  test("closes Link popover when disabled and percent-encodes whitespace or parentheses in applied destinations", async () => {
    const user = userEvent.setup();
    expect(transformMarkdownUrl("https://example.invalid/a b")).toBe(
      "https://example.invalid/a%20b",
    );
    expect(transformMarkdownUrl("https://example.invalid/a(b)")).toBe(
      "https://example.invalid/a%28b%29",
    );

    const changes: string[] = [];
    const { container, rerender } = render(
      <MarkdownEditor
        aria-label="Link note"
        documentKey="link-popover-doc"
        value="hello"
        disabled={false}
        onChange={(next) => changes.push(next)}
      />,
    );

    const box = await screen.findByRole("textbox", { name: "Link note" });
    await user.click(box);
    const textNode = box.querySelector("p")?.firstChild;
    const sel = window.getSelection();
    if (sel !== null && textNode !== null && textNode !== undefined) {
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, textNode.textContent?.length ?? 0);
      sel.removeAllRanges();
      sel.addRange(range);
      fireEvent.mouseUp(box);
    }

    await user.click(screen.getByRole("button", { name: "Insert link" }));
    const urlInput = await screen.findByRole("textbox", {
      name: "Link destination URL",
    });
    await act(async () => {
      fireEvent.change(urlInput, {
        target: { value: "https://example.invalid/a b" },
      });
    });

    await act(async () => {
      rerender(
        <MarkdownEditor
          aria-label="Link note"
          documentKey="link-popover-doc"
          value="hello"
          disabled={true}
          onChange={(next) => changes.push(next)}
        />,
      );
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("textbox", { name: "Link destination URL" }),
      ).toBeNull();
    });
    expect(changes).toEqual([]);
    expect(container.querySelector("a")).toBeNull();
  });

  test("seals undo history before mention insertion so one undo restores the typed @query", async () => {
    const user = userEvent.setup();
    const mentions: MarkdownEditorMentionConfig = {
      items: [
        {
          value: `note:${NOTE_ID}`,
          label: "Spaced Repetition Notes",
          badge: "Note",
        },
      ],
      formatInsert: (item) => ({
        label: item.label,
        href: `almetia://note/${NOTE_ID}`,
      }),
    };

    function MentionUndoHarness() {
      const [val, setVal] = useState("");
      return (
        <MarkdownEditor
          aria-label="Mention undo body"
          documentKey="mention-undo-doc"
          value={val}
          mentions={mentions}
          onChange={setVal}
        />
      );
    }

    const { container } = render(<MentionUndoHarness />);
    const box = await screen.findByRole("textbox", {
      name: "Mention undo body",
    });
    await user.click(box);
    await user.type(box, "See @Spaced", { skipClick: true });
    const option = await screen.findByRole("option", {
      name: /Spaced Repetition Notes/i,
    });
    await user.click(option);

    await waitFor(() => {
      expect(
        container.querySelector(`a[href="almetia://note/${NOTE_ID}"]`),
      ).not.toBeNull();
    });

    const proseMirror = container.querySelector(".ProseMirror");
    expect(proseMirror).not.toBeNull();
    if (proseMirror !== null) {
      fireEvent.keyDown(proseMirror, {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
      });
    }

    await waitFor(() => {
      expect(
        container.querySelector(`a[href="almetia://note/${NOTE_ID}"]`),
      ).toBeNull();
      expect(container.querySelector(".ProseMirror")?.textContent).toBe(
        "See @Spaced",
      );
    });
  });

  test("suppresses raw @ citations inside indented code, multiline backtick spans, and Markdown link labels", async () => {
    const user = userEvent.setup();
    const mentions: MarkdownEditorMentionConfig = {
      items: [
        {
          value: `note:${NOTE_ID}`,
          label: "Spaced Repetition Notes",
          badge: "Note",
        },
      ],
      formatInsert: (item) => ({
        label: item.label,
        href: `almetia://note/${NOTE_ID}`,
      }),
    };

    const cases = [
      { text: "    const x = 1;", cursor: 14 },
      { text: "- Parent\n\n      const x = 1;", cursor: 24 },
      { text: "Start `line one\nline two` end", cursor: 20 },
      { text: "See [link label](https://example.com) tail", cursor: 10 },
      { text: "See [link label](https://example.com) tail", cursor: 25 },
    ];

    for (const [idx, item] of cases.entries()) {
      const { unmount } = render(
        <MarkdownEditor
          aria-label={`Raw cursor guard ${idx}`}
          documentKey={`raw-guard-${idx}`}
          defaultMode="raw"
          value={item.text}
          mentions={mentions}
          onChange={() => {}}
        />,
      );
      const box = screen.getByRole("textbox", {
        name: `Raw cursor guard ${idx}`,
      });
      if (!(box instanceof HTMLTextAreaElement)) {
        throw new Error("Expected raw textarea");
      }
      box.focus();
      box.setSelectionRange(item.cursor, item.cursor);
      await user.click(
        screen.getByRole("button", { name: "Insert @ citation" }),
      );
      expect(
        screen.queryByRole("option", { name: /Spaced Repetition Notes/i }),
      ).toBeNull();
      unmount();
    }

    const allowedCases = [
      "See [link label](https://example.com) tail ",
      "- Parent\n\n    continuation ",
    ];

    for (const [idx, allowedText] of allowedCases.entries()) {
      const { unmount } = render(
        <MarkdownEditor
          aria-label={`Raw cursor allowed ${idx}`}
          documentKey={`raw-guard-allowed-${idx}`}
          defaultMode="raw"
          value={allowedText}
          mentions={mentions}
          onChange={() => {}}
        />,
      );
      const allowedBox = screen.getByRole("textbox", {
        name: `Raw cursor allowed ${idx}`,
      });
      if (!(allowedBox instanceof HTMLTextAreaElement)) {
        throw new Error("Expected allowed raw textarea");
      }
      allowedBox.focus();
      allowedBox.setSelectionRange(
        allowedBox.value.length,
        allowedBox.value.length,
      );
      await user.click(
        screen.getByRole("button", { name: "Insert @ citation" }),
      );
      expect(
        await screen.findByRole("option", { name: /Spaced Repetition Notes/i }),
      ).toBeTruthy();
      unmount();
    }
  });

  test("ignores Mod-Enter submit shortcut during IME composition, key repeat, or disabled state in raw and rich modes", async () => {
    let submitted = 0;
    const { container, rerender } = render(
      <MarkdownEditor
        aria-label="Shortcut guarded"
        documentKey="shortcut-guard-raw"
        defaultMode="raw"
        value="Draft"
        onChange={() => {}}
        onSubmitShortcut={() => {
          submitted += 1;
        }}
      />,
    );

    const rawBox = screen.getByRole("textbox", { name: "Shortcut guarded" });
    fireEvent.keyDown(rawBox, {
      key: "Enter",
      code: "Enter",
      metaKey: true,
      repeat: true,
    });
    const composingEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEvent, "isComposing", { value: true });
    await act(async () => {
      rawBox.dispatchEvent(composingEvent);
    });
    expect(submitted).toBe(0);

    fireEvent.keyDown(rawBox, {
      key: "Enter",
      code: "Enter",
      metaKey: true,
    });
    expect(submitted).toBe(1);

    rerender(
      <MarkdownEditor
        aria-label="Shortcut guarded"
        documentKey="shortcut-guard-rich"
        defaultMode="wysiwyg"
        value="Draft"
        onChange={() => {}}
        onSubmitShortcut={() => {
          submitted += 1;
        }}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector(".ProseMirror")).not.toBeNull();
    });
    const proseMirror = container.querySelector(".ProseMirror");
    if (proseMirror !== null) {
      fireEvent.keyDown(proseMirror, {
        key: "Enter",
        code: "Enter",
        metaKey: true,
        repeat: true,
      });
    }
    expect(submitted).toBe(1);

    rerender(
      <MarkdownEditor
        aria-label="Shortcut guarded"
        documentKey="shortcut-guard-rich"
        defaultMode="wysiwyg"
        disabled={true}
        value="Draft"
        onChange={() => {}}
        onSubmitShortcut={() => {
          submitted += 1;
        }}
      />,
    );
    if (proseMirror !== null) {
      fireEvent.keyDown(proseMirror, {
        key: "Enter",
        code: "Enter",
        metaKey: true,
      });
    }
    expect(submitted).toBe(1);
  });

  test("renders inline and display KaTeX math, Mermaid diagrams, safe sup/sub, and resolved almetia-media images while keeping currency plain and blocking unsafe HTML [criterion:B08-UI-1] [prop:b08-web-reader-render]", async () => {
    const user = userEvent.setup();
    const mediaId = "11111111-1111-4111-8111-111111111111";
    const md = [
      "Runtime is $O(n \\log n)$ and price is $5 and $10 today.",
      "",
      "Matrix O(n<sup>9/4</sup>) and D<sub>1</sub> with <script>alert(1)</script>.",
      "",
      "$$",
      "\\begin{aligned}",
      "= \\frac{1}{2} * 2 * 123 \\\\ = 123",
      "\\end{aligned}",
      "$$",
      "",
      "```mermaid",
      "graph TD",
      "  A[Input] --> B[FFT]",
      "```",
      "",
      `![Cached FFT](almetia-media:${mediaId})`,
      "",
      `[Blocked media link](almetia-media:${mediaId})`,
    ].join("\n");

    const { container } = render(
      <MarkdownContent
        content={md}
        resolveMediaUrl={(id) =>
          id === mediaId
            ? "https://storage.almetia.test/object/sign/document-media/fft.png"
            : null
        }
      />,
    );

    expect(container.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(
      2,
    );
    expect(container.textContent).toContain("price is $5 and $10 today.");
    expect(container.querySelector("sup")?.textContent).toBe("9/4");
    expect(container.querySelector("sub")?.textContent).toBe("1");
    expect(container.querySelector("script")).toBeNull();

    const diagram = container.querySelector('[data-slot="mermaid-diagram"]');
    expect(diagram).not.toBeNull();
    const diagramSvg = diagram?.querySelector(
      '[data-slot="mermaid-diagram-canvas"] svg',
    );
    expect(diagramSvg).not.toBeNull();
    const styleText = diagramSvg?.querySelector("style")?.textContent ?? "";
    expect(styleText).not.toContain("@import");
    expect(styleText).not.toContain("fonts.googleapis.com");
    expect(styleText).not.toContain("display=swap");
    expect(styleText).toContain("--_text:");
    expect(styleText).toContain("--_node-fill:");

    await user.click(
      screen.getByRole("button", { name: "Show Mermaid source" }),
    );
    expect(
      diagram?.querySelector("code.language-mermaid")?.textContent,
    ).toContain("A[Input] --> B[FFT]");

    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe(
      "https://storage.almetia.test/object/sign/document-media/fft.png",
    );
    expect(container.querySelector(`a[href^="almetia-media:"]`)).toBeNull();
  });

  test("renders standalone MathFormula and falls back cleanly on invalid Mermaid syntax [criterion:B08-UI-1]", () => {
    const { container: mathContainer } = render(
      <MathFormula latex="E = mc^2" displayMode />,
    );
    expect(
      mathContainer.querySelector('[data-slot="math-block"] .katex'),
    ).not.toBeNull();

    const { container: badMermaid } = render(
      <MermaidDiagram code="not valid mermaid syntax %%%" />,
    );
    expect(
      badMermaid.querySelector('[data-slot="mermaid-diagram-fallback"]'),
    ).not.toBeNull();
  });

  test("renders Cloze deletions in masked and revealed modes with nested KaTeX braces and keeps PassageContent math rich while preserving literal Markdown syntax [criterion:B08-UI-1]", () => {
    const clozeMarkdown =
      "Bound is {{c1::$O(n \\cdot \\log(n)^{1+\\epsilon})$}} vs O(n<sup>9/4</sup>).";
    const { container: masked } = render(
      <MarkdownContent content={clozeMarkdown} clozeMode="masked" />,
    );
    expect(masked.querySelector('[data-slot="cloze-blank"]')?.textContent).toBe(
      "[...]",
    );
    expect(masked.querySelector("sup")?.textContent).toBe("9/4");
    expect(masked.querySelector(".katex")).toBeNull();

    const { container: revealed } = render(
      <MarkdownContent content={clozeMarkdown} clozeMode="revealed" />,
    );
    const revealPill = revealed.querySelector('[data-slot="cloze-reveal"]');
    expect(revealPill).not.toBeNull();
    expect(revealPill?.querySelector(".katex")).not.toBeNull();

    const { container: passage } = render(
      <blockquote>
        <PassageContent text="Literal **stars** with $O(n \\log n)$, O(n<sup>9/4</sup>), and $5 and $10." />
      </blockquote>,
    );
    expect(passage.querySelector("strong")).toBeNull();
    expect(passage.textContent).toContain("Literal **stars**");
    expect(passage.textContent).toContain("$5 and $10.");
    expect(passage.querySelector(".katex")).not.toBeNull();
    expect(passage.querySelector("sup")?.textContent).toBe("9/4");
  });

  test("strips external url(...) paint servers in MermaidDiagram, parses math after currency or escaped $, and guards LaTeX in detectLossyMarkdown", () => {
    const { container: mermaidContainer } = render(
      <MermaidDiagram
        code={[
          "graph TD",
          "  A[Node] --> B[Target]",
          '  style A fill:url("https://attacker.example/a\'b"),stroke:url("https://attacker.example/a)b")',
          "  classDef evil fill:\\\\75 rl(https://attacker.example/double) url(https://attacker.example/trigger)",
          "  class B evil",
        ].join("\n")}
      />,
    );
    expect(mermaidContainer.innerHTML).not.toContain("attacker.example");
    expect(mermaidContainer.innerHTML).not.toContain("\\75");

    const { container: currencyMd } = render(
      <MarkdownContent content="Price is $5 and $O(n)$ end. Escaped \$5 and $O(n^2)$ end." />,
    );
    expect(currencyMd.querySelectorAll(".katex")).toHaveLength(2);
    expect(currencyMd.textContent).toContain("Price is $5 and");

    const { container: currencyPassage } = render(
      <PassageContent text="Price is $5 and $O(n)$ end. Escaped \$5 and $O(n^2)$ end." />,
    );
    expect(currencyPassage.querySelectorAll(".katex")).toHaveLength(2);
    expect(currencyPassage.textContent).toContain("Price is $5 and");

    expect(detectLossyMarkdown("Formula $a_1 + b_2$ here.")).toBe("math");
    expect(detectLossyMarkdown("$$\n\\frac{1}{2}\n$$")).toBe("math");
    expect(detectLossyMarkdown("Costs $5 and $10.")).toBeNull();

    const codeCloze =
      "Run `{{c1::git status}}` or:\n\n```bash\n{{c2::git diff --staged}}\n```";
    const { container: maskedCode } = render(
      <MarkdownContent content={codeCloze} clozeMode="masked" />,
    );
    expect(maskedCode.textContent).not.toContain("git status");
    expect(maskedCode.textContent).not.toContain("git diff --staged");
    expect(maskedCode.querySelectorAll("code").length).toBe(2);
    expect(
      maskedCode.querySelectorAll('[data-slot="cloze-blank"]').length,
    ).toBe(2);

    const { container: revealedCode } = render(
      <MarkdownContent content={codeCloze} clozeMode="revealed" />,
    );
    expect(revealedCode.textContent).toContain("git status");
    expect(revealedCode.textContent).toContain("git diff --staged");
    expect(
      revealedCode.querySelectorAll('code [data-slot="cloze-reveal"]').length,
    ).toBe(2);

    const mathCloze =
      "Energy $E={{c1::mc^2}}$ and:\n\n$$\n\\frac{{{c2::a + b}}}{2}\n$$";
    const { container: maskedMath } = render(
      <MarkdownContent content={mathCloze} clozeMode="masked" />,
    );
    expect(maskedMath.textContent).not.toContain("mc");
    expect(maskedMath.textContent).not.toContain("a + b");
    expect(maskedMath.textContent).toContain("[...]");
    expect(maskedMath.querySelectorAll(".katex").length).toBe(2);

    const { container: revealedMath } = render(
      <MarkdownContent content={mathCloze} clozeMode="revealed" />,
    );
    expect(revealedMath.textContent).toContain("mc");
    expect(revealedMath.textContent).toContain("a + b");
    expect(revealedMath.textContent).not.toContain("{{c1::");
    expect(revealedMath.querySelectorAll(".katex").length).toBe(2);

    const multilineCloze =
      "Example `{{c1::literal` and:\r\n\r\n{{c1::first secret\r\n\r\nsecond secret\r\n\r\n- hidden item}}";
    const { container: maskedMulti } = render(
      <MarkdownContent content={multilineCloze} clozeMode="masked" />,
    );
    expect(maskedMulti.textContent).toContain("{{c1::literal");
    expect(maskedMulti.textContent).not.toContain("first secret");
    expect(maskedMulti.textContent).not.toContain("second secret");
    expect(maskedMulti.textContent).not.toContain("hidden item");
    expect(
      maskedMulti.querySelector('[data-slot="cloze-blank"]')?.textContent,
    ).toBe("[...]");

    const { container: revealedMulti } = render(
      <MarkdownContent content={multilineCloze} clozeMode="revealed" />,
    );
    expect(revealedMulti.textContent).toContain("{{c1::literal");
    expect(revealedMulti.textContent).toContain("first secret");
    expect(revealedMulti.textContent).toContain("second secret");
    expect(revealedMulti.textContent).toContain("hidden item");
    expect(revealedMulti.querySelector("li")?.textContent).toBe("hidden item");
    expect(
      revealedMulti.querySelectorAll('[data-slot="cloze-reveal"]').length,
    ).toBe(2);

    const fenceLikeAndEscapedTickCloze = [
      "```inline```",
      "",
      "Escaped \\` before {{c1::first secret",
      "with `code`",
      "",
      "second secret}}",
    ].join("\n");
    const { container: maskedEdgeCloze } = render(
      <MarkdownContent
        content={fenceLikeAndEscapedTickCloze}
        clozeMode="masked"
      />,
    );
    expect(maskedEdgeCloze.textContent).not.toContain("first secret");
    expect(maskedEdgeCloze.textContent).not.toContain("second secret");
    expect(
      maskedEdgeCloze.querySelector('[data-slot="cloze-blank"]')?.textContent,
    ).toBe("[...]");

    const { container: revealedEdgeCloze } = render(
      <MarkdownContent
        content={fenceLikeAndEscapedTickCloze}
        clozeMode="revealed"
      />,
    );
    expect(revealedEdgeCloze.textContent).toContain("first secret");
    expect(revealedEdgeCloze.textContent).toContain("second secret");
    expect(revealedEdgeCloze.textContent).not.toContain("{{c1::");
    expect(revealedEdgeCloze.textContent).not.toContain("}}");

    const mediaId = "22222222-2222-4222-8222-222222222222";
    const { container: imgView, rerender: rerenderImg } = render(
      <MarkdownContent
        content={`![Chart](almetia-media:${mediaId})`}
        resolveMediaUrl={() => "https://storage.almetia.test/sign/v1.png"}
      />,
    );
    const imgEl = imgView.querySelector("img");
    expect(imgEl).not.toBeNull();
    if (imgEl !== null) {
      fireEvent.error(imgEl);
    }
    expect(imgView.querySelector("img")).toBeNull();
    expect(
      imgView.querySelector('[data-slot="markdown-media-placeholder"]'),
    ).not.toBeNull();
    rerenderImg(
      <MarkdownContent
        content={`![Chart](almetia-media:${mediaId})`}
        resolveMediaUrl={() => "https://storage.almetia.test/sign/v2.png"}
      />,
    );
    expect(imgView.querySelector("img")?.getAttribute("src")).toBe(
      "https://storage.almetia.test/sign/v2.png",
    );
  });
});
