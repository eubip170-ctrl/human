import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // jsdom carica file a runtime: lasciamolo fuori dal bundle.
  serverExternalPackages: ["jsdom"],
};

export default nextConfig;
