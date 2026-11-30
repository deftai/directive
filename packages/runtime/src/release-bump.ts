#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { cmdReleaseBump } from "@deftai/directive-core/dist/release-bump/run.js";

export function run(argv: string[]): number {
  return cmdReleaseBump(argv);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(run(process.argv.slice(2)));
}
