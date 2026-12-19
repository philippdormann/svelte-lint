import type { AST, Identifier, Scopes } from "svelte-ast";
import { walk } from "svelte-ast/walk";

// eslint-plugin-svelte's `svelte/prefer-const`: the base prefer-const
// rule, except variables declared from `$props()` or `$derived` stay
// `let`, as Svelte's docs declare them, and a legacy `export let` prop
// is left alone, since a parent can write it. A `$state` variable that
// is never reassigned is still reported, as is one the markup only
// mutates (`bind:value={h.count}`) or reads: only a write of a new
// value counts. `bun lint`'s own prefer-const stays available for
// scripts; this rule is the rune-aware one for components, so having
// both on reports a variable twice.

const EXCLUDED_RUNES = ["$props", "$derived"];

export interface PreferConst {
  /** The identifier that declares the variable. */
  node: Identifier;
  name: string;
  /** `let` to `const`, only when every variable of the declaration goes. */
  fix?: { start: number; end: number; text: string };
}

function excludedRune(rune: string | null): boolean {
  return (
    rune !== null &&
    EXCLUDED_RUNES.some((name) => rune === name || rune.startsWith(`${name}.`))
  );
}

/** The identifiers a declaration pattern binds, defaults aside. */
function patternIds(pattern: AST.SvelteNode, into: Identifier[]): void {
  switch (pattern.type) {
    case "Identifier":
      into.push(pattern);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        patternIds(
          property.type === "RestElement" ? property.argument : property.value,
          into,
        );
      }
      break;
    case "ArrayPattern":
      for (const element of pattern.elements) {
        if (element) patternIds(element, into);
      }
      break;
    case "AssignmentPattern":
      patternIds(pattern.left, into);
      break;
    case "RestElement":
      patternIds(pattern.argument, into);
      break;
  }
}

// `$count = 1` writes `count` through the store, which the scopes
// record as a mutation of it rather than a write: a `const` would
// refuse it, so it counts as a reassignment here.
function isWritten(reference: {
  writes: boolean;
  store: boolean;
  parent: AST.SvelteNode;
}): boolean {
  return (
    reference.writes ||
    (reference.store &&
      (reference.parent.type === "AssignmentExpression" ||
        reference.parent.type === "UpdateExpression"))
  );
}

/**
 * Each `let` binding that is never assigned a new value again,
 * in either script, looking at references from the markup too.
 */
export function preferConstDeclarations(
  ast: AST.Root,
  scopes: Scopes,
): PreferConst[] {
  const found: PreferConst[] = [];
  for (const program of [ast.module?.content, ast.instance?.content]) {
    if (!program) continue;
    walk(program, {
      enter(node) {
        if (node.type !== "VariableDeclaration") return;
        if (node.kind !== "let") return;
        const declared: { id: Identifier; declarator: AST.SvelteNode }[] = [];
        for (const declarator of node.declarations) {
          const ids: Identifier[] = [];
          patternIds(declarator.id, ids);
          for (const id of ids) declared.push({ id, declarator });
        }
        const candidates = declared.filter(({ id, declarator }) => {
          // `const` without an initializer is a syntax error.
          if (!("init" in declarator) || declarator.init == null) return false;
          const binding = scopes.bindingOf(id);
          if (!binding || binding.kind !== node.kind) return false;
          if (binding.prop !== null) return false;
          if (excludedRune(binding.rune)) return false;
          return binding.references.every((r) => !isWritten(r));
        });
        const fix =
          candidates.length === declared.length && candidates.length > 0
            ? { start: node.start, end: node.start + node.kind.length, text: "const" }
            : undefined;
        for (const { id } of candidates) {
          found.push({ node: id, name: id.name, ...(fix && { fix }) });
        }
      },
    });
  }
  return found;
}
