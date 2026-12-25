/**
 * The checks on `registry.json`'s `withdrawn` list: the plugins ReadAware
 * refuses to install and stops running (README → Reports and withdrawals). An
 * app that cannot read an entry skips it and the plugin keeps running, and one
 * that has seen a higher `revision` ignores the list, so a mistake here fails
 * the check instead of reaching readers.
 */
import semver from "semver";

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isExactVersion = (value) => typeof value === "string" && semver.valid(value) === value;

/** What is wrong with `registry.withdrawn` by itself. */
export function withdrawnProblems(registry) {
  const { withdrawn } = registry;
  if (!isRecord(withdrawn)) return ["registry.json must have a withdrawn object with revision and plugins"];
  const problems = [];
  for (const key of Object.keys(withdrawn)) {
    if (!["revision", "plugins"].includes(key)) problems.push(`withdrawn: unknown field "${key}"`);
  }
  if (!Number.isSafeInteger(withdrawn.revision) || withdrawn.revision < 1) {
    problems.push("withdrawn.revision must be a positive integer");
  }
  if (!Array.isArray(withdrawn.plugins)) return [...problems, "withdrawn.plugins must be an array"];
  const ids = new Set();
  for (const entry of withdrawn.plugins) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !ID_PATTERN.test(entry.id)) {
      problems.push(`withdrawn: ${JSON.stringify(entry)} needs the plugin's id`);
      continue;
    }
    const label = `withdrawn "${entry.id}"`;
    if (ids.has(entry.id)) problems.push(`${label}: listed twice`);
    ids.add(entry.id);
    for (const key of Object.keys(entry)) {
      if (!["id", "through"].includes(key)) problems.push(`${label}: unknown field "${key}"`);
    }
    if ("through" in entry && !isExactVersion(entry.through)) {
      problems.push(`${label}: through must be an exact version such as "1.2.0"`);
      continue;
    }
    const listed = registry.plugins.find((plugin) => plugin?.id === entry.id);
    if (listed && !(entry.through && isExactVersion(listed.version) && semver.gt(listed.version, entry.through))) {
      problems.push(
        `${label}: the registry still lists ${listed.version}; remove it or list a release after the withdrawn ones`,
      );
    }
  }
  return problems;
}

/** What is wrong with the step from the `before` list to the `after` list; `before` is absent in a registry older than the list. */
export function withdrawnChangeProblems(before, after) {
  if (!isRecord(before) || !Number.isSafeInteger(before.revision) || !isRecord(after)) return [];
  const content = (list) =>
    JSON.stringify(
      (Array.isArray(list.plugins) ? list.plugins : [])
        .map((entry) => [String(entry?.id), entry?.through ?? null])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  if (after.revision < before.revision) {
    return [`withdrawn.revision went from ${before.revision} to ${after.revision}: apps would ignore the list`];
  }
  if (after.revision === before.revision && content(before) !== content(after)) {
    return [`withdrawn.plugins changed: raise withdrawn.revision above ${before.revision}`];
  }
  return [];
}
