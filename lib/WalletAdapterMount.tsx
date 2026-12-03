// §34 — client-only mount for the wallet-adapter providers.
//
// next/dynamic with ssr:false: the bridge (and the adapter packages)
// only ever load in the browser. The page content is NOT inside it,
// so the static export's server render — and the static HTML — are
// untouched. See lib/WalletAdapterBridge.tsx for why the providers
// wrap only the bridge.
"use client";

import dynamic from "next/dynamic";

const WalletAdapterBridge = dynamic(() => import("./WalletAdapterBridge"), {
  ssr: false,
});

export function WalletAdapterMount() {
  return <WalletAdapterBridge />;
}
