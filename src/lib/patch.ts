/**
 * "Did this patched field GENUINELY change?" — the shared predicate behind
 * every guarded UPDATE in the domain layer (review N7, N9).
 *
 * Guarded updates matter beyond tidiness. A spurious "changed" demotes an
 * AI-drafted estimate line's `review_state` from `accepted` to `edited`,
 * flips the linked `ai_event.disposition`, and moves the SC-002 acceptance
 * metric — a builder could drive twenty accepted lines from a 100%
 * acceptance rate to 0% by opening each one and pressing Save without
 * typing anything. A spurious "unchanged" is worse: it silently drops a
 * real edit and skips its audit row. Everywhere else the cost is smaller
 * but real — an `audit_log` row whose `previousValue` equals its
 * `newValue` is noise in a trail that exists to show what changed.
 *
 * Pure module — no env, no DB, no `server-only` — so the rule is unit
 * testable on its own and importable from any layer.
 */

/**
 * Structural equality for a `jsonb` column's value (e.g.
 * `condition_modifier.condition`, the stored predicate a form authors). Key
 * ORDER is not a change; a differing VALUE TYPE is (`{c: 1}` vs `{c: "1"}`
 * compare unequal — leaf values are compared with `===`, never coerced).
 */
function jsonEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => jsonEquals(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => key in right && jsonEquals(left[key], right[key]));
}

/**
 * Does a patched value genuinely differ from the one already on the row?
 *
 *   - `undefined` for `next` means "this key is not in the patch" — never a
 *     change. It is therefore distinct from `null`, which means "set this
 *     nullable column to NULL" and IS a change against a non-null value.
 *   - Primitives compare strictly: no coercion, so `null`, `false`, `""`
 *     and `0` are all distinct from one another.
 *   - Objects (`jsonb` columns) compare structurally — by value, not by
 *     reference, and not by key order.
 *   - Numbers compare numerically only when BOTH sides are numbers.
 *
 * The type predicate lets a call site write
 * `if (isChanged(existing.x, patch.x)) changes.x = patch.x;` and have
 * `patch.x` narrowed past `undefined` for the assignment.
 *
 * Use it for every field of a guarded update, then skip the UPDATE and the
 * audit row entirely when nothing accumulated.
 */
export function isChanged<T>(existing: unknown, next: T): next is Exclude<T, undefined> {
  if (next === undefined) return false;
  if (existing === next) return false;
  if (existing === null || existing === undefined) return true;
  // Review N9: compare numerically ONLY when both sides really are numbers.
  // The earlier shape of this guard fired when EITHER side was a number and
  // coerced the other with `Number()`, which maps `null`, `false`, `""`,
  // `[]` and `[n]` onto finite numbers — so against a `jsonb` column (whose
  // patch type is `unknown`, not a pinned number) genuine edits like
  // `0 -> null`, `1 -> true`, `0 -> "0"`, `"" -> 0` and `[] -> 0` read as
  // "unchanged" and were silently dropped, audit row and all.
  if (typeof existing === "number" && typeof next === "number") return existing !== next;
  if (typeof existing === "object" && typeof next === "object") return !jsonEquals(existing, next);
  return true;
}
