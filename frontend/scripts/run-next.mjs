import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
const environment = fileURLToPath(
  new URL("../../.runtime/frontend.env", import.meta.url),
);
if (existsSync(environment)) process.loadEnvFile(environment);
const wazzupEnvironment = fileURLToPath(
  new URL("../../.runtime/wazzup-iframe.env", import.meta.url),
);
if (existsSync(wazzupEnvironment)) process.loadEnvFile(wazzupEnvironment);
const command = process.argv[2];
if (!["dev", "start"].includes(command))
  throw new Error("Expected dev or start");
if (command === "start") process.env.NEXT_BUILD_DIR = ".next-build";
const child = spawn(
  process.execPath,
  [
    "node_modules/next/dist/bin/next",
    command,
    "--hostname",
    "127.0.0.1",
    "--port",
    "18084",
  ],
  { stdio: "inherit", env: process.env },
);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => child.kill(signal));
child.on("exit", (code) => process.exit(code ?? 0));
