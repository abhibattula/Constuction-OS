import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Construction OS",
  description: "Estimate-to-cash for roofing contractors.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
