import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

test("query route HTTP boundary", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const output = fileURLToPath(new URL(`./.http-query-${randomUUID()}.mjs`, import.meta.url));
  try {
    execFileSync(fileURLToPath(new URL("../node_modules/.bin/esbuild", import.meta.url)), [
      "tests/http-query-routes.fixture.ts", "--bundle", "--platform=node", "--format=esm",
      "--packages=external", "--loader:.md=text", `--outfile=${output}`,
    ], { cwd: root, stdio: "pipe" });
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    execFileSync(process.execPath, ["--test", output], { cwd: root, stdio: "inherit", env });
  } finally {
    rmSync(output, { force: true });
  }
});

test("query route 422 contracts match the HTTP error shape", () => {
  const contract = JSON.parse(readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8"));
  for (const [path, method] of [
    ["/api/users/{user_id}/blobs/detail/by-id", "get"],
    ["/api/users/{user_id}/sources/detail/by-id", "get"],
    ["/api/users/{user_id}/sources/messages/by-id", "delete"],
  ]) {
    assert.equal(contract.paths[path][method].responses["422"].content["application/json"].schema.$ref,
      "#/components/schemas/RequestValidationError");
  }
});
