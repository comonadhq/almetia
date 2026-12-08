"use client";

import { fromHtml } from "hast-util-from-html";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import katex from "katex";
import { type ReactElement, useMemo } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { cn } from "../lib/utils";

export interface MathFormulaProps {
  readonly latex: string;
  readonly displayMode?: boolean | undefined;
  readonly className?: string | undefined;
}

function renderLatexToReactElement(
  latex: string,
  displayMode: boolean,
): ReactElement {
  const html = katex.renderToString(latex, {
    displayMode,
    throwOnError: false,
    strict: false,
    trust: false,
    maxSize: 20,
    maxExpand: 200,
  });
  const tree = fromHtml(html, { fragment: true });
  return toJsxRuntime(tree, { Fragment, jsx, jsxs });
}

/** Renders LaTeX math into pure React elements via KaTeX and HAST without dangerouslySetInnerHTML. */
export function MathFormula({
  latex,
  displayMode = false,
  className,
}: MathFormulaProps): ReactElement {
  const rendered = useMemo(
    () => renderLatexToReactElement(latex, displayMode),
    [latex, displayMode],
  );

  if (displayMode) {
    return (
      <div
        data-slot="math-block"
        className={cn(
          "my-2 overflow-x-auto rounded-material-base bg-gray-alpha-100/60 px-4 py-3 text-center text-foreground",
          className,
        )}
      >
        {rendered}
      </div>
    );
  }

  return (
    <span
      data-slot="math-inline"
      className={cn("inline align-baseline text-foreground", className)}
    >
      {rendered}
    </span>
  );
}
