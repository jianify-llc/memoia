import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

test("in-memory HTTP, Queue and scheduled boundaries", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const output = fileURLToPath(new URL(`./.trace-boundary-${crypto.randomUUID()}.mjs`, import.meta.url));
  try {
    execFileSync(fileURLToPath(new URL("../node_modules/.bin/esbuild", import.meta.url)), [
      "tests/trace-boundary.fixture.ts", "--bundle", "--platform=node", "--format=esm",
      "--packages=external", "--loader:.md=text", `--outfile=${output}`,
    ], { cwd: root, stdio: "pipe" });
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    execFileSync(process.execPath, ["--test", output], { cwd: root, stdio: "inherit", env });
  } finally { rmSync(output, { force: true }); }
});
