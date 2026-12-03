import type { CuratedMarket } from "./markets";

/**
 * Category badge colours — one colour per category, defined once here
 * (design-system token rule: never a one-off hex in a component).
 */
export function catClass(category: CuratedMarket["category"]): string {
  switch (category) {
    case "Crypto":
      return "tag-crypto";
    case "Sports":
      return "tag-sports";
    case "Economy":
      return "tag-economy";
    case "Forex":
      return "tag-forex";
    case "Stocks":
      return "tag-stocks";
    case "Tech":
      return "tag-tech";
    case "Demo":
      return "tag-demo";
    case "Fun":
      return "tag-fun";
  }
}
