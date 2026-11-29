import {
  globSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { babelParse, parse } from "vue/compiler-sfc";

export const imageExtension = /\.(?:avif|jpe?g|png|webp)$/i;
const codeExtensions = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"]);
const inlineElements = new Set([
  "a",
  "b",
  "br",
  "em",
  "i",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "wbr",
]);
const textProperties =
  /(?:^|[-_])(?:alt|description|heading|introduction|label|message|name|placeholder|subtitle|tagline|text|title)s?$/i;
const imageProperties =
  /^(?:src|image|cover|artwork|thumbnail|.*(?:Image|Cover|Background|Decoration)(?:Url)?)$/;

export function humanize(name) {
  const label = name
    .replace(/([\p{Ll}\d])([\p{Lu}])/gu, "$1 $2")
    .replace(/[._-]+/g, " ")
    .trim();
  return label.slice(0, 1).toUpperCase() + label.slice(1);
}

export function isInside(root, path) {
  const location = relative(root, path);
  return (
    location !== ".." &&
    !location.startsWith(".." + sep) &&
    !isAbsolute(location)
  );
}

function sourceFiles(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) throw new Error(`Source does not exist: ${path}`);
  if (stat.isFile()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith(".") || entry.name === "node_modules") return [];
    const child = resolve(path, entry.name);
    if (entry.isDirectory()) return sourceFiles(child);
    return entry.isFile() ? [child] : [];
  });
}

function inlineText(nodes) {
  let result = "";
  for (const node of nodes) {
    if (node.type === 2) {
      result += node.content.replace(/\s+/g, " ");
    } else if (
      node.type === 1 &&
      inlineElements.has(node.tag) &&
      !node.props.some((prop) => prop.type === 7)
    ) {
      const text = node.tag === "br" ? "\n" : inlineText(node.children);
      if (text === null) return null;
      result += text;
    } else if (node.type !== 3) {
      return null;
    }
  }
  return result;
}

function firstHeading(nodes) {
  for (const node of nodes) {
    if (node.type !== 1) continue;
    if (node.tag === "h1") {
      const text = inlineText(node.children)?.trim();
      if (text) return text.replace(/\s+/g, " ");
    }
    const nested = firstHeading(node.children);
    if (nested) return nested;
  }
}

function stringValue(node) {
  if (node?.type === "StringLiteral") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions.length) {
    return node.quasis[0].value.cooked;
  }
}

function isTextProperty(name) {
  return textProperties.test(name.replace(/([a-z])([A-Z])/g, "$1-$2"));
}

function walkSyntax(node, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value))
      value.forEach((child) => walkSyntax(child, visit));
    else if (value && typeof value === "object") walkSyntax(value, visit);
  }
}

export function scanSources({ root = process.cwd(), sources = ["src"] } = {}) {
  const site = realpathSync(root);
  const files = new Set();
  for (const source of sources) {
    const path = realpathSync(resolve(site, source));
    if (!isInside(site, path))
      throw new Error(`Source outside site: ${source}`);
    for (const file of sourceFiles(path)) files.add(file);
  }
  const candidates = [];
  let filesScanned = 0;

  for (const file of [...files].sort()) {
    const extension = extname(file);
    if (
      extension !== ".vue" &&
      extension !== ".json" &&
      !codeExtensions.has(extension)
    )
      continue;
    filesScanned++;
    const path = relative(site, file).split(sep).join("/");
    const source = readFileSync(file, "utf8");
    const seen = new Set();
    const filename = basename(file, extension);
    const segments = path.split("/");
    const pagesIndex = segments.indexOf("pages");
    const pageName =
      pagesIndex >= 0
        ? segments[pagesIndex + 1]?.replace(/\.[^.]+$/, "")
        : filename;
    let section = humanize(pageName || filename) || "Контент";
    const group = humanize(filename) || "Общее";

    function add(type, label, value, line, column) {
      const id =
        type === "image" ? value : JSON.stringify([line, column, label, value]);
      if (seen.has(id)) return;
      seen.add(id);
      candidates.push({
        file: path,
        ...(line ? { line, column } : {}),
        section,
        group,
        label,
        type,
        sourceValue: value,
      });
    }

    function addText(label, value, loc) {
      const cleaned = value?.replace(/[^\S\n]*\n[^\S\n]*/g, "\n").trim();
      if (cleaned && /\p{L}/u.test(cleaned)) {
        add(
          "text",
          humanize(label),
          cleaned,
          loc?.start.line,
          loc?.start.column,
        );
      }
    }

    function referencePath(reference) {
      if (typeof reference !== "string" || /^(?:[\w-]+:|\/\/)/.test(reference))
        return;
      const name = reference;
      if (name.startsWith("/src/")) return resolve(site, name.slice(1));
      if (name.startsWith("/")) return resolve(site, "public", name.slice(1));
      if (name.startsWith("@/")) return resolve(site, "src", name.slice(2));
      if (name.startsWith("src/") || name.startsWith("public/"))
        return resolve(site, name);
      return resolve(dirname(file), name);
    }

    function addImage(label, ref, loc) {
      const reference = ref?.split(/[?#]/, 1)[0];
      if (!imageExtension.test(reference ?? "")) return;
      const image = referencePath(reference);
      if (
        !image ||
        !isInside(site, image) ||
        !statSync(image, { throwIfNoEntry: false })?.isFile()
      )
        return;
      if (!isInside(site, realpathSync(image))) return;
      const value = relative(site, image).split(sep).join("/");
      add(
        "image",
        humanize(label || basename(value, extname(value))),
        value,
        loc?.start.line,
        loc?.start.column,
      );
    }

    function scanImageGlob(node) {
      const callee = node.callee;
      if (
        callee.type !== "MemberExpression" ||
        callee.computed ||
        callee.property.name !== "glob" ||
        callee.object.type !== "MetaProperty" ||
        callee.object.meta.name !== "import" ||
        callee.object.property.name !== "meta"
      )
        return;
      const argument = node.arguments[0];
      const patterns =
        argument?.type === "ArrayExpression"
          ? argument.elements.map(stringValue)
          : [stringValue(argument)];
      if (!patterns.every((pattern) => typeof pattern === "string")) return;
      const include = [];
      const exclude = [];
      for (const pattern of patterns) {
        const negative = pattern.startsWith("!");
        const file = referencePath(negative ? pattern.slice(1) : pattern);
        if (!file || !isInside(site, file)) continue;
        const list = negative ? exclude : include;
        list.push(relative(site, file).split(sep).join("/"));
      }
      if (!include.length) return;
      for (const match of globSync(include, { cwd: site, exclude }).sort()) {
        const ref = relative(dirname(file), resolve(site, match))
          .split(sep)
          .join("/");
        addImage("", "./" + ref, node.loc);
      }
    }

    function scanTemplate(node, text = true) {
      for (const child of node.children) {
        if (text && child.type === 2)
          addText("Текст", child.content.replace(/\s+/g, " "), child.loc);
        if (child.type !== 1 || ["svg", "style", "script"].includes(child.tag))
          continue;
        for (const prop of child.props) {
          if (prop.type !== 6) continue;
          if (isTextProperty(prop.name))
            addText(prop.name, prop.value?.content, prop.loc);
          if (imageProperties.test(prop.name))
            addImage("", prop.value?.content, prop.loc);
        }
        const content = text ? inlineText(child.children) : null;
        if (content !== null) {
          const slot = child.props.find(
            (prop) => prop.type === 7 && prop.name === "slot",
          );
          const label =
            /^h[1-6]$/.test(child.tag) || slot?.arg?.content === "title"
              ? "Заголовок"
              : /button$/i.test(child.tag)
                ? "Текст кнопки"
                : "Текст";
          addText(label, content, child.loc);
        }
        scanTemplate(child, text && content === null);
      }
    }

    function scanCode(code, lang) {
      const plugins = [];
      if (lang === "ts" || lang === "tsx") plugins.push("typescript");
      if (lang === "jsx" || lang === "tsx" || lang === "js")
        plugins.push("jsx");
      const { program } = babelParse(code, {
        sourceType: "unambiguous",
        plugins,
      });
      walkSyntax(program, (node) => {
        if (node.type === "CallExpression") scanImageGlob(node);
        if (
          node.type === "ImportDeclaration" ||
          node.type === "ExportNamedDeclaration" ||
          node.type === "ExportAllDeclaration"
        ) {
          addImage(
            node.specifiers?.[0]?.local?.name,
            node.source?.value,
            node.loc,
          );
        }
        if (node.type !== "ObjectProperty" || node.computed) return;
        const name = node.key.name ?? stringValue(node.key);
        if (!name) return;
        const value =
          node.value.type === "ArrayExpression"
            ? node.value.elements.map(stringValue)
            : [stringValue(node.value)];
        if (
          isTextProperty(name) &&
          value.length &&
          value.every((entry) => typeof entry === "string")
        ) {
          addText(name, value.join("\n"), node.loc);
        }
        if (imageProperties.test(name)) addImage(name, value[0], node.loc);
      });
    }

    function scanJson(data, key = "") {
      if (typeof data === "string") {
        if (imageExtension.test(data)) addImage(key, data);
        else if (
          !/^[\w-]+:/.test(data) &&
          (isTextProperty(key.split(".").at(-1) ?? "") ||
            (/\p{L}/u.test(data) && /[^\x00-\x7F]|\s/.test(data)))
        ) {
          addText(key || "Текст", data);
        }
      } else if (data && typeof data === "object") {
        for (const [part, value] of Object.entries(data)) {
          scanJson(value, key ? `${key}.${part}` : part);
        }
      }
    }

    try {
      if (extension === ".vue") {
        const { descriptor, errors } = parse(source, { filename: path });
        if (errors.length) throw new Error(errors.map(String).join("; "));
        const template = descriptor.template?.ast;
        const heading = template && firstHeading(template.children);
        if (heading) section = heading;
        if (template) scanTemplate(template);
        for (const block of [descriptor.script, descriptor.scriptSetup]) {
          if (block) scanCode(block.content, block.lang || "js");
        }
      } else if (extension === ".json") {
        scanJson(JSON.parse(source));
      } else {
        scanCode(source, extension.slice(1));
      }
    } catch (error) {
      throw new Error(`Cannot scan ${path}: ${error.message}`, {
        cause: error,
      });
    }
  }
  return { filesScanned, candidates };
}
