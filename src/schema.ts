import { z } from "zod";
import { check, Fault } from "./core.ts";
export const subjects = [
  ["CNX", "语文", "Chinese", "CHN", "汉语"],
  ["ENX", "英语", "English", "ENG", "英文"],
  ["MAT", "数学", "Mathematics", null, "math", "maths"],
  ["PHY", "物理", "Physics", null, "物理学"],
  ["PYX", "地理", "Geography", null],
  ["CEM", "化学", "Chemistry", "CHE", "化学科"],
  ["BIO", "生物", "Biology", null, "生物学"],
] as const;
export type SubjectCode = (typeof subjects)[number][0];
export const catalog = subjects.map(([code, name_zh, name_en]) => ({
  code,
  name_zh,
  name_en,
}));
export const subjectHelp = catalog
  .map((s) => s.code + " " + s.name_en)
  .join(", ");
const codes = catalog.map((s) => s.code);
function lookup(value: string) {
  const key = value.trim().toLowerCase();
  return subjects.findIndex((a) => a.some((x) => x?.toLowerCase() === key));
}
export class InvalidSubject extends Fault {
  details;
  constructor(value: string) {
    super("INVALID_SUBJECT");
    this.details = {
      rejected_subject: value,
      supported_codes: codes,
      message: "Choose a listed subject code or call get_subjects.",
    };
  }
}
export function subject(value: string) {
  const match = catalog[lookup(value)];
  if (!match) throw new InvalidSubject(value);
  return match;
}
export function storedSubjects(value: string) {
  const { code } = subject(value);
  const legacy = subjects[lookup(value)][3];
  return legacy ? [code, legacy] : [code];
}
const subjectInput = z
  .string()
  .max(512)
  .superRefine((value, ctx) => {
    if (lookup(value) < 0)
      ctx.addIssue({
        code: "custom",
        message: "INVALID_SUBJECT",
        params: { value },
      });
  })
  .meta({ examples: codes })
  .describe(
    "Canonical codes: " +
      subjectHelp +
      ". Existing aliases and names are accepted.",
  );
export const uuid = z.uuidv7();
const short = z.string().trim().min(1).max(512),
  text = z.string().max(64000).nullish(),
  score = z.number().nonnegative().nullish();
const scores = { score, max_score: score };
const valid = (x: { score?: number | null; max_score?: number | null }) =>
  x.score == null || x.max_score == null || x.score <= x.max_score;
const answer = z
  .strictObject({
    part: short.nullish(),
    answer: text,
    original_answer: text,
    explanation: text,
    answer_source: z
      .enum(["official", "teacher", "user", "ai", "unknown"])
      .default("unknown"),
    ...scores,
  })
  .refine(valid);
const type = z.enum(["mistake", "knowledge", "example", "note"]);
const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
export function instant(s: string, end = false) {
  return new Date(
    s.length === 10 ? s + (end ? "T23:59:59.999" : "T00:00:00") + "+08:00" : s,
  ).toISOString();
}
const tags = z.array(short).max(128).default([]);
export const fields = z.strictObject({
  subject: subjectInput,
  type: type.default("mistake"),
  title: short.nullish(),
  question: text,
  answers: z.array(answer).max(100).default([]),
  annotate_ai: text,
  annotate_human: text.describe("Only verbatim human remarks"),
  keywords: tags,
  error_types: tags,
  source: short.nullish(),
  source_group_id: short.nullish(),
  question_number: short.nullish(),
  ...scores,
  occurred_at: date.nullish(),
});
export const content = fields.refine(valid);
export const link = z.strictObject({
  attachment_id: uuid,
  role: z
    .enum(["question", "reference_answer", "original_answer", "notes", "other"])
    .default("other"),
  description: z.string().max(4000).nullish(),
  sort_order: z.int().default(0),
});
const links = z.array(link).max(16);
const create = fields.extend({ attachments: links.default([]) });
const expected = { expected_revision: z.int().positive().optional() },
  byId = { id: uuid },
  edit = { ...byId, ...expected };
const include_deleted = z.boolean().default(false);
const filters = {
  subject: subjectInput.optional(),
  type: type.optional(),
  source_group_id: short.optional(),
  occurred_from: date.optional(),
  occurred_to: date.optional(),
  created_from: date.optional(),
  created_to: date.optional(),
  include_deleted,
};
export const filter = z.strictObject(filters);
const page = {
  cursor: z.string().max(128).optional(),
  limit: z.int().min(1).max(100).default(20),
};
export const search = z.strictObject({
  ...filters,
  ...page,
  query: z.string().trim().min(1).max(500).optional(),
  image_attachment_id: uuid.optional(),
  depth: z.enum(["fast", "deep"]).default("deep"),
  mode: z.enum(["keyword", "fulltext", "semantic", "hybrid"]).default("hybrid"),
  top_k: z.int().positive().max(50).default(20),
  min_score: z.number().min(-1).max(1).optional(),
  full: z.boolean().default(false),
});
export const upload = z.strictObject({
  filename: short,
  mime_type: short,
  size_bytes: z
    .int()
    .positive()
    .max(16 * 1024 * 1024),
  file: z
    .strictObject({
      download_url: z.url({ protocol: /^https$/ }),
      file_id: z.string().min(1).optional(),
      file_name: z.string().optional(),
      mime_type: z.string().optional(),
    })
    .optional(),
  drive_item_id: short.optional(),
  download_url: z.url({ protocol: /^https$/ }).optional(),
});
const period = {
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  granularity: z.enum(["day", "month", "total"]).optional(),
};
const resource = z.strictObject({
  detail: z.enum(["summary", "full"]).optional(),
  ...period,
  service: z
    .enum([
      "workers",
      "queues",
      "search",
      "d1",
      "r2",
      "onedrive",
      "embedding",
      "vectorize",
      "insights",
    ])
    .optional(),
});
export const schemas = {
  create_card: create,
  create_cards: z.strictObject({
    cards: z.array(z.unknown()).min(1).max(25),
    attachments: links.default([]),
  }),
  update_card: z.strictObject({
    ...edit,
    patch: fields.partial().extend({
      type: type.optional(),
      answers: z.array(answer).max(100).optional(),
      keywords: z.array(short).max(128).optional(),
      error_types: z.array(short).max(128).optional(),
    }),
  }),
  delete_card: z.strictObject(edit),
  restore_card: z.strictObject(edit),
  get_card: z.strictObject({ ...byId, include_deleted }),
  get_cards: z.strictObject({
    ids: z.array(uuid).min(1).max(25),
    include_deleted,
  }),
  list_cards: z.strictObject({ ...filters, ...page }),
  get_statistics: filter.extend({
    ...period,
    page_size: z.int().min(1).max(128).optional(),
    before_rowid: z.int().positive().optional(),
  }),
  get_usage: resource,
  get_cost: resource,
  search_cards: search,
  get_subjects: z.strictObject({}),
  add_attachment: z.strictObject({ ...edit, ...link.shape }),
  delete_attachment: z.strictObject(edit),
  restore_attachment: z.strictObject(edit),
  get_attachment: z.strictObject({ ...byId, include_deleted }),
  start_upload: upload,
  complete_upload: z.strictObject(byId),
  get_revisions: z.strictObject({ ...byId, ...page }),
  restore_revision: z.strictObject({ ...edit, revision: z.int().positive() }),
  retry_failed_jobs: z.strictObject({ id: uuid.optional() }),
  onedrive_connect: z.strictObject({}),
  onedrive_status: z.strictObject({}),
  onedrive_confirm: z.strictObject({
    session_id: uuid.optional(),
    confirmed: z.literal(true),
  }),
  onedrive_disconnect: z.strictObject({}),
};
export type Inputs = {
  [K in keyof typeof schemas]: z.infer<(typeof schemas)[K]>;
};
