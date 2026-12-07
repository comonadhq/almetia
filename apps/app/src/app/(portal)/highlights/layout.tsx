import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Highlights",
};

export default function HighlightsLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  return children;
}
