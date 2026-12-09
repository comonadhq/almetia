import { describe, expect, test } from "bun:test";
import { getSchema } from "@tiptap/core";
import { TableKit } from "@tiptap/extension-table/kit";
import { Markdown, MarkdownManager } from "@tiptap/markdown";
import { history, undo, undoDepth } from "@tiptap/pm/history";
import { EditorState } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { resetEditorStateHistory } from "@/editor-webview/entry";
import { GEIST_MOBILE_TOKENS } from "@/theme/geist-tokens.generated";
import {
  buildMobileTiptapWebViewHtml,
  buildWebViewCommandScript,
  collectMarkdownDefinitions,
  detectLossyMarkdown,
  extractClozePlaceholders,
  formatClozePlaceholdersAsText,
  formatLossyMarkdownNotice,
  formatLossySwitchWarning,
  isAllowedMarkdownUrl,
  parseAlmetiaMarkdownUri,
  parseMobileMarkdownAst,
  parseMobileMediaUri,
  parseWebViewMessage,
  resolveWebViewSyncDecision,
  shouldAllowWebViewNavigation,
  splitClozePlaceholderText,
  splitClozeSegments,
  transformMarkdownUrl,
} from "./markdown-helpers";
import {
  MOBILE_EDITOR_BUNDLE_SOURCE_HASH,
  MOBILE_EDITOR_WEBVIEW_JS,
} from "./tiptap-webview-bundle.generated";

const DOC_UUID = "11111111-1111-4111-8111-111111111111";
const MEDIA_UUID = "22222222-2222-4222-8222-222222222222";

describe("B13 mobile Markdown AST and WebView Tiptap helpers [control:b13-mobile-markdown]", () => {
  test("parses almetia:// URIs, blocks unsafe schemes, and parses almetia-media refs [criterion:B13-MD-1]", () => {
    expect(
      parseAlmetiaMarkdownUri(`almetia://document/${DOC_UUID.toUpperCase()}`),
    ).toEqual({
      entityType: "document",
      entityId: DOC_UUID,
      relation: "backlink",
      href: `almetia://document/${DOC_UUID}`,
    });
    expect(
      parseAlmetiaMarkdownUri(`almetia://highlight/${DOC_UUID}?rel=supports`),
    ).toEqual({
      entityType: "highlight",
      entityId: DOC_UUID,
      relation: "supports",
      href: `almetia://highlight/${DOC_UUID}?rel=supports`,
    });
    expect(parseAlmetiaMarkdownUri("almetia://document/not-a-uuid")).toBeNull();

    expect(isAllowedMarkdownUrl(`almetia://note/${DOC_UUID}`)).toBe(true);
    expect(isAllowedMarkdownUrl("https://almetia.com/docs")).toBe(true);
    expect(isAllowedMarkdownUrl("mailto:support@comonad.co.uk")).toBe(true);
    expect(isAllowedMarkdownUrl("#section-1")).toBe(true);
    expect(isAllowedMarkdownUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedMarkdownUrl("data:text/html,<h1>x</h1>")).toBe(false);
    expect(isAllowedMarkdownUrl("file:///etc/passwd")).toBe(false);
    expect(transformMarkdownUrl("//evil.example/path")).toBe("");
    expect(parseMobileMediaUri(`almetia-media:${MEDIA_UUID}`)).toBe(MEDIA_UUID);
    expect(parseMobileMediaUri("https://example.com/a.png")).toBeNull();
  });

  test("parses GFM tables, lists, code, blockquotes, links, images, and Cloze tokens natively [criterion:B13-MD-1]", () => {
    const md = [
      "# Heading",
      "",
      "> Quote with **bold** and `code` and [Ref](almetia://note/" +
        DOC_UUID +
        ")",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "- [x] Done item",
      "- [ ] Open item",
      "",
      `![Diagram](almetia-media:${MEDIA_UUID})`,
      "",
      "```ts",
      "const x = 1;",
      "```",
    ].join("\n");
    const ast = parseMobileMarkdownAst(md);
    const types = ast.children.map((node) => node.type);
    expect(types).toEqual([
      "heading",
      "blockquote",
      "table",
      "list",
      "paragraph",
      "code",
    ]);

    expect(
      splitClozeSegments(
        "Capital of France is {{c1::Paris::city}} in {{c2::Europe}}.",
      ),
    ).toEqual([
      { kind: "text", value: "Capital of France is " },
      { kind: "cloze", value: "Paris", hint: "city" },
      { kind: "text", value: " in " },
      { kind: "cloze", value: "Europe" },
      { kind: "text", value: "." },
    ]);
  });

  test("detects all lossy Markdown constructs while ignoring fenced and inline code [criterion:B13-MD-2]", () => {
    expect(
      detectLossyMarkdown("Plain **bold** and [link](https://a.com)"),
    ).toBeNull();
    expect(detectLossyMarkdown("a\r\nb")).toBe("crlf");
    expect(detectLossyMarkdown("~~~\ncode\n~~~")).toBe("tilde_fence");
    expect(detectLossyMarkdown("![alt](almetia-media:123)")).toBe("image");
    expect(detectLossyMarkdown("<span>raw</span>")).toBe("html");
    expect(detectLossyMarkdown("Formula $x^2$ here")).toBe("math");
    expect(detectLossyMarkdown("Ref[^1]")).toBe("footnote");
    expect(detectLossyMarkdown("[a][ref]\n\n[ref]: https://a.com")).toBe(
      "reference_link",
    );
    expect(detectLossyMarkdown("- [x] Check")).toBe("task_list");

    expect(detectLossyMarkdown("Costs $5 and $10.")).toBeNull();
    expect(detectLossyMarkdown("![alt][ref]\n\n[ref]: https://a.com")).toBe(
      "image",
    );
    expect(detectLossyMarkdown("<!-- hidden -->")).toBe("html");
    expect(detectLossyMarkdown("> - [x] Quoted task")).toBe("task_list");
    expect(detectLossyMarkdown("1. [x] Ordered task")).toBe("task_list");
    expect(detectLossyMarkdown("> 2) [ ] Quoted ordered task")).toBe(
      "task_list",
    );

    expect(
      detectLossyMarkdown(
        "```\n<span>ignored</span>\n![img](x)\n```\n`<span>ok</span>`",
      ),
    ).toBeNull();

    expect(formatLossyMarkdownNotice("crlf")).toContain("CRLF");
    expect(formatLossySwitchWarning("math")).toContain("Rich mode");
  });

  test("detects multiline images and multiline HTML via the Markdown AST while ignoring fenced and indented code [criterion:B13-MD-2]", () => {
    expect(
      detectLossyMarkdown("![diagram](\n  https://example.com/image.png\n)"),
    ).toBe("image");
    expect(
      detectLossyMarkdown(
        '![diagram](\n  https://example.com/image.png\n  "Caption"\n)',
      ),
    ).toBe("image");
    expect(
      detectLossyMarkdown(
        "[diagram]: https://example.com/image.png\n\n![diagram]",
      ),
    ).toBe("image");
    expect(detectLossyMarkdown("<!--\nmultiline comment\n-->")).toBe("html");
    expect(
      detectLossyMarkdown(
        "```\n![diagram](\n  https://example.com/image.png\n)\n```\n\n    ![indented](\n      https://example.com/image.png\n    )",
      ),
    ).toBeNull();
    expect(detectLossyMarkdown("    ~~~\n    indented tildes\n")).toBeNull();
  });

  test("builds CSP-locked offline WebView HTML, validates bridge messages, and round-trips Tiptap Markdown [criterion:B13-MD-2]", () => {
    expect(MOBILE_EDITOR_BUNDLE_SOURCE_HASH).toMatch(/^[0-9a-f]{64}$/);
    expect(MOBILE_EDITOR_WEBVIEW_JS.length).toBeGreaterThan(10_000);

    const html = buildMobileTiptapWebViewHtml({
      initialMarkdown: "Hello **world** </SCRIPT>",
      documentKey: "note-1",
      placeholder: "Write...",
      scheme: "dark",
      tokens: GEIST_MOBILE_TOKENS.dark,
      bundleJs: MOBILE_EDITOR_WEBVIEW_JS,
      editable: true,
      minHeight: 140,
      maxLength: 5000,
    });
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain(GEIST_MOBILE_TOKENS.dark.colors.surface);
    expect(html.toLowerCase()).not.toContain("hello **world** </script>");

    expect(shouldAllowWebViewNavigation("about:blank")).toBe(true);
    expect(shouldAllowWebViewNavigation("https://example.com")).toBe(false);
    expect(shouldAllowWebViewNavigation("javascript:alert(1)")).toBe(false);

    expect(
      parseWebViewMessage(
        JSON.stringify({ type: "change", markdown: "Hi", seq: 1 }),
      ),
    ).toEqual({ type: "change", markdown: "Hi", seq: 1 });
    expect(parseWebViewMessage("{not-json")).toBeNull();
    expect(parseWebViewMessage(JSON.stringify({ type: "evil" }))).toBeNull();

    const script = buildWebViewCommandScript({
      type: "command",
      name: "insertCitation",
      payload: { href: `almetia://note/${DOC_UUID}`, label: "</script>Note" },
    });
    expect(script).not.toContain("</script>");

    const manager = new MarkdownManager({
      extensions: [
        StarterKit.configure({
          heading: { levels: [1, 2, 3, 4, 5, 6] },
          link: {
            openOnClick: false,
            protocols: [
              { scheme: "almetia", optionalSlashes: false },
              "http",
              "https",
              "mailto",
            ],
            isAllowedUri: (url) => isAllowedMarkdownUrl(url),
          },
        }),
        TableKit,
        Markdown.configure({
          indentation: { style: "space", size: 2 },
          markedOptions: { gfm: true },
        }),
      ],
      markedOptions: { gfm: true },
    });
    const roundTripped = manager.serialize(
      manager.parse(`**Strong** and [Source](almetia://note/${DOC_UUID})`),
    );
    expect(roundTripped).toContain("**Strong**");
    expect(roundTripped).toContain(`almetia://note/${DOC_UUID}`);
  });

  test("forces WebView sync when documentKey changes to an empty draft while suppressing same-document echoes [criterion:B13-MD-2]", () => {
    const afterFirstDoc = resolveWebViewSyncDecision(
      {
        syncedDocKey: "reflect-1",
        syncedValue: "First reflection",
        pendingEmitted: [],
      },
      { documentKey: "reflect-2", value: "" },
    );
    expect(afterFirstDoc.shouldSync).toBe(true);
    expect(afterFirstDoc.nextState).toEqual({
      syncedDocKey: "reflect-2",
      syncedValue: "",
      pendingEmitted: [],
    });

    const echoDecision = resolveWebViewSyncDecision(
      {
        syncedDocKey: "reflect-2",
        syncedValue: "Typed",
        pendingEmitted: ["Typed"],
      },
      { documentKey: "reflect-2", value: "Typed" },
    );
    expect(echoDecision.shouldSync).toBe(false);
    expect(echoDecision.nextState.pendingEmitted).toEqual([]);

    const unchangedDecision = resolveWebViewSyncDecision(
      echoDecision.nextState,
      { documentKey: "reflect-2", value: "Typed" },
    );
    expect(unchangedDecision.shouldSync).toBe(false);

    const externalUpdate = resolveWebViewSyncDecision(echoDecision.nextState, {
      documentKey: "reflect-2",
      value:
        "Typed [Source](almetia://highlight/11111111-1111-4111-8111-111111111111)",
    });
    expect(externalUpdate.shouldSync).toBe(true);
  });

  test("masks cloze spans with formatted Markdown before AST parsing while skipping code spans [criterion:B13-MD-1]", () => {
    const source = [
      "Capital: {{c1::**Paris**::city}} and **bold {{c2::*italic*}}**.",
      "",
      "Keep `{{c3::inline}}` literal.",
      "",
      "```",
      "{{c4::fenced}}",
      "```",
    ].join("\n");
    const prepared = extractClozePlaceholders(source);
    expect(prepared.tokens.size).toBe(2);
    expect(prepared.markdown).not.toContain("Paris");
    expect(prepared.markdown).not.toContain("italic");
    expect(prepared.markdown).toContain("`{{c3::inline}}`");
    expect(prepared.markdown).toContain("{{c4::fenced}}");

    const ast = parseMobileMarkdownAst(prepared.markdown);
    expect(JSON.stringify(ast)).not.toContain("Paris");
    expect(JSON.stringify(ast)).not.toContain("italic");

    const firstPara = ast.children[0];
    expect(firstPara?.type).toBe("paragraph");
    if (firstPara?.type === "paragraph") {
      const firstText = firstPara.children[0];
      expect(firstText?.type).toBe("text");
      if (firstText?.type === "text") {
        const parts = splitClozePlaceholderText(
          firstText.value,
          prepared.tokens,
        );
        expect(parts).toEqual([
          { kind: "text", value: "Capital: " },
          {
            kind: "cloze",
            placeholder: {
              token: expect.any(String),
              answerMarkdown: "**Paris**",
              hint: "city",
            },
          },
          { kind: "text", value: " and " },
        ]);
      }
    }
  });

  test("collects Markdown link and image reference definitions including nested blocks [criterion:B13-MD-1]", () => {
    const ast = parseMobileMarkdownAst(
      [
        "Read the [guide][ref] and ![chart][img] plus [bad][evil].",
        "",
        "[ref]: https://almetia.com/guide",
        "[REF]: https://duplicate.example/ignored",
        `[img]: almetia-media:${MEDIA_UUID}`,
        "[evil]: javascript:alert(1)",
      ].join("\n"),
    );
    const defs = collectMarkdownDefinitions(ast);
    expect(defs.get("ref")).toBe("https://almetia.com/guide");
    expect(defs.get("img")).toBe(`almetia-media:${MEDIA_UUID}`);
    expect(transformMarkdownUrl(defs.get("evil") ?? "")).toBe("");
  });

  test("resets ProseMirror undo history when switching documents in the WebView editor [criterion:B13-MD-2]", () => {
    const schema = getSchema([StarterKit]);
    let state = EditorState.create({
      schema,
      plugins: [history()],
    });
    state = state.apply(state.tr.insertText("First reflection draft"));
    expect(undoDepth(state)).toBeGreaterThan(0);

    const clearedDoc = state.apply(state.tr.delete(0, state.doc.content.size));
    expect(undoDepth(clearedDoc)).toBeGreaterThan(0);

    const fresh = resetEditorStateHistory(clearedDoc);
    expect(undoDepth(fresh)).toBe(0);
    expect(undo(fresh)).toBe(false);
    expect(fresh.doc.textContent).toBe("");
  });

  test("masks cloze spans after unclosed or escaped backticks, skips indented code, and formats alt text [criterion:B13-MD-1]", () => {
    const acrossBlank = [
      "Unclosed ` mark in paragraph one.",
      "",
      "Capital: {{c1::**Paris**::city}} with `inline` code.",
    ].join("\n");
    const blankPrepared = extractClozePlaceholders(acrossBlank);
    expect(blankPrepared.tokens.size).toBe(1);
    expect(blankPrepared.markdown).not.toContain("Paris");

    const escapedTick = "Use \\` and {{c1::Paris}} and \\` here.";
    const escapedPrepared = extractClozePlaceholders(escapedTick);
    expect(escapedPrepared.tokens.size).toBe(1);
    expect(escapedPrepared.markdown).not.toContain("Paris");

    const indentedCode = "    const sample = '{{c1::keep}}';\n";
    const indentedPrepared = extractClozePlaceholders(indentedCode);
    expect(indentedPrepared.tokens.size).toBe(0);
    expect(indentedPrepared.markdown).toBe(indentedCode);

    const unorderedListContinuation = "- item\n\n    {{c1::listAnswer}}";
    const unorderedPrepared = extractClozePlaceholders(
      unorderedListContinuation,
    );
    expect(unorderedPrepared.tokens.size).toBe(1);
    expect(unorderedPrepared.markdown).not.toContain("listAnswer");

    const orderedListContinuation = "1. item\n\n    {{c1::orderedAnswer}}";
    const orderedPrepared = extractClozePlaceholders(orderedListContinuation);
    expect(orderedPrepared.tokens.size).toBe(1);
    expect(orderedPrepared.markdown).not.toContain("orderedAnswer");

    const listIndentedCode = "- item\n\n        {{c1::listCode}}";
    const listCodePrepared = extractClozePlaceholders(listIndentedCode);
    expect(listCodePrepared.tokens.size).toBe(0);
    expect(listCodePrepared.markdown).toBe(listIndentedCode);

    const inlineCodeInCloze = "Answer: {{c1::`foo}}`::code}}";
    const inlineClozePrepared = extractClozePlaceholders(inlineCodeInCloze);
    expect(inlineClozePrepared.tokens.size).toBe(1);
    expect(inlineClozePrepared.markdown).not.toContain("foo}}");

    const altSource = `![{{c1::Diagram::figure}}](almetia-media:${MEDIA_UUID})`;
    const altPrepared = extractClozePlaceholders(altSource);
    const ast = parseMobileMarkdownAst(altPrepared.markdown);
    const para = ast.children[0];
    expect(para?.type).toBe("paragraph");
    if (para?.type === "paragraph" && para.children[0]?.type === "image") {
      const rawAlt = para.children[0].alt ?? "";
      expect(
        formatClozePlaceholdersAsText(rawAlt, altPrepared.tokens, "masked"),
      ).toBe("[figure]");
      expect(
        formatClozePlaceholdersAsText(rawAlt, altPrepared.tokens, "revealed"),
      ).toBe("Diagram");
    }
  });
});
