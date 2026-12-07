import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Notes",
};

export default function NotesLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  return children;
}
