import type { SVGProps } from "react";
import { cn } from "../lib/utils";

export function AlmetiaMark({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="244 244 512 512"
      fill="currentColor"
      aria-hidden="true"
      className={cn("size-6 shrink-0", className)}
      {...props}
    >
      <path d="M450 298H550L612 431L336 701H262L450 298Z" />
      <path d="M613.5 434.5L738 701H472.5Q540 549 613.5 434.5Z" />
    </svg>
  );
}
