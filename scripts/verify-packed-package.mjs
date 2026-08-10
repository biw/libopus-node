import assert from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const artifactDirectory = process.argv[2];
const expectedPlatform = process.env.LIBOPUS_EXPECTED_PLATFORM;
const expectedArchitecture = process.env.LIBOPUS_EXPECTED_ARCH;
const expectedLibc = process.env.LIBOPUS_EXPECTED_LIBC;

assert(artifactDirectory, "Usage: node scripts/verify-packed-package.mjs <artifact-directory>");
assert(expectedPlatform, "LIBOPUS_EXPECTED_PLATFORM must be set");
assert(expectedArchitecture, "LIBOPUS_EXPECTED_ARCH must be set");
assert(expectedLibc, "LIBOPUS_EXPECTED_LIBC must be set");
assert.strictEqual(
  process.platform,
  expectedPlatform,
  "Verification must run on the expected platform",
);
assert.strictEqual(
  process.arch,
  expectedArchitecture,
  "Verification must run on the expected architecture",
);

const tarballs = fs
  .readdirSync(artifactDirectory)
  .filter((file) => file.endsWith(".tgz"))
  .map((file) => path.resolve(artifactDirectory, file));
assert.strictEqual(tarballs.length, 1, "Expected exactly one packed release candidate");

const consumerDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "libopus-node-consumer-"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

run(npm, ["init", "--yes"], { cwd: consumerDirectory });
run(npm, ["install", "--foreground-scripts", "--ignore-scripts", tarballs[0]], {
  cwd: consumerDirectory,
});

const packageName = JSON.parse(fs.readFileSync("package.json", "utf8")).name;
const packageRoot = path.join(consumerDirectory, "node_modules", packageName);
const packageRequire = createRequire(path.join(packageRoot, "package.json"));
const selected = packageRequire("node-gyp-build").resolve(packageRoot);
const expectedPrebuildDirectory = path.join(
  packageRoot,
  "prebuilds",
  `${expectedPlatform}-${expectedArchitecture}`,
);

assert.strictEqual(
  path.dirname(selected),
  expectedPrebuildDirectory,
  "Selected an unexpected prebuild directory",
);
assert.match(path.basename(selected), new RegExp(`\\.${expectedLibc}\\.node$`));

for (const excludedPath of ["binding.gyp", "build", "libopus", "src"]) {
  assert(
    !fs.existsSync(path.join(packageRoot, excludedPath)),
    `Packed package contains ${excludedPath}`,
  );
}

run(
  process.execPath,
  ["--input-type=module", "--eval", `await import(${JSON.stringify(packageName)})`],
  {
    cwd: consumerDirectory,
    env: {
      ...process.env,
      PREBUILDS_ONLY: "1",
    },
  },
);

run(process.execPath, [path.resolve("src/tests/test.js")], {
  env: {
    ...process.env,
    LIBOPUS_TEST_PACKAGE_ROOT: packageRoot,
    PREBUILDS_ONLY: "1",
  },
});

console.log(
  `Verified ${expectedPlatform}-${expectedArchitecture} ${expectedLibc} prebuild: ${selected}`,
);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    // Windows command shims such as npm.cmd require a shell to launch.
    shell: process.platform === "win32" && command.endsWith(".cmd"),
    ...options,
  });

  if (result.error) throw result.error;
  assert.strictEqual(result.status, 0, `${command} exited with ${result.status}`);
}
