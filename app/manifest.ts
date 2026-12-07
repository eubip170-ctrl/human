import type { MetadataRoute } from "next";

// Rende Nevis installabile come app dal browser (Android, Chrome, Edge, Safari).
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Nevis · Agente marketing",
    short_name: "Nevis",
    description: "Agente di marketing con accesso al web e a Reddit",
    lang: "it",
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
