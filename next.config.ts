import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import type { NextConfig } from "next";

// This computer's own addresses on the local network, so a phone on the same Wi-Fi can
// open the dev server (next dev blocks other origins by default). Dev only.
const lanAddresses = Object.values(networkInterfaces())
  .flat()
  .filter((a) => a && a.family === "IPv4" && !a.internal)
  .map((a) => a!.address);

// A git worktree has no node_modules of its own; it borrows the nearest one above it.
// Turbopack only looks inside its root, so the root has to be the folder that holds
// the packages. In a normal checkout that is this folder and nothing changes.
function folderWithPackages(): string | undefined {
  let dir = process.cwd();
  while (!existsSync(join(dir, "node_modules", "next", "package.json"))) {
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return dir === process.cwd() ? undefined : dir;
}
const borrowedRoot = folderWithPackages();

const nextConfig: NextConfig = {
  ...(borrowedRoot ? { turbopack: { root: borrowedRoot } } : {}),
  // Several dev servers can run on this folder at once (for example while browser
  // tests and a hand check both run) if each gets its own build folder.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  allowedDevOrigins: lanAddresses,
};

export default nextConfig;
