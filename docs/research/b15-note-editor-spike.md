# B15 Note Editor Round-Trip Spike (D15)

Winner: `@ui-sdk/react` `TriggerMenu` plus `Textarea` with live Markdown preview.
CodeMirror 6 does not enter `package.json`.

## Corpus

The shared D15 corpus tests four Markdown cases:

1. GFM pipe tables with alignment markers, escaped pipes, and canonical links (`almetia://<type>/<uuid>` and `?rel=supports|contradicts`).
2. Backtick and tilde fenced code blocks plus inline code spans that contain canonical URI text that must stay untouched.
3. Multi-byte emoji (`🧪`, `👩‍🔬`), accented Unicode (`Inès Moreau`, `café`), escaped brackets (`\[draft notes\]`), and `@` mention replacement at the caret.
4. Mixed CRLF (`\r\n`) line endings with canonical links.

## Measured results

Both candidates ran 200 iterations on the D15 corpus under Bun 1.4.4.
CodeMirror 6 ran in an isolated temporary directory using `@codemirror/state@6.7.6`, `@codemirror/view@6.44.2`, `@codemirror/lang-markdown@6.5.3`, and `@codemirror/language@6.13.1`.
UI SDK ran against the installed `@ui-sdk/react@0.1.0-beta.13` `trigger-menu` and `textarea` entries.

| Metric                             | `@ui-sdk/react` `TriggerMenu` + `Textarea` | CodeMirror 6 (`state` + `view` + `lang-markdown`) |
| ---------------------------------- | ------------------------------------------ | ------------------------------------------------- |
| Exact round-trip fidelity          | 4 / 4 (100%, preserves CRLF)               | 3 / 4 (normalizes `\r\n` to `\n`)                 |
| Caret `@` mention after ZWJ emoji  | Pass (native `textFieldAdapter`)           | Pass (requires custom `TextEditorAdapter`)        |
| Undo after mention insertion       | Pass (native textarea undo stack)          | Pass (`@codemirror/commands` history)             |
| Corpus latency (p50 / p95)         | 0.0003 ms / 0.0007 ms                      | 0.079 ms / 0.325 ms                               |
| Incremental packages               | 0                                          | 21                                                |
| Incremental bundle size (minified) | 48,988 bytes                               | 480,443 bytes                                     |
| Incremental bundle size (gzip)     | 17,503 bytes                               | 167,964 bytes                                     |

## Decision

Keep `@ui-sdk/react` `TriggerMenu` (`TriggerMenuInput`) plus `Textarea` and a preview pane.
It preserves canonical Markdown bytes verbatim, ships built-in ARIA combobox and listbox wiring, uses Geist `data-slot` styling with zero raw controls, and adds 17,503 bytes gzipped with zero new dependencies.
CodeMirror 6 adds 167,964 bytes gzipped across 21 packages, normalizes CRLF line endings by default, and requires a custom `TextEditorAdapter` and custom theme layer without improving Markdown round-trip fidelity.
