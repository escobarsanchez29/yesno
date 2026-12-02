/** @type {import('next').NextConfig} */
const nextConfig = {
  // Static export for Cloudflare Pages (free, yesno.pages.dev).
  // The app is fully client-side (all chain reads happen in the browser),
  // so a static build serves every route; /market/[id] pages are generated
  // from CURATED_MARKETS via generateStaticParams.
  output: "export",
  // pm-AMM note: @anchor-lang/core is CJS; Next handles it. Keep one copy of web3.js.
  transpilePackages: ["@pm-amm/sdk"],
  // @anchor-lang/core's browser bundle references Node-only modules (fs for
  // the ANCHOR_WALLET file path, etc.). They are never hit in the browser;
  // stub them out so webpack can bundle the client.
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        os: false,
        path: false,
        crypto: false,
        stream: false,
      };
    }
    return config;
  },
  // The app only talks to Solana devnet. No secrets in the bundle.
  env: {
    NEXT_PUBLIC_SOLANA_RPC: process.env.NEXT_PUBLIC_SOLANA_RPC || "https://api.devnet.solana.com",
  },
};

module.exports = nextConfig;
