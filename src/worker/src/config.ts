import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { SourceError } from "./errors.js";

export const reasoningEffort = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);
export type ReasoningEffort = z.infer<typeof reasoningEffort>;

const positiveInteger = z.number().int().positive();
const description = z.string().nullish();
const subTopic = z.union([
  z.string(),
  z
    .object({ name: z.string(), description, update_description: description })
    .strict(),
]);
const topics = z
  .array(
    z
      .object({
        topic: z.string(),
        description,
        sub_topics: z.array(subTopic).optional(),
      })
      .strict(),
  )
  .nullish();
const stringMap = z.record(z.string(), z.string()).nullish();
export const EMBEDDING_DIMENSIONS = 1536;
export const JINA_EMBEDDING_MODEL = "jina-embeddings-v4";

const languages = [
  "en", "zh", "zh-Hant", "es", "fr", "de", "it", "pt-PT", "pt-BR",
  "nl", "pl", "sv", "da", "nb", "fi", "ja", "ko",
] as const;
const languageTags = new Map<string, (typeof languages)[number]>([
  ...languages.map((tag) => [tag.toLowerCase(), tag] as const),
  ["zh-hans", "zh"], ["zh-cn", "zh"], ["zh-sg", "zh"],
  ["zh-tw", "zh-Hant"], ["zh-hk", "zh-Hant"], ["zh-mo", "zh-Hant"],
]);
function normalizeLanguage(value: unknown) {
  return typeof value === "string" ? languageTags.get(value.toLowerCase()) : undefined;
}
const languageSetting = z.preprocess(normalizeLanguage, z.enum(languages)).optional();

/** Validate the same YAML on read and write. Keep the original text for storage and GET. */
export function parseProjectConfig(raw: string | null) {
  let config;
  try {
    config = parseYaml(raw ?? "") ?? {};
  } catch {
    throw new SourceError("invalid_config", "Invalid project configuration");
  }
  const language = languageSetting.safeParse(config.language);
  if (typeof config !== "object" || Array.isArray(config) || !language.success)
    throw new SourceError("invalid_config", "Invalid project configuration");
  return { config, language: language.data };
}

const serviceConfig = z
  .object({
    language: languageSetting,
    use_timezone: z
      .string()
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      })
      .nullish(),
    best_llm_model: z
      .string()
      .refine((value) => !!value.trim())
      .optional(),
    llm_reasoning_effort: reasoningEffort.optional(),
    llm_prompt_cache_options: z.boolean().nullish(),
    llm_openai_default_header: stringMap,
    llm_openai_default_query: stringMap,
    embedding_provider: z.enum(["openai", "jina", "ollama"]).optional(),
    embedding_model: z
      .string()
      .refine((value) => !!value.trim())
      .optional(),
    embedding_dim: z.literal(EMBEDDING_DIMENSIONS).optional(),
    embedding_batch_size: positiveInteger.optional(),
    embedding_max_token_size: positiveInteger.optional(),
    enable_event_embedding: z.boolean().optional(),
    source_max_input_tokens: positiveInteger.optional(),
    source_context_window_tokens: positiveInteger.optional(),
    source_output_reserve_tokens: positiveInteger.optional(),
    source_input_retention_seconds: positiveInteger.default(604800),
    additional_user_profiles: topics,
    overwrite_user_profiles: topics,
    event_tags: z
      .array(z.object({ name: z.string(), description }).strict())
      .nullish(),
  })
  .strict()
  .refine(
    ({ embedding_provider, embedding_model }) =>
      embedding_provider !== "jina" ||
      embedding_model === undefined ||
      embedding_model === JINA_EMBEDDING_MODEL,
    { path: ["embedding_model"] },
  );

/** Bindings are deployment input: reject mistakes before accepting business work. */
export function readServiceConfig(raw?: string): z.infer<typeof serviceConfig> {
  let value: unknown;
  try {
    value = raw === undefined ? {} : JSON.parse(raw);
  } catch {
    throw invalidConfiguration([]);
  }
  const parsed = serviceConfig.safeParse(value);
  if (!parsed.success) {
    const fields = parsed.error.issues.flatMap((issue) =>
      issue.code === "unrecognized_keys" && !issue.path.length
        ? issue.keys
        : [String(issue.path[0] ?? "MEMOIA_CONFIG")],
    );
    throw invalidConfiguration(fields);
  }
  return parsed.data;
}

function invalidConfiguration(fields: string[]): SourceError {
  const names = [...new Set(fields)].sort();
  return new SourceError(
    "service_configuration_invalid",
    `Invalid service configuration${names.length ? ` fields: ${names.join(", ")}` : ""}`,
    503,
    false,
  );
}
