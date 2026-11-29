import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export type PartClassName<State> =
  string | ((state: State) => string | undefined) | undefined;

export function partClass<State>(
  base: string,
  className: PartClassName<State>,
): string | ((state: State) => string) {
  return typeof className === "function"
    ? (state) => cn(base, className(state))
    : cn(base, className);
}
