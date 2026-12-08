import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Connect Extension",
};

export default function ExtensionConnectLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  return children;
}
