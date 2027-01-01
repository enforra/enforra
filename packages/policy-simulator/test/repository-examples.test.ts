import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// What people copy out of our guides has to compile. TypeScript gets every example as a file of its own.
const root = fileURLToPath(new URL("../../../", import.meta.url)).replaceAll("\\", "/");
const guides = execFileSync("git", ["ls-files", "docs/*.md", "README.md", "packages/*/README.md"], {
  cwd: root,
  encoding: "utf8"
})
  .trim()
  .split("\n");
const examples = new Map(
  guides.flatMap((file) =>
    [
      ...readFileSync(join(root, file), "utf8").matchAll(
        /^( *)```(?:ts|typescript)\n([\s\S]*?)^ *```/gm
      )
    ].map(({ 2: code = "", index, input }): [string, string] => [
      `${file}:${input.slice(0, index).split("\n").length}`,
      code
    ])
  )
);

/** Names that a guide has explained before it uses them. An example with a client of its own is not disturbed. */
const explainedBefore = `
declare const createEnforraClient: typeof import("@enforra/sdk-node").createEnforraClient;
declare const enforra: import("@enforra/sdk-node").EnforraClient;
declare const result: import("@enforra/sdk-node").EnforceToolCallResult<{ refundId: string }>;
declare const policyFile: import("@enforra/policy-core").PolicyFile;
declare const classifyCommand: typeof import("@enforra/command-guard").classifyCommand;
declare const policyPath: string;
declare const auditPath: string;
declare module "@modelcontextprotocol/server" {
  export const McpServer: any;
  export type ServerContext = { http?: { authInfo?: { scopes: string[] } } };
}
declare module "@modelcontextprotocol/server/stdio";
`;

function problemsOf(sources: ReadonlyMap<string, string>): Map<string, string[]> {
  const names = new Map(
    [...sources.keys()].map((name) => [`${root}${name.replace(":", ".")}.ts`, name])
  );
  const virtual = new Map(
    [...names].map(([path, name]) => [path, `${sources.get(name)}\nexport {};\n`])
  );
  virtual.set(`${root}docs/explained-before.d.ts`, explainedBefore);

  const options: ts.CompilerOptions = {
    strict: true,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: ["node"],
    typeRoots: [`${root}node_modules/@types`],
    paths: {
      "@enforra/*": [`${root}packages/*/src/index.ts`],
      ai: [`${root}examples/demos/cross-framework-governance/node_modules/ai`],
      zod: [`${root}packages/policy-core/node_modules/zod`]
    }
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.getSourceFile = (path, version, ...rest) => {
    const source = virtual.get(path);
    return source === undefined
      ? getSourceFile.call(host, path, version, ...rest)
      : ts.createSourceFile(path, source, version, true);
  };
  host.fileExists = (path) => virtual.has(path) || fileExists.call(host, path);
  host.readFile = (path) => virtual.get(path) ?? readFile.call(host, path);

  const problems = new Map<string, string[]>([...sources.keys()].map((name) => [name, []]));
  for (const { file, start = 0, messageText } of ts.getPreEmitDiagnostics(
    ts.createProgram([...virtual.keys()], options, host)
  )) {
    const text = ts.flattenDiagnosticMessageText(messageText, "\n");
    const name = file === undefined ? undefined : names.get(file.fileName);
    if (file === undefined || name === undefined) {
      throw new Error(`${file?.fileName ?? "TypeScript"}: ${text}`);
    }
    const line = file.getLineAndCharacterOfPosition(start).line + 1;
    problems.get(name)?.push(`line ${line} of the example: ${text}`);
  }
  return problems;
}

describe("TypeScript examples in the guides", () => {
  const problems = problemsOf(examples);

  it("are found", () => {
    expect(examples.size).toBeGreaterThan(20);
  });

  it.each([...examples.keys()])("%s compiles", (name) => {
    expect(problems.get(name)).toEqual([]);
  });

  it("would notice an option that does not exist", () => {
    const wrong = problemsOf(
      new Map([["docs/wrong.md:1", 'await createEnforraClient({ polcyPath: "a" });']])
    );

    expect(wrong.get("docs/wrong.md:1")).toEqual([expect.stringContaining("polcyPath")]);
  });
});
