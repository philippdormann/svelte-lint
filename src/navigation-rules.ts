import type { AST, Binding, Program, Scopes } from "svelte-ast";
import { markupVisitorKeys, walk } from "svelte-ast/walk";

// eslint-plugin-svelte's `svelte/no-navigation-without-resolve`: an
// internal URL must go through `resolve()` from `$app/paths`, so the
// base path is prefixed and the route is type-checked. Checked
// syntactically, from the scopes svelte-ast already built: a value is
// resolved when it starts with a `resolve()`/`asset()` call (aliases
// followed), followed only by a query string or fragment, and a
// variable is followed to its initializer and every plain assignment,
// all of which must resolve. What the plugin knows from types it
// cannot know here — a `ResolvedPathname` parameter or prop is taken
// on its annotation's word — so anything else unprovable is left
// alone rather than reported. The plugin's `ignore*` options and its
// reading of `svelte.config` (trailing slash, base) are not
// implemented: severities are all this linter configures, and it
// never loads the project's Svelte config.

type Node = AST.SvelteNode;

export interface NavigationIssue {
  node: { start: number; end: number };
  message: string;
}

interface Context {
  scopes: Scopes;
  source: string;
  imports: Map<string, { source: string; imported: string }>;
}

type Verdict = "ok" | "bad" | "unknown" | "empty";

function span(node: Node): { start: number; end: number } | undefined {
  const start = (node as { start?: unknown }).start;
  const end = (node as { end?: unknown }).end;
  return typeof start === "number" && typeof end === "number"
    ? { start, end }
    : undefined;
}

function collectImports(
  programs: readonly Node[],
): Context["imports"] {
  const imports: Context["imports"] = new Map();
  for (const program of programs) {
    walk(program, {
      enter(node) {
        if (node.type !== "ImportDeclaration") return;
        if (typeof node.source.value !== "string") return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          if (specifier.imported.type !== "Identifier") continue;
          imports.set(specifier.local.name, {
            source: node.source.value,
            imported: specifier.imported.name,
          });
        }
      },
    });
  }
  return imports;
}

/** What an identifier was imported as, following plain aliases. */
function importedFrom(
  node: Node,
  context: Context,
  depth = 0,
): { source: string; imported: string } | null {
  if (node.type !== "Identifier" || depth > 4) return null;
  const binding = context.scopes.bindingOf(node);
  if (!binding) return null;
  if (binding.kind === "import") return context.imports.get(node.name) ?? null;
  const initial = binding.initial;
  if (initial && initial.type === "Identifier") {
    return importedFrom(initial, context, depth + 1);
  }
  return null;
}

function isResolveCall(node: Node, context: Context): boolean {
  if (node.type !== "CallExpression" || node.callee.type !== "Identifier") {
    return false;
  }
  const found = importedFrom(node.callee, context);
  return (
    found !== null &&
    found.source === "$app/paths" &&
    (found.imported === "resolve" || found.imported === "asset")
  );
}

/** The `$app/navigation` function a call calls, if any. */
function navigationCallee(node: Node, context: Context): string | null {
  if (node.type !== "CallExpression" || node.callee.type !== "Identifier") {
    return null;
  }
  const found = importedFrom(node.callee, context);
  if (!found || found.source !== "$app/navigation") return null;
  return ["goto", "pushState", "replaceState"].includes(found.imported)
    ? found.imported
    : null;
}

/** A value that starts an external URL: whatever follows stays external. */
function isExternalStart(node: Node, context: Context): boolean {
  switch (node.type) {
    case "Literal":
      return (
        typeof node.value === "string" &&
        (node.value.startsWith("//") ||
          /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(node.value))
      );
    case "TemplateLiteral": {
      const first = node.quasis[0]?.value.cooked ?? "";
      return (
        first.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(first)
      );
    }
    case "BinaryExpression":
      return node.operator === "+" && isExternalStart(node.left, context);
    case "ConditionalExpression":
      return (
        isExternalStart(node.consequent, context) &&
        isExternalStart(node.alternate, context)
      );
    case "Identifier": {
      const binding = context.scopes.bindingOf(node);
      if (!binding) return false;
      const { values, badWrite } = followedValues(binding);
      return (
        !badWrite &&
        values.length > 0 &&
        values.every((value) => isExternalStart(value, context))
      );
    }
    default:
      return false;
  }
}

function stringVerdict(value: string): Verdict {
  if (value === "") return "empty";
  if (value.startsWith("?") || value.startsWith("#")) return "ok";
  if (value.startsWith("//")) return "ok";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return "ok";
  return "bad";
}

function isWritten(reference: {
  writes: boolean;
  store: boolean;
  parent: Node;
}): boolean {
  return (
    reference.writes ||
    (reference.store &&
      (reference.parent.type === "AssignmentExpression" ||
        reference.parent.type === "UpdateExpression"))
  );
}

/**
 * The values a variable is followed to: its initializer and the right
 * of every plain `=` assignment. Any other write — `+=`, `++`,
 * `bind:`, a `for` target — makes following it unsound.
 */
function followedValues(
  binding: Binding,
): { values: Node[]; badWrite: boolean } {
  const values: Node[] = binding.initial ? [binding.initial] : [];
  let badWrite = false;
  for (const reference of binding.references) {
    if (!isWritten(reference)) continue;
    const parent = reference.parent;
    if (parent.type === "AssignmentExpression" && parent.operator === "=") {
      values.push(parent.right);
    } else {
      badWrite = true;
    }
  }
  return { values, badWrite };
}

function combine(verdicts: Verdict[]): Verdict {
  if (verdicts.some((v) => v === "bad")) return "bad";
  if (verdicts.every((v) => v === "ok" || v === "empty")) {
    return verdicts.length > 0 && verdicts.every((v) => v === "empty")
      ? "empty"
      : "ok";
  }
  return "unknown";
}

/** After a resolved start, only a query string or fragment may follow. */
function isAppendage(
  node: Node,
  context: Context,
  seen: ReadonlySet<unknown>,
): boolean {
  switch (node.type) {
    case "Literal":
      return (
        typeof node.value === "string" &&
        (node.value.startsWith("?") || node.value.startsWith("#"))
      );
    case "TemplateLiteral": {
      const first = node.quasis[0]?.value.cooked ?? "";
      return first.startsWith("?") || first.startsWith("#");
    }
    case "ConditionalExpression":
      return (
        isAppendage(node.consequent, context, seen) &&
        isAppendage(node.alternate, context, seen)
      );
    case "BinaryExpression":
      return node.operator === "+" && isAppendage(node.left, context, seen);
    case "Identifier": {
      const binding = context.scopes.bindingOf(node);
      if (!binding || seen.has(binding)) return false;
      const next = new Set(seen).add(binding);
      const { values, badWrite } = followedValues(binding);
      return (
        !badWrite &&
        values.length > 0 &&
        values.every((value) => isAppendage(value, context, next))
      );
    }
    default:
      return false;
  }
}

type Part = { text: string } | { expr: Node };

function classifyParts(parts: readonly Part[], context: Context): Verdict {
  let index = 0;
  while (index < parts.length) {
    const part = parts[index];
    if (!("text" in part) || part.text !== "") break;
    index++;
  }
  if (index === parts.length) return "empty";
  const first = parts[index];
  if ("text" in first) return stringVerdict(first.text);
  const base = classify(first.expr, context, new Set());
  if (base !== "ok") return base;
  for (const part of parts.slice(index + 1)) {
    if ("expr" in part) continue;
    if (part.text === "") continue;
    if (part.text.startsWith("?") || part.text.startsWith("#")) continue;
    return "bad";
  }
  return "ok";
}

function classifyIdentifier(
  node: Extract<Node, { type: "Identifier" }>,
  context: Context,
  seen: ReadonlySet<unknown>,
): Verdict {
  if (node.name === "null" || node.name === "undefined") return "ok";
  const binding = context.scopes.bindingOf(node);
  if (!binding || seen.has(binding)) return "unknown";
  // A `ResolvedPathname` annotation says what types would: resolved.
  const declared = binding.node;
  if (declared) {
    const near = context.source.slice(
      declared.start,
      Math.min(declared.end + 64, context.source.length),
    );
    if (/: ?ResolvedPathname\b/.test(near)) return "ok";
  }
  const next = new Set(seen).add(binding);
  const { values, badWrite } = followedValues(binding);
  if (badWrite) return "bad";
  if (values.length === 0) return "bad";
  return combine(values.map((value) => classify(value, context, next)));
}

function classify(
  node: Node,
  context: Context,
  seen: ReadonlySet<unknown>,
): Verdict {
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string"
        ? stringVerdict(node.value)
        : "unknown";
    case "TemplateLiteral": {
      const parts: Part[] = [];
      node.quasis.forEach((quasi, i) => {
        parts.push({ text: quasi.value.cooked ?? "" });
        const expression = node.expressions[i];
        if (expression) parts.push({ expr: expression });
      });
      return classifyParts(parts, context);
    }
    case "BinaryExpression": {
      if (node.operator !== "+") return "unknown";
      if (isExternalStart(node.left, context)) return "ok";
      const left = classify(node.left, context, seen);
      if (left === "bad" || left === "unknown") return left;
      if (left === "empty") return classify(node.right, context, seen);
      return isAppendage(node.right, context, seen) ? "ok" : "bad";
    }
    case "ConditionalExpression":
      return combine([
        classify(node.consequent, context, seen),
        classify(node.alternate, context, seen),
      ]);
    case "CallExpression":
      return isResolveCall(node, context) ? "ok" : "unknown";
    case "Identifier":
      return classifyIdentifier(node, context, seen);
    default:
      return "unknown";
  }
}

/**
 * `goto('', { shallow: true })` needs no resolve: the empty URL keeps
 * the current one. A spread or computed key after `shallow` might
 * override it, so it disqualifies; an options variable is followed
 * only while nothing writes it.
 */
function isShallowOptions(
  node: Node | undefined,
  context: Context,
  depth = 0,
): boolean {
  if (!node || depth > 4) return false;
  if (node.type === "Identifier") {
    const binding = context.scopes.bindingOf(node);
    if (!binding || !binding.initial) return false;
    if (binding.references.some(isWritten)) return false;
    return isShallowOptions(binding.initial, context, depth + 1);
  }
  if (node.type !== "ObjectExpression") return false;
  let shallowAt = -1;
  let shallowTrue = false;
  node.properties.forEach((property, i) => {
    if (property.type !== "Property" || property.computed) return;
    const key =
      property.key.type === "Identifier"
        ? property.key.name
        : property.key.type === "Literal" && typeof property.key.value === "string"
          ? property.key.value
          : null;
    if (key !== "shallow") return;
    shallowAt = i;
    shallowTrue =
      property.value.type === "Literal" && property.value.value === true;
  });
  if (shallowAt < 0 || !shallowTrue) return false;
  return node.properties
    .slice(shallowAt + 1)
    .every(
      (property) => property.type === "Property" && !property.computed,
    );
}

function hasExternalRel(element: AST.RegularElement): boolean {
  const rel = element.attributes.find(
    (a) => a.type === "Attribute" && a.name.toLowerCase() === "rel",
  );
  if (!rel || rel.type !== "Attribute" || rel.value === true) return false;
  const texts: string[] = [];
  const fromExpression = (expr: Node): void => {
    if (expr.type === "Literal" && typeof expr.value === "string") {
      texts.push(expr.value);
    } else if (expr.type === "TemplateLiteral") {
      for (const quasi of expr.quasis) texts.push(quasi.value.cooked ?? "");
    }
  };
  if (Array.isArray(rel.value)) {
    for (const part of rel.value) {
      if (part.type === "Text") texts.push(part.data);
      else fromExpression(part.expression);
    }
  } else {
    fromExpression(rel.value.expression);
  }
  return texts.join(" ").split(/\s+/).includes("external");
}

function checkHref(
  element: AST.RegularElement,
  context: Context,
  issues: NavigationIssue[],
): void {
  if (element.name.toLowerCase() !== "a") return;
  const href = element.attributes.find(
    (a) => a.type === "Attribute" && a.name.toLowerCase() === "href",
  );
  if (!href || href.type !== "Attribute" || href.value === true) return;
  if (hasExternalRel(element)) return;
  let verdict: Verdict;
  if (Array.isArray(href.value)) {
    const parts: Part[] = href.value.map((part) =>
      part.type === "Text"
        ? { text: part.data }
        : { expr: part.expression },
    );
    verdict = classifyParts(parts, context);
  } else {
    verdict = classify(href.value.expression, context, new Set());
  }
  if (verdict !== "bad" && verdict !== "empty") return;
  const at = span(href);
  if (at) {
    issues.push({ node: at, message: "Unexpected href link without resolve()." });
  }
}

function checkCall(
  node: Node,
  context: Context,
  issues: NavigationIssue[],
): void {
  if (node.type !== "CallExpression") return;
  const name = navigationCallee(node, context);
  if (!name) return;
  const arg = node.arguments[0];
  if (!arg || arg.type === "SpreadElement") return;
  let bad: boolean;
  if (name === "goto") {
    const verdict = classify(arg, context, new Set());
    bad =
      verdict === "bad" ||
      (verdict === "empty" &&
        !isShallowOptions(node.arguments[1], context));
  } else {
    bad = classify(arg, context, new Set()) === "bad";
  }
  if (!bad) return;
  const at = span(arg);
  if (at) {
    issues.push({
      node: at,
      message: `Unexpected ${name}() call without resolve().`,
    });
  }
}

/** Every internal navigation in the component that skips `resolve()`. */
export function navigationIssues(
  ast: AST.Root,
  scopes: Scopes,
  source: string,
): NavigationIssue[] {
  const programs: Program[] = [];
  if (ast.module?.content) programs.push(ast.module.content);
  if (ast.instance?.content) programs.push(ast.instance.content);
  const context: Context = { scopes, source, imports: collectImports(programs) };
  const issues: NavigationIssue[] = [];
  for (const program of programs) {
    walk(program, {
      enter(node) {
        checkCall(node, context, issues);
      },
    });
  }
  if (ast.fragment) {
    walk(
      ast.fragment,
      {
        enter(node) {
          checkCall(node, context, issues);
          if (node.type === "RegularElement") {
            checkHref(node, context, issues);
          }
        },
      },
      markupVisitorKeys,
    );
  }
  return issues;
}
