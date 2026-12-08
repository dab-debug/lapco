const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// Android limits how many folders one app may watch, so keep Metro out of
// folders that never contribute JavaScript to the bundle.
const existing = config.resolver.blockList;

config.resolver.blockList = [
  ...(Array.isArray(existing) ? existing : existing ? [existing] : []),

  // Obsolete React Native version.
  /[\\/]node_modules[\\/]\.pnpm[\\/]react-native@0\.79\.6[^\\/]*(?:[\\/]|$)/,

  // React Native Android and C++ native sources, for ANY installed version.
  /[\\/]node_modules[\\/]\.pnpm[\\/]react-native@[^\\/]+[\\/]node_modules[\\/]react-native[\\/](?:ReactAndroid|ReactCommon)(?:[\\/]|$)/,

  // React Native DevTools frontend assets.
  /[\\/]@react-native\+debugger-frontend@[^\\/]+[\\/]node_modules[\\/]@react-native[\\/]debugger-frontend[\\/]dist[\\/]third-party[\\/]front_end(?:[\\/]|$)/,

  // Next.js is not needed by the mobile bundle.
  /[\\/]next@[^\\/]+[\\/]node_modules[\\/]next(?:[\\/]|$)/,
];

module.exports = config;
