import type { Metadata } from "next";
import { Inter, Newsreader } from "next/font/google";
import RegisterSW from "@/components/RegisterSW";
import AuthProvider from "@/components/AuthProvider";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

const newsreader = Newsreader({
  subsets: ["latin"],
  weight: ["300", "400", "500"],
  style: ["normal", "italic"],
  variable: "--font-newsreader",
});

export const metadata: Metadata = {
  title: "Satyabhama — Your AI Companion",
  description:
    "Satyabhama (Satya) — an emotionally intelligent AI companion. Warm, intimate, and always here for you.",
  manifest: "/manifest.json",
  icons: {
    icon: [
      { url: "/favicon.ico?v=5", sizes: "any" },
      { url: "/icons/favicon-32x32.png?v=5", sizes: "32x32", type: "image/png" },
      { url: "/icons/icon-192x192.png?v=5", sizes: "192x192", type: "image/png" },
    ],
    apple: [
      { url: "/icons/apple-touch-icon.png?v=5", sizes: "180x180", type: "image/png" },
    ],
  },
  appleWebApp: {
    capable: true,
    title: "Satya",
    statusBarStyle: "default",
  },
  other: {
    "mobile-web-app-capable": "yes",
    "msapplication-TileColor": "#F7F2EA",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />
        <meta name="theme-color" content="#F7F2EA" />
      </head>
      <body className={`${inter.variable} ${newsreader.variable} font-sans antialiased`} suppressHydrationWarning>
        <AuthProvider>
          <RegisterSW />
          {children}
        </AuthProvider>
      </body>
    </html>
  );
}
