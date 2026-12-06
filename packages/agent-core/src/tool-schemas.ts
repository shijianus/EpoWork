import { z } from "zod";

/** Shared by the model, policy, IPC dispatcher and filesystem executor. */
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_PATH_LENGTH = 1024;

export function isProtectedProjectPath(value: string): boolean {
  return value
    .replace(/\\/g, "/")
    .split("/")
    .some(
      (part) =>
        /^(?:\.git|\.env(?:\..*)?|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.npmrc|\.yarnrc(?:\.yml)?|\.netrc|\.pypirc|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i.test(
          part,
        ) ||
        /^\.epowork-(?:write-[a-f0-9]{64}\.lock|[a-f0-9-]+\.tmp)$/i.test(part) ||
        /\.(?:pem|key|p12|pfx|keystore|jks)$/i.test(part),
    );
}

export const ProjectRelativePathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_LENGTH)
  .superRefine((value, ctx) => {
    const normalized = value.replace(/\\/g, "/");
    const parts = normalized.split("/");
    if (
      Array.from(value).some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ) ||
      /[:<>"|?*]/.test(value) ||
      normalized.startsWith("/") ||
      parts.some(
        (part) =>
          part === ".." ||
          part === "" ||
          (/[. ]$/.test(part) && part !== ".") ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid project-relative path (absolute, traversal, ADS or Windows alias)",
      });
    if (isProtectedProjectPath(value))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Protected project path is not accessible",
      });
  });

export const FilePathSchema = ProjectRelativePathSchema.refine(
  (value) =>
    value
      .replace(/\\/g, "/")
      .split("/")
      .some((part) => part !== "."),
  "A file path is required",
);
const directory = ProjectRelativePathSchema.default(".");
const content = z
  .string()
  .max(MAX_FILE_BYTES)
  .refine(
    (value) => new TextEncoder().encode(value).length <= MAX_FILE_BYTES,
    "File exceeds byte limit",
  );
export const FileRevisionSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .describe("Exact SHA-256 content revision returned by read_file; never invent a revision.");
export const ExpectedFileRevisionSchema = z
  .union([FileRevisionSchema, z.literal("")])
  .nullable()
  .optional()
  .describe(
    "Required to replace an existing file: its exact read_file revision. Omit, null or empty creates only a nonexistent file; an existing destination always conflicts.",
  );

export const AgentToolSchemas = {
  list_files: z.object({ dir: directory }).strict(),
  read_file: z.object({ path: FilePathSchema }).strict(),
  grep_files: z.object({ pattern: z.string().min(1).max(1024), dir: directory }).strict(),
  write_file: z
    .object({
      path: FilePathSchema,
      content,
      expectedRevision: ExpectedFileRevisionSchema,
    })
    .strict(),
  delete_file: z.object({ path: FilePathSchema }).strict(),
  git_status: z.object({}).strict(),
  git_diff: z.object({ path: FilePathSchema.optional() }).strict(),
  git_commit: z.object({ message: z.string().trim().min(1).max(200) }).strict(),
  run_command: z
    .object({
      command: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .refine(
          (value) => !["\0", "\r", "\n"].some((character) => value.includes(character)),
          "Command must be a single line",
        ),
    })
    .strict(),
} as const;

export type AgentToolName = keyof typeof AgentToolSchemas;
export type AgentToolInput<K extends AgentToolName> = z.infer<(typeof AgentToolSchemas)[K]>;
export function isAgentToolName(name: string): name is AgentToolName {
  return Object.prototype.hasOwnProperty.call(AgentToolSchemas, name);
}
export function parseAgentToolInput<K extends AgentToolName>(
  name: K,
  input: unknown,
): AgentToolInput<K> {
  return AgentToolSchemas[name].parse(input) as AgentToolInput<K>;
}

export const CreateProjectInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((value) => !Array.from(value).some((character) => character.charCodeAt(0) < 32)),
    template: z.enum(["blank", "node-ts", "react-vite"]),
  })
  .strict();
export const OpenProjectInputSchema = z.object({}).strict();
