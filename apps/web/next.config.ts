import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@almetia/ui"],
  typedRoutes: true,
};

export default nextConfig;
