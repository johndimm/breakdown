import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Breakdown",
  description: "Interactive CSV data analysis with pivot-style breakdowns",
};

export const viewport = {
  width: 1200,
  initialScale: 0.4,
  minimumScale: 0.25,
  maximumScale: 3,
  userScalable: true,
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
