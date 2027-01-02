import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { claudeSays } from "./fake-claude.js";
import { fakeOpenAi, says } from "./fake-openai.js";

const SAVED = fileURLToPath(new URL("./fixtures/support-agent.json", import.meta.url));
const KEYS = { OPENAI_API_KEY: "sk-made-up", N8N_API_KEY: "made-up" };

describe("model-switch", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "model-switch-"));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  async function start(args: string[], load?: typeof fetch, env: Record<string, string> = KEYS) {
    const [out, said]: [string[], string[]] = [[], []];
    const code = await run(args, {
      env,
      out: (text) => out.push(text),
      say: (text) => said.push(text),
      ...(load && { fetch: load })
    });
    return { code, out: out.join("\n"), said: said.join("\n") };
  }

  it("explains itself", async () => {
    for (const args of [[], ["help"], ["--help"]])
      expect(await start(args)).toMatchObject({
        code: 0,
        out: expect.stringContaining("npx @enforra/model-switch check") as string
      });
    expect((await start(["chek"])).code).toBe(2);
  });

  async function saveWorkflows(ids: string[], load: typeof fetch) {
    const file = join(folder, "runs.json");
    return start(
      [
        "save",
        "--n8n",
        "https://n8n.example",
        "--out",
        file,
        "--limit",
        "1",
        ...ids.flatMap((id) => ["--workflow", id])
      ],
      load
    );
  }

  it("saves each workflow once in the requested order with its own limit", async () => {
    const { data } = JSON.parse(await readFile(SAVED, "utf8")) as { data: unknown[] };
    const asked: string[][] = [];
    const result = await saveWorkflows(["a", "b", "a"], (url) => {
      const { searchParams } = new URL(String(url));
      asked.push([searchParams.get("workflowId") ?? "", searchParams.get("limit") ?? ""]);
      return Promise.resolve(Response.json({ data: [data[asked.length - 1]] }));
    });
    expect(asked).toEqual([
      ["a", "1"],
      ["b", "1"]
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Saved 2 runs");
    expect(JSON.parse(await readFile(join(folder, "runs.json"), "utf8"))).toEqual({
      data: data.slice(0, 2)
    });
  });

  it("names empty and unusable workflows and still saves the others", async () => {
    const { data } = JSON.parse(await readFile(SAVED, "utf8")) as { data: unknown[] };
    const answers = [[], [data[0]], [{ id: 1, data: {} }]];
    const result = await saveWorkflows(["empty", "support", "missing-data"], () =>
      Promise.resolve(Response.json({ data: answers.shift() }))
    );
    expect(result.code).toBe(0);
    expect(result.said).toContain("empty");
    expect(result.said).toContain("missing-data");
    expect(result.said).not.toContain("support");
    expect(JSON.parse(await readFile(join(folder, "runs.json"), "utf8"))).toEqual({
      data: [data[0]]
    });
  });

  it("leaves an existing file alone when no workflow has usable runs", async () => {
    const file = join(folder, "runs.json");
    await writeFile(file, "previous");
    const result = await saveWorkflows(["first", "second"], () =>
      Promise.resolve(Response.json({ data: [] }))
    );
    expect(result.code).toBe(2);
    expect(result.said).toContain("first");
    expect(result.said).toContain("second");
    expect(await readFile(file, "utf8")).toBe("previous");
  });

  it("does not replace a previous save when a later request fails", async () => {
    const file = join(folder, "runs.json");
    await writeFile(file, "previous");
    const result = await saveWorkflows(["first", "second"], async (url) =>
      new URL(String(url)).searchParams.get("workflowId") === "first"
        ? new Response(await readFile(SAVED))
        : new Response(null, { status: 503 })
    );
    expect(result.code).toBe(2);
    expect(result.said).toContain("503");
    expect(await readFile(file, "utf8")).toBe("previous");
  });

  it("rejects a blank workflow before it can request all workflows", async () => {
    let calls = 0;
    const result = await saveWorkflows(["abc", " "], () => {
      calls++;
      return Promise.resolve(Response.json({ data: [] }));
    });
    expect(result.code).toBe(2);
    expect(calls).toBe(0);
    expect(result.said).toContain("--workflow");
  });

  it("saves runs for nobody else to read, and checks them", async () => {
    const [runs, page] = [join(folder, "runs.json"), join(folder, "report.html")];
    const n8n: typeof fetch = async () => new Response(await readFile(SAVED));
    const saved = await start(["save", "--n8n", "https://n8n.example", "--out", runs], n8n);
    expect(saved).toMatchObject({
      code: 0,
      out: expect.stringContaining("Saved 3 runs of Support agent") as string
    });
    if (process.platform !== "win32") expect((await stat(runs)).mode & 0o077).toBe(0);

    const { connection } = fakeOpenAi(says("I've passed it to our team."));
    const result = await start(
      ["check", runs, "--to", "gpt-new", "--tries", "1", "--report", page],
      connection.fetch
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain('no longer calls ask_a_person (order: "A-1009")');
    expect(result.said).toContain("No real tool is called");
    expect(await readFile(page, "utf8")).toContain("passed it to our team");
  });

  it("writes a private JSON file alongside the usual text and HTML", async () => {
    const { connection } = fakeOpenAi(says("A private reply"));
    const page = join(folder, "report.html");
    const json = join(folder, "result.json");
    await writeFile(json, "old report", { mode: 0o644 });
    const result = await start(
      [
        "check",
        SAVED,
        "--to",
        "gpt-new",
        "--only",
        "angry",
        "--tries",
        "1",
        "--report",
        page,
        "--json",
        json
      ],
      connection.fetch
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain("I am very angry");
    expect(await readFile(page, "utf8")).toContain("A private reply");
    const text = await readFile(json, "utf8");
    expect(JSON.parse(text)).toMatchObject({ to: "gpt-new", runs: [{ verdict: "different" }] });
    expect(text).not.toContain("I am very angry");
    expect(text).not.toContain("A private reply");
    if (process.platform !== "win32") expect((await stat(json)).mode & 0o077).toBe(0);
  });

  it.each(["runs.json", "report.html"])(
    "rejects a JSON path shared with %s before replay",
    async (name) => {
      const { connection, asked } = fakeOpenAi();
      await writeFile(join(folder, "runs.json"), await readFile(SAVED));
      const result = await start(
        [
          "check",
          join(folder, "runs.json"),
          "--to",
          "x",
          "--report",
          join(folder, "report.html"),
          "--json",
          folder + "/./" + name
        ],
        connection.fetch
      );
      expect(result.code).toBe(2);
      expect(result.said).toContain("--json needs a separate file");
      expect(asked).toHaveLength(0);
    }
  );

  it.skipIf(process.platform === "win32")(
    "does not replace the saved runs by another name either",
    async () => {
      const [runs, link] = [join(folder, "runs.json"), join(folder, "link.json")];
      await writeFile(runs, await readFile(SAVED));
      await symlink(runs, link);
      const { connection, asked } = fakeOpenAi();
      const result = await start(["check", runs, "--to", "x", "--json", link], connection.fetch);
      expect(result.said).toContain("--json needs a separate file");
      expect(asked).toHaveLength(0);
    }
  );

  it("rejects a new HTML report reached through a directory alias before replay", async () => {
    const { connection, asked } = fakeOpenAi(says("Hello!"));
    const alias = join(folder, "alias");
    const real = join(folder, "real");
    await mkdir(real);
    await symlink(real, alias, "junction");
    const page = join(real, "report.html");
    const result = await start(
      ["check", SAVED, "--to", "x", "--report", page, "--json", join(alias, "report.html")],
      connection.fetch
    );
    expect(asked).toHaveLength(0);
    expect(result.code).toBe(2);
    expect(result.said).toContain("--json needs a separate file");
    expect(await readdir(real)).toEqual([]);
  });

  it("reports a failed JSON replacement and cleans up the temporary file", async () => {
    const { connection } = fakeOpenAi(says("Hello!"));
    const json = join(folder, "existing");
    await mkdir(json);
    const result = await start(
      [
        "check",
        SAVED,
        "--to",
        "x",
        "--tries",
        "1",
        "--report",
        join(folder, "report.html"),
        "--json",
        json
      ],
      connection.fetch
    );
    expect(result.code).toBe(2);
    expect(result.out, "the answers were paid for").toContain("gpt-4o -> x");
    expect((await readdir(folder)).sort()).toEqual(["existing", "report.html"]);
  });

  it.each([
    { limit: [], count: 2 },
    { limit: ["--limit", "1"], count: 1 }
  ])("matches questions case-insensitively before applying $limit", async ({ limit, count }) => {
    const { connection, asked } = fakeOpenAi(says("Hello!"));
    const page = join(folder, "report.html");
    const result = await start(
      [
        "check",
        SAVED,
        "--to",
        "gpt-new",
        "--only",
        "oRdEr A-",
        ...limit,
        "--tries",
        "1",
        "--report",
        page
      ],
      connection.fetch
    );
    expect(result.code).toBe(1);
    expect(asked).toHaveLength(count);
    expect(result.out).toContain("I am very angry");
    expect(result.out).not.toContain("both of my orders");
    expect(result.out.includes("broken zip")).toBe(count === 2);
  });

  it.each([false, true])(
    "stops before calling the model when only the system prompt matches (key set: %s)",
    async (withKey) => {
      const { connection, asked } = fakeOpenAi();
      const page = join(folder, "report.html");
      const result = await start(
        ["check", SAVED, "--to", "x", "--only", "Lakeside Outdoor", "--report", page],
        connection.fetch,
        withKey ? KEYS : {}
      );
      expect(result.code).toBe(2);
      expect(result.said).toBe('None of 3 runs contains "Lakeside Outdoor".');
      expect(asked).toHaveLength(0);
      await expect(stat(page)).rejects.toMatchObject({ code: "ENOENT" });
    }
  );

  it("rejects a blank filter rather than replaying every run", async () => {
    const result = await start(["check", SAVED, "--to", "x", "--only", "   "], undefined, {});
    expect(result.code).toBe(2);
    expect(result.said).toContain("--only needs");
  });

  it("ends with 2 when runs could not be checked, and with 1 when another one is different", async () => {
    const refused = new Response('{"error":{"message":"Incorrect API key"}}', { status: 401 });
    const check = ["check", SAVED, "--to", "x", "--tries", "1"];
    const noKey = await start(
      [...check, "--report", join(folder, "a.html")],
      fakeOpenAi(refused).connection.fetch
    );
    expect(noKey.code).toBe(2);
    expect(noKey.out).toContain("NOT CHECKED");
    const some = fakeOpenAi((asked) =>
      JSON.stringify(asked.body).includes("very angry") ? says("Hello!") : refused.clone()
    );
    expect(
      (await start([...check, "--report", join(folder, "b.html")], some.connection.fetch)).code
    ).toBe(1);
  });

  it("says its version", async () => {
    expect(await start(["--version"])).toMatchObject({
      code: 0,
      out: expect.stringMatching(/^\d+\.\d+\.\d+$/u) as string
    });
  });

  it("ends with 0 when nothing that counts is different", async () => {
    const { connection } = fakeOpenAi(says("Hello!"));
    const [runs, page] = [join(folder, "runs.json"), join(folder, "report.html")];
    const { data } = JSON.parse(await readFile(SAVED, "utf8")) as { data: unknown[] };
    await writeFile(
      runs,
      JSON.stringify(data.filter((one) => JSON.stringify(one).includes("both of my")))
    );
    expect(
      (await start(["check", runs, "--to", "gpt-new", "--report", page], connection.fetch)).code
    ).toBe(0);
  });

  it.each([
    [["save"], "--n8n"],
    [["save", "--n8n", "n8n.example"], "begins with https://"],
    [["save", "--n8n", "https://n8n.example", "--limit", "0"], "--limit needs a number"],
    [["check"], "which file"],
    [["check", SAVED], "--to gpt-6-luna"],
    [["check", "missing.json", "--to", "x"], "There is no file missing.json"],
    [["check", fileURLToPath(import.meta.url), "--to", "x"], "is no JSON"],
    [["check", SAVED, "--to", "x", "--tries", "many"], "--tries needs a number"],
    [["check", SAVED, "--to", "x", "--json="], "--json needs a file"],
    [["check", SAVED, "--too", "x"], "--too"]
  ])("%j says what is missing", async (args, expected) => {
    expect(await start(args)).toMatchObject({
      code: 2,
      said: expect.stringContaining(expected) as string
    });
  });

  it("asks for the key that is missing", async () => {
    expect((await start(["save", "--n8n", "https://n8n.example"], undefined, {})).said).toContain(
      "N8N_API_KEY"
    );
    expect(
      (await start(["check", SAVED, "--to", "x"], undefined, { OPENAI_API_KEY: " " })).said
    ).toContain("OPENAI_API_KEY");
  });

  const both = { OPENAI_API_KEY: "sk-made-up", ANTHROPIC_API_KEY: "sk-ant-made-up" };
  it.each([
    [["--to", "claude-sonnet-5-6"], { OPENAI_API_KEY: "sk-made-up" }, "ANTHROPIC_API_KEY"],
    [
      ["--to", "claude-sonnet-5-6", "--from", "gpt-4o"],
      { ANTHROPIC_API_KEY: "x" },
      "OPENAI_API_KEY"
    ],
    [["--to", "claude-sonnet-5-6", "--base-url", "https://models.example/v1"], both, "--base-url"],
    [
      ["--to", "claude-sonnet-5-6", "--from", "", "--base-url", "https://models.example/v1"],
      both,
      "--base-url"
    ]
  ])("before anything is asked, %j says what is wrong", async (args, env, expected) => {
    let asked = 0;
    const load: typeof fetch = () => {
      asked += 1;
      return Promise.resolve(claudeSays("Hi"));
    };
    expect(await start(["check", SAVED, ...args], load, env)).toMatchObject({
      code: 2,
      said: expect.stringContaining(expected) as string
    });
    expect(asked).toBe(0);
  });

  it("sends each key only to where it belongs", async () => {
    const seen = new Set<string>();
    const load: typeof fetch = (url, options) => {
      const headers = new Headers(options?.headers);
      const { host } = new URL(String(url));
      seen.add(`${host} ${headers.get("authorization")} ${headers.get("x-api-key")}`);
      return Promise.resolve(host === "api.anthropic.com" ? claudeSays("Hi") : says("Hi"));
    };
    const models = ["--to", "claude-sonnet-5-6", "--from", "gpt-4o"];
    const address = ["--base-url", "https://models.example/v1"];
    const page = ["--tries", "1", "--report", join(folder, "report.html")];
    await start(["check", SAVED, ...models, ...address, ...page], load, both);
    expect([...seen].sort()).toEqual([
      "api.anthropic.com null sk-ant-made-up",
      "models.example Bearer sk-made-up null"
    ]);
  });

  it("says why no run can be used", async () => {
    const empty: typeof fetch = () =>
      Promise.resolve(Response.json({ data: [{ id: 1, data: {} }] }));
    expect((await start(["save", "--n8n", "https://n8n.example"], empty)).said).toContain(
      "n8n has saved no data of this run"
    );
    const none: typeof fetch = () => Promise.resolve(Response.json({ data: [] }));
    expect((await start(["save", "--n8n", "https://n8n.example"], none)).said).toContain(
      "Is there an AI Agent"
    );
    const file = join(folder, "other.json");
    await writeFile(file, "{}");
    expect(await start(["check", file, "--to", "x"])).toMatchObject({
      code: 2,
      said: expect.stringContaining("can be used") as string
    });
  });
});
