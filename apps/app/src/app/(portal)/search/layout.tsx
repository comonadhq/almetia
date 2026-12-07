import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Search",
};

export default function SearchLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  return children;
}
