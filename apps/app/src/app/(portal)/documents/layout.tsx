import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Reader",
};

export default function DocumentsLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  return children;
}
