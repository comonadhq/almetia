import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@almetia/ui", "@almetia/schemas"],
  typedRoutes: true,
};

export default nextConfig;
