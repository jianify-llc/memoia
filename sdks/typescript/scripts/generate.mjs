import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import openapiTS, { astToString } from "openapi-typescript";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import standaloneCode from "ajv/dist/standalone/index.js";
import { build } from "esbuild";

const apiUrl = new URL("../../../openapi.json", import.meta.url);
const apiText = await readFile(apiUrl, "utf8");
const api = JSON.parse(apiText);
const { version: sdkVersion } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const route = "/api/users/{user_id}";
const targets = {
  validateFactQuery: ["post", `${route}/facts/query`, "request"],
  validateEventQuery: ["post", `${route}/events/query`, "request"],
  validateProfileQuery: ["post", `${route}/profiles/query`, "request"],
  validateProfileBatchQuery: ["post", `${route}/profiles/batch`, "request"],
  validateQueriedFacts: ["post", `${route}/facts/query`, "response"],
  validateQueriedEvents: ["post", `${route}/events/query`, "response"],
  validateQueriedProfiles: ["post", `${route}/profiles/query`, "response"],
  validateProfileBatchResponse: ["post", `${route}/profiles/batch`, "response"],
  validateProjectIdentity: ["get", "/api/project/identity", "response"],
  validateSearchInput: ["post", `${route}/search`, "request"],
  validateContextInput: ["post", `${route}/context`, "request"],
  validateContext: ["post", `${route}/context`, "response"],
  validateUserInput: ["post", "/api/users", "request"],
  validateUserId: ["post", "/api/users", "response"],
  validateUser: ["get", route, "response"],
  validateUsers: ["get", "/api/users", "response"],
  validateUsersQuery: ["get", "/api/users", "query"],
  validateEvents: ["get", `${route}/events`, "response"],
  validateEventsQuery: ["get", `${route}/events`, "query"],
  validateProfileInput: ["post", `${route}/profiles`, "request"],
  validateEventInput: ["post", `${route}/events`, "request"],
  validateEventPatch: ["patch", `${route}/events/{event_id}`, "request"],
  validateEventId: ["post", `${route}/events`, "response"],
  validateEvent: ["get", `${route}/events/{event_id}`, "response"],
  validateProfile: ["get", `${route}/profiles/{profile_id}`, "response"],
  validateProfileId: ["post", `${route}/profiles`, "response"],
  validateConfig: ["get", "/api/project/config", "response"],
  validateUsage: ["get", "/api/project/usage", "response"],
  validateUsageQuery: ["get", "/api/project/usage", "query"],
  validateUsageEvents: ["get", "/api/project/usage/events", "response"],
  validateUsageEventsQuery: ["get", "/api/project/usage/events", "query"],
  validateForgetUserPath: ["delete", route, "path"],
  validateForgottenUser: ["delete", route, "response"],
  validateOperation: ["post", `${route}/blobs`, "response"],
  validateImport: ["post", `${route}/blobs`, "request"],
  validateBlob: ["get", `${route}/blobs/detail/by-id`, "response"],
  validateMessageDeletion: ["delete", `${route}/sources/messages/by-id`, "request"],
  validateUpdateFact: ["put", `${route}/facts/{fact_id}`, "request"],
  validateDeleteFact: ["delete", `${route}/facts/{fact_id}`, "request"],
  validateSources: ["get", `${route}/sources`, "response"],
  validateSource: ["get", `${route}/sources/detail/by-id`, "response"],
  // getSource takes source_id separately from the pagination object.
  validateSourceQuery: ["get", `${route}/sources/detail/by-id`, "query", "source_id"],
  validateProfiles: ["get", `${route}/profiles`, "response"],
  validateSearch: ["post", `${route}/search`, "response"],
  validateHistory: ["get", `${route}/history`, "response"],
  validateOperations: ["get", `${route}/operations`, "response"],
  validateSourcesQuery: ["get", `${route}/sources`, "query"],
  validateHistoryQuery: ["get", `${route}/history`, "query"],
  validateOperationsQuery: ["get", `${route}/operations`, "query"],
  validateMaintenance: ["get", `${route}/maintenance`, "response"],
  validateOperationKeyQuery: ["get", `${route}/operations/by-key`, "query"],
  validateBlobIdQuery: ["get", `${route}/blobs/detail/by-id`, "query"],
  validateSourceIdQuery: ["delete", `${route}/sources/messages/by-id`, "query"],
  validateFactFlushQuery: ["post", `${route}/blobs/flush`, "query"],
  validateFactFlushConflict: ["post", `${route}/blobs/flush`, 409],
  validateFactFlushInput: ["post", `${route}/blobs/flush`, "request"],
  validateFlushInput: ["post", `${route}/flush`, "request"],
  validateProjects: ["get", "/api/projects", "response"],
  validateProject: ["post", "/api/projects", "response"],
  validateProjectCreate: ["post", "/api/projects", "request"],
  validateProjectUpdate: ["patch", "/api/projects/{project_id}", "request"],
  validateProjectsQuery: ["get", "/api/projects", "query"],
  validateKeys: ["get", "/api/projects/{project_id}/keys", "response"],
  validateKeysQuery: ["get", "/api/projects/{project_id}/keys", "query"],
  validateKeyCreate: ["post", "/api/projects/{project_id}/keys", "request"],
  validateIssuedKey: ["post", "/api/projects/{project_id}/keys", "response"],
  validateLegacyToken: ["post", "/api/projects/{project_id}/legacy-token/rotate", "response"],
};
const ajv = new Ajv2020({ strict: false, allErrors: true, code: { source: true, esm: true } });
addFormats(ajv);
ajv.addFormat("uuid4", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
ajv.addFormat("uuid5", /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const refs = {};
for (const [name, [method, path, kind, positionalParameter]] of Object.entries(targets)) {
  const operation = api.paths[path]?.[method];
  const success = Object.entries(operation?.responses ?? {}).find(([status, response]) => /^2\d\d$/.test(status) && response.content?.["application/json"]);
  const body = kind === "request" ? operation?.requestBody : typeof kind === "number" ? operation?.responses?.[kind] : success?.[1];
  const parameters = operation?.parameters?.filter((parameter) => parameter.in === kind && parameter.name !== positionalParameter);
  const schema = kind === "query" || kind === "path" ? {
    type: "object", additionalProperties: false,
    properties: Object.fromEntries(parameters.map((parameter) => [parameter.name, parameter.schema])),
    required: parameters.filter((parameter) => parameter.required).map((parameter) => parameter.name),
  } : body?.content?.["application/json"]?.schema;
  if (!schema) throw new Error(`OpenAPI lacks ${kind} schema for ${method} ${path}`);
  const id = `https://memoia.jianify.dev/sdk/${name}`;
  ajv.addSchema({ $id: id, components: api.components, allOf: [schema] });
  refs[name] = id;
}
const standalone = standaloneCode(ajv, refs);
// Bundle generated helpers at build time: Workers must never evaluate schemas
// through new Function, and package consumers need no Ajv runtime dependency.
const bundled = await build({
  stdin: { contents: standalone, resolveDir: fileURLToPath(new URL("..", import.meta.url)), sourcefile: "validators.js" },
  bundle: true, platform: "neutral", format: "esm", target: "es2022", write: false,
});
const generated = {
  "openapi.ts": astToString(await openapiTS(api, { defaultNonNullable: false })),
  "validators.js": `// Generated from server OpenAPI; do not edit.\n${bundled.outputFiles[0].text}`,
  "validators.d.ts": `// Generated from server OpenAPI; do not edit.\n${Object.keys(refs)
    .map((name) => `export function ${name}(value: unknown): boolean;`)
    .join("\n")}\n`,
  "manifest.json": `${JSON.stringify({ sdkVersion, openapiSha256: createHash("sha256").update(apiText).digest("hex") }, null, 2)}\n`,
};
const checking = process.argv.includes("--check");
for (const [name, content] of Object.entries(generated)) {
  const url = new URL(`../src/generated/${name}`, import.meta.url);
  if (checking) {
    if (await readFile(url, "utf8") !== content) throw new Error(`Generated SDK ${name} is stale; pnpm generate`);
    continue;
  }
  await mkdir(new URL("../src/generated/", import.meta.url), { recursive: true });
  await writeFile(url, content);
}

const docsUrl = new URL("../../../docs/site/openapi.json", import.meta.url);
if (checking) {
  if (await readFile(docsUrl, "utf8") !== apiText) throw new Error("Generated documentation OpenAPI is stale; pnpm generate");
} else await writeFile(docsUrl, apiText);
