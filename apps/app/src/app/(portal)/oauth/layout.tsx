import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Authorize",
};

export default function OauthLayout({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  return children;
}
