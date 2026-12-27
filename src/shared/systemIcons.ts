// The icons a system can have on the map. Each name is also a key of src/webview/icons.ts, which holds the drawings
// and the panel's own icons. Kept apart from it so the agent side can list the names without bundling the drawings.
export const systemIcons = [
  "activity", "anvil", "apple", "arrow-left-right", "award", "axe", "baby", "backpack", "banknote", "bell", "bike", "bird",
  "bomb", "book-open", "bot", "box", "boxes", "brain", "bug", "calendar", "camera", "car", "castle", "cat", "chart-line",
  "circle-dollar-sign", "clock", "cloud-rain", "coins", "compass", "credit-card", "crosshair", "crown", "dices", "dog",
  "door-open", "egg", "eye", "factory", "fish", "flag", "flame", "flask-conical", "footprints", "gamepad-2", "gem", "ghost",
  "gift", "globe", "hammer", "hand", "hand-coins", "handshake", "heart", "house", "image", "key", "layers", "leaf",
  "lightbulb", "lock", "map", "map-pin", "medal", "megaphone", "message-square", "moon", "mountain", "mouse-pointer-click",
  "music", "package", "palette", "party-popper", "paw-print", "pickaxe", "piggy-bank", "plane", "puzzle", "refresh-ccw",
  "repeat", "rocket", "scroll-text", "shield", "ship", "shirt", "shopping-bag", "shopping-cart", "shuffle", "skull",
  "snowflake", "sparkles", "sprout", "star", "store", "sun", "sword", "swords", "target", "tent", "ticket", "timer", "trees",
  "trending-up", "trophy", "user", "users", "utensils", "wallet", "wand-sparkles", "waves", "wheat", "wrench", "zap",
] as const;
