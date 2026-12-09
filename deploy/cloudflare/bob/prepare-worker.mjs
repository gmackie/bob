import { execFileSync } from "node:child_process";
import {
  accessSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const deployDir = fileURLToPath(new URL(".", import.meta.url));
const deployManifest = resolve(deployDir, "../../../apps/bob/.wrangler/deploy");
const { configPath, auxiliaryWorkers } = JSON.parse(
  readFileSync(join(deployManifest, "config.json"), "utf8"),
);
const buildConfig = resolve(deployManifest, configPath);
const bundle = dirname(buildConfig);
const config = JSON.parse(readFileSync(buildConfig, "utf8"));

if (
  config.name !== "blder-bot" ||
  !config.no_bundle ||
  !config.main ||
  !config.assets?.directory ||
  auxiliaryWorkers?.length
) {
  throw new Error("Build the blder-bot Vinext Worker before preparing the upload");
}

const main = resolve(bundle, config.main);
const assets = resolve(bundle, config.assets.directory);
accessSync(main);
accessSync(assets);
config.main = relative(deployDir, main);
config.assets.directory = relative(deployDir, assets);
config.preview_urls = false;

const commit = process.env.BOB_DEPLOY_COMMIT;
if (commit !== undefined) {
  if (!/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error("BOB_DEPLOY_COMMIT must be a full commit SHA");
  }
  config.vars = { ...config.vars, FG_COMMIT_HASH: commit };
}

for (const key of [
  "configPath",
  "userConfigPath",
  "definedEnvironments",
  "targetEnvironment",
  "topLevelName",
  "dev",
]) {
  delete config[key];
}
if (Object.keys(config.cloudchamber ?? {}).length === 0) delete config.cloudchamber;
if (config.unsafe_hello_world?.length === 0) delete config.unsafe_hello_world;

const scratch = mkdtempSync(join(tmpdir(), "bob-cf-migrate-"));
const generated = join(deployDir, ".generated");
mkdirSync(generated, { recursive: true });
const pending = mkdtempSync(join(generated, "convert-"));
try {
  symlinkSync(join(deployDir, "node_modules"), join(scratch, "node_modules"), "junction");
  writeFileSync(join(scratch, "package.json"), readFileSync(join(deployDir, "package.json")));
  writeFileSync(join(scratch, "wrangler.json"), JSON.stringify(config));
  execFileSync(join(deployDir, "node_modules/.bin/cf"), ["migrate"], {
    cwd: scratch,
    stdio: "inherit",
  });

  // Vite already bundles the Worker. Attach the emitted modules and assets.
  const bundler = {
    noBundle: true,
    baseDir: relative(deployDir, dirname(main)),
    findAdditionalModules: true,
    rules: config.rules,
    assetsDirectory: config.assets.directory,
  };
  const bundlerConfig = [
    'import { defineWranglerConfig } from "wrangler/experimental-config";',
    `export default defineWranglerConfig(${JSON.stringify(bundler, null, 2)});`,
    "",
  ].join("\n");
  writeFileSync(join(pending, "wrangler.config.ts"), bundlerConfig);
  renameSync(join(pending, "wrangler.config.ts"), join(generated, "wrangler.config.ts"));
  writeFileSync(
    join(pending, "cloudflare.config.ts"),
    readFileSync(join(scratch, "cloudflare.config.ts")),
  );
  renameSync(join(pending, "cloudflare.config.ts"), join(generated, "cloudflare.config.ts"));
} finally {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(pending, { recursive: true, force: true });
}
