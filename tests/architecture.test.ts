import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC_ROOT = path.resolve(process.cwd(), "src");

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

interface ExtractedImport {
  specifier: string;
  isTypeOnly: boolean;
}

function extractImports(filePath: string, sourceText: string): ExtractedImport[] {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ES2022, true);
  const imports: ExtractedImport[] = [];

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: Boolean(node.importClause?.isTypeOnly)
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        isTypeOnly: Boolean(node.isTypeOnly)
      });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteral(firstArg)) {
        imports.push({
          specifier: firstArg.text,
          isTypeOnly: false
        });
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require"
    ) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteral(firstArg)) {
        imports.push({
          specifier: firstArg.text,
          isTypeOnly: false
        });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return imports;
}

function findForbiddenConstructs(filePath: string, sourceText: string): string[] {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ES2022, true);
  const violations: string[] = [];

  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && node.text === "unzipSync") {
      violations.push("forbidden identifier 'unzipSync'");
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "eval"
    ) {
      violations.push("forbidden call 'eval('");
    }
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Function"
    ) {
      violations.push("forbidden 'new Function'");
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Function"
    ) {
      violations.push("forbidden call 'Function('");
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

function toPosixRelFromSrc(filePath: string): string {
  return path.relative(SRC_ROOT, filePath).replace(/\\/g, "/");
}

function resolveRelativeToSrc(fromFile: string, specifier: string): string {
  const resolved = path.resolve(
    path.dirname(fromFile),
    specifier.replace(/\.(js|mjs|cjs)$/, ".ts")
  );
  return path.relative(SRC_ROOT, resolved).replace(/\\/g, "/");
}

function getLayer(relFromSrc: string): string {
  return relFromSrc.split("/")[0] ?? "";
}

describe("Architecture Fitness Function (5-Layer Unidirectional Dependency & Security Bans)", () => {
  const files = collectTsFiles(SRC_ROOT);

  it("discovers TypeScript source files under src/", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it("enforces strict 5-layer dependency directions across src/", () => {
    const errors: string[] = [];

    for (const filePath of files) {
      const rel = toPosixRelFromSrc(filePath);
      const layer = getLayer(rel);
      const sourceText = readFileSync(filePath, "utf8");
      const imports = extractImports(filePath, sourceText);

      for (const imp of imports) {
        const spec = imp.specifier;
        const isRelative = spec.startsWith("./") || spec.startsWith("../");

        if (isRelative) {
          const targetRel = resolveRelativeToSrc(filePath, spec);
          const targetLayer = getLayer(targetRel);

          if (targetRel.startsWith("..")) {
            errors.push(`${rel}: relative import escapes src/: ${spec}`);
            continue;
          }

          if (layer === "contracts" && targetLayer !== "contracts") {
            errors.push(`${rel}: contracts layer cannot import ${targetLayer} (${spec})`);
          } else if (
            layer === "domain" &&
            targetLayer !== "domain" &&
            targetLayer !== "contracts"
          ) {
            errors.push(`${rel}: domain layer cannot import ${targetLayer} (${spec})`);
          } else if (layer === "stages") {
            if (
              targetLayer !== "stages" &&
              targetLayer !== "domain" &&
              targetLayer !== "contracts"
            ) {
              errors.push(`${rel}: stages layer cannot import ${targetLayer} (${spec})`);
            }
            if (targetLayer === "stages") {
              const myStage = rel.split("/")[1];
              const targetStage = targetRel.split("/")[1];
              if (myStage !== targetStage) {
                errors.push(`${rel}: cross-stage import forbidden (${myStage} -> ${targetStage})`);
              }
            }
          } else if (layer === "adapters") {
            if (targetLayer === "stages" || targetLayer === "composition") {
              errors.push(`${rel}: adapters layer cannot reverse-import ${targetLayer} (${spec})`);
            }
          }
          continue;
        }

        // External / node:* imports
        if (layer === "contracts") {
          if (spec !== "zod" && !spec.startsWith("zod/")) {
            errors.push(`${rel}: contracts layer only allows 'zod', got '${spec}'`);
          }
        } else if (layer === "domain") {
          const allowedDomain =
            spec === "json5" ||
            spec === "node:crypto" ||
            spec === "node:path/posix" ||
            (spec === "@gkd-kit/api" && imp.isTypeOnly);
          if (!allowedDomain) {
            errors.push(`${rel}: domain layer forbids '${spec}'`);
          }
        } else if (layer === "stages") {
          const allowedStages = spec === "@gkd-kit/api" && imp.isTypeOnly;
          if (!allowedStages) {
            errors.push(`${rel}: stages layer forbids external/node import '${spec}'`);
          }
        } else if (layer === "adapters") {
          const adapterName = rel.split("/")[1] ?? "";
          if (
            (spec === "@gkd-kit/selector" ||
              spec.startsWith("@gkd-kit/selector/") ||
              spec === "redos-detector") &&
            adapterName !== "gkd-selector"
          ) {
            errors.push(`${rel}: '${spec}' is confined to src/adapters/gkd-selector/`);
          }
          if (spec === "fflate" && adapterName !== "archive") {
            errors.push(`${rel}: 'fflate' is confined to src/adapters/archive/`);
          }
          if (
            spec === "undici" &&
            adapterName !== "http" &&
            adapterName !== "github" &&
            adapterName !== "ai"
          ) {
            errors.push(`${rel}: 'undici' is not allowed in adapters/${adapterName}/`);
          }
          if (spec === "node:worker_threads" && adapterName !== "worker") {
            errors.push(`${rel}: 'node:worker_threads' is confined to src/adapters/worker/`);
          }
        }
      }
    }

    expect(errors).toEqual([]);
  });

  it("bans unzipSync, eval(, new Function, and node:vm globally across src/", () => {
    const violations: string[] = [];

    for (const filePath of files) {
      const rel = toPosixRelFromSrc(filePath);
      const sourceText = readFileSync(filePath, "utf8");
      for (const v of findForbiddenConstructs(filePath, sourceText)) {
        violations.push(`${rel}: ${v}`);
      }
      for (const imp of extractImports(filePath, sourceText)) {
        if (imp.specifier === "node:vm" || imp.specifier === "vm") {
          violations.push(`${rel}: forbidden module '${imp.specifier}'`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
