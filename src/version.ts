import { readFileSync } from "node:fs";

function loadPackageVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const raw = readFileSync(pkgUrl, "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback if package.json is unavailable in an isolated bundle
  }
  return "1.2.10";
}

export const SKILLPRISM_VERSION: string = loadPackageVersion();
