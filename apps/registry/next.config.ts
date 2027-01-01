import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  experimental: {
    typedRoutes: false,
  },
  transpilePackages: ["@agentpack/core"],
  // A click on these pages grants or revokes access, so no other site may
  // frame them and trick a signed-in user into clicking.
  async headers() {
    return [
      {
        source: "/:section(cli|tokens|admin)/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default nextConfig;
