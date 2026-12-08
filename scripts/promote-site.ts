#!/usr/bin/env node
/**
 * Promote a locally learned intranet site spec from .runtime/home/sites/<site>.json
 * into the Git-tracked team catalog sites/<site>.json after stripping & scanning live secrets.
 */
import { fileURLToPath } from "node:url";
import { main } from "../src/cli-main.js";

const args = process.argv.slice(2);
await main(["promote", ...args], fileURLToPath(new URL("../src/cli.ts", import.meta.url)));
