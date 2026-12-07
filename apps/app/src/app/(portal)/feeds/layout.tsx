import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Feeds",
};

export default function FeedsLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  return children;
}
