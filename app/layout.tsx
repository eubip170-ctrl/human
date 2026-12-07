import type { Metadata, Viewport } from "next";
import { Analytics } from "@vercel/analytics/next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Nevis · Agente marketing",
  description: "Agente di marketing con accesso al web e a Reddit",
  applicationName: "Nevis",
  // iPhone e iPad: "Aggiungi alla schermata Home" apre Nevis a tutto schermo.
  appleWebApp: { capable: true, title: "Nevis", statusBarStyle: "default" },
  icons: { apple: "/apple-touch-icon.png" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#212121" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="it">
      <body>
        {children}
        {/* Statistiche di visita di Vercel: senza cookie e senza dati personali. */}
        <Analytics />
      </body>
    </html>
  );
}
