import type { Env } from "./core.ts";
import { observed, mark } from "./observe.ts";

export function vectorIndex(
  e: Env,
  index: VectorizeIndex,
  kind: "document" | "visual",
) {
  const base = "vectorize_" + kind + "_";
  function run<T>(op: string, task: () => Promise<T>) {
    return observed(e, base + op, task);
  }
  return {
    async query(
      values: number[] | Float32Array | Float64Array,
      options: VectorizeQueryOptions,
    ) {
      mark(e, base + "query", "queried_dimensions", values.length);
      const result = await run("query", () => index.query(values, options));
      mark(e, base + "query", "returned_candidates", result.matches.length);
      return result;
    },
    getByIds: (ids: string[]) => run("get", () => index.getByIds(ids)),
    async upsert(v: VectorizeVector[]) {
      const result = await run("upsert", () => index.upsert(v));
      mark(e, base + "upsert", "mutation_accepted");
      mark(e, base + "upsert", "upserted_vectors", v.length);
      return result;
    },
    async deleteByIds(ids: string[]) {
      const result = await run("delete", () => index.deleteByIds(ids));
      mark(e, base + "delete", "mutation_accepted");
      mark(e, base + "delete", "deleted_vectors", ids.length);
      return result;
    },
  };
}
