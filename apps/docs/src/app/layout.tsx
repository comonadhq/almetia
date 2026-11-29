import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata } from "next";
import { Inter, JetBrains_Mono, Newsreader } from "next/font/google";
import type { ReactNode } from "react";
import { DEFAULT_DOCS_URL, safeOrigin } from "@/lib/origins";
import "./globals.css";

const newsreader = Newsreader({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-newsreader",
});

const inter = Inter({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-inter",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-jetbrains-mono",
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
      className={`${newsreader.variable} ${inter.variable} ${jetbrainsMono.variable}`}
      suppressHydrationWarning
    >
      <body className="flex min-h-screen flex-col font-sans antialiased">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
