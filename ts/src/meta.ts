import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Package identity lives in exactly one place: package.json.
 * Everything else (CLI name, config file name, reporter labels) is derived here.
 * To rename the package, edit "name", "productName" and "bin" in package.json.
 */
interface PackageJson {
  name: string;
  productName?: string;
  version: string;
  bin?: Record<string, string>;
}

function readPackageJson(): PackageJson {
  const here = dirname(fileURLToPath(import.meta.url));
  // Works from both src/ (tests) and dist/ (published build): package.json is one level up.
  return JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as PackageJson;
}

const pkg = readPackageJson();

export const PACKAGE_NAME: string = pkg.name;
export const PRODUCT_NAME: string = pkg.productName ?? pkg.name;
export const VERSION: string = pkg.version;
export const CLI_NAME: string = Object.keys(pkg.bin ?? {})[0] ?? pkg.name.split("/").pop()!;
export const CONFIG_BASENAMES: readonly string[] = [
  `${CLI_NAME}.config.mjs`,
  `${CLI_NAME}.config.js`,
];
