import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Inbox",
};

export default function InboxLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  return children;
}
