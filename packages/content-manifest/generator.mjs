import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { humanize, imageExtension, isInside } from "./scan-sources.mjs";

export { scanSources } from "./scan-sources.mjs";

const fieldTypes = new Set(["text", "image"]);
const reservedKeys = new Set(["__proto__", "constructor", "prototype"]);

function validateImage(root, key, value) {
  const path = resolve(root, value);
  const valid =
    imageExtension.test(value) &&
    !value.includes("\\") &&
    value.split("/").every((part) => part && part !== "." && part !== "..") &&
    isInside(root, path) &&
    statSync(path, { throwIfNoEntry: false })?.isFile() &&
    isInside(root, realpathSync(path));
  if (!valid) throw new Error(`Missing or invalid image for ${key}: ${value}`);
}

function indexFields(fields, name) {
  if (!Array.isArray(fields)) throw new Error(`Invalid ${name} fields`);
  const result = new Map();
  for (const field of fields) {
    const { key, type, sourceValue, value } = field ?? {};
    if (
      typeof key !== "string" ||
      !key.trim() ||
      reservedKeys.has(key) ||
      !fieldTypes.has(type) ||
      typeof sourceValue !== "string" ||
      (name === "previous" && typeof value !== "string")
    ) {
      throw new Error(`Invalid ${name} field: ${key ?? "(missing key)"}`);
    }
    if (result.has(key)) throw new Error(`Duplicate ${name} field: ${key}`);
    result.set(key, field);
  }
  return result;
}

function fieldLabels(field) {
  const [, page, group, ...name] = field.key.split(".");
  const pick = (...values) =>
    values.find((value) => typeof value === "string" && value.trim());
  return {
    section: pick(field.section, humanize(page ?? ""), "Контент"),
    group: pick(field.group, humanize(group ?? ""), "Общее"),
    label: pick(field.label, humanize(name.join(" ")), humanize(field.key)),
  };
}

export function generateContentManifest({
  root = process.cwd(),
  fields,
  output = "content-manifest.json",
}) {
  const site = realpathSync(root);
  const path = resolve(site, output);
  if (!isInside(site, path))
    throw new Error(`Manifest outside site: ${output}`);
  // Resolve the parent as well, including when the output does not exist yet.
  const parent = realpathSync(dirname(path));
  if (!isInside(site, parent))
    throw new Error(`Manifest outside site: ${output}`);

  let previous = new Map();
  const existing = statSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile() || !isInside(site, realpathSync(path))) {
      throw new Error(`Invalid manifest path: ${output}`);
    }
    const old = JSON.parse(readFileSync(path, "utf8"));
    if (old?.schemaVersion !== 1)
      throw new Error("Unsupported content manifest");
    previous = indexFields(old.fields, "previous");
  }

  const current = indexFields(fields, "current");
  for (const old of previous.values()) {
    if (
      old.value !== old.sourceValue &&
      current.get(old.key)?.type !== old.type
    ) {
      throw new Error(`Published override has no matching field: ${old.key}`);
    }
  }

  const manifest = { schemaVersion: 1, fields: [] };
  for (const field of current.values()) {
    const { key, type, sourceValue } = field;
    const old = previous.get(key);
    const value =
      old?.type === type && old.sourceValue !== old.value
        ? old.value
        : sourceValue;
    if (type === "image") {
      validateImage(site, key, sourceValue);
      if (value !== sourceValue) validateImage(site, key, value);
    }
    manifest.fields.push({
      key,
      ...fieldLabels(field),
      type,
      value,
      sourceValue,
    });
  }
  const temporary = mkdtempSync(join(parent, ".content-manifest-"));
  try {
    const staged = join(temporary, "manifest.json");
    writeFileSync(staged, JSON.stringify(manifest, null, 2) + "\n");
    renameSync(staged, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  return manifest;
}
