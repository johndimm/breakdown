import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Breakdown",
  description: "Interactive CSV data analysis with pivot-style breakdowns",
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
