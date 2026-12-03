import type { Metadata, Viewport } from "next";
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
  style: ["normal", "italic"],
  variable: "--font-newsreader",
});

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#F7F2EA",
};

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
  formatDetection: {
    telephone: false,
  },
  other: {
    // Next.js 16's `appleWebApp.capable` emits `mobile-web-app-capable`; explicitly include
    // `apple-mobile-web-app-capable` so iOS Safari/WebKit standalone PWA mode works reliably.
    "apple-mobile-web-app-capable": "yes",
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
      <body className={`${inter.variable} ${newsreader.variable} font-sans antialiased`} suppressHydrationWarning>
        <AuthProvider>
          <RegisterSW />
          {children}
        </AuthProvider>
      </body>
    </html>
  );
}
