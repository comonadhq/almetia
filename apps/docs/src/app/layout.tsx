import { RootProvider } from "fumadocs-ui/provider/next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata } from "next";
import { Newsreader } from "next/font/google";
import type { ReactNode } from "react";
import { DEFAULT_DOCS_URL, safeOrigin } from "@/lib/origins";
import "./globals.css";

const newsreader = Newsreader({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-newsreader",
});

export const metadata: Metadata = {
  metadataBase: new URL(
    safeOrigin(process.env.NEXT_PUBLIC_DOCS_URL, DEFAULT_DOCS_URL),
  ),
  title: {
    default: "Almetia Docs",
    template: "%s · Almetia Docs",
  },
  description:
    "Documentation for Almetia: Reading Triage, Second Brain, Web Clipper, macOS Desktop, iOS App, Newsletter Inbox, REST API, and MCP.",
};

export default function Layout({ children }: { readonly children: ReactNode }) {
  return (
    <html
      lang="en"
      className={`${newsreader.variable} ${GeistSans.variable} ${GeistMono.variable}`}
      suppressHydrationWarning
    >
      <body className="flex min-h-screen flex-col font-sans antialiased">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
