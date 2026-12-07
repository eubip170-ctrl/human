import type { MetadataRoute } from "next";

// Rende Nevis installabile come app dal browser (Android, Chrome, Edge, Safari).
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Nevis · AI marketing research",
    short_name: "Nevis",
    description: "Free AI agent that finds and ranks what people say on Reddit, X, forums and the web",
    lang: "en",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
