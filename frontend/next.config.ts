import type { NextConfig } from "next";
const config: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: import.meta.dirname,
  distDir: process.env.NEXT_BUILD_DIR ?? ".next",
  poweredByHeader: false,
  turbopack: { root: process.env.EPILANIYA_TURBOPACK_ROOT ?? import.meta.dirname },
  devIndicators: false,
  logging: { incomingRequests: { ignore: [/^\/auth(?:\/|\?|$)/] } },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};
export default config;
