/** What the marketplace and Grok Bot read from this plugin. Nobody sees an error there, so it has to be right here. */
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPOSITORY = resolve(PLUGIN, "../..");
const ADDRESS = "https://mcp.enforra.com/grok-bot";
const RULE = "rules/ask-enforra-first.mdc";
const SKILL = "skills/ask-enforra-first/SKILL.md";

const read = (path, folder = PLUGIN) => readFile(resolve(folder, path), "utf8");
const readJson = async (path, folder) => JSON.parse(await read(path, folder));

/** The fields between the two lines of dashes, and the text after them. */
async function readParts(path) {
  const parts = /^---\n(.+?)\n---\n\n(.+)$/su.exec(await read(path));
  assert.ok(parts, `${path} has fields between two lines of dashes, and a text`);
  const fields = parts[1].split("\n").map((line) => {
    const [, name, value] = /^(\w+): (.+)$/u.exec(line) ?? [];
    // In YAML, a colon or a # after a space would end a text without quotes.
    assert.ok(name && !/: | #|^["'[{>|*&!%@`]/u.test(value), `${path} has a plain field: ${line}`);
    return [name, value];
  });
  return { fields: Object.fromEntries(fields), text: parts[2] };
}

test("the marketplace file in the root of the repository leads to this plugin", async () => {
  const { plugins } = await readJson(".cursor-plugin/marketplace.json", REPOSITORY);
  const { name } = await readJson(".cursor-plugin/plugin.json");
  assert.deepEqual(
    plugins.map((entry) => [entry.name, resolve(REPOSITORY, entry.source)]),
    [[name, resolve(REPOSITORY, "plugins/grok-bot")]]
  );
});

test("the manifest has a usable name, a version, a description and a square logo", async () => {
  const { name, version, description, logo } = await readJson(".cursor-plugin/plugin.json");
  assert.match(name, /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/u);
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  assert.ok(description);

  const path = resolve(PLUGIN, logo);
  assert.ok(!relative(PLUGIN, path).startsWith(".."), "the logo is in the folder of the plugin");
  const image = await readFile(path);
  assert.equal(image.toString("latin1", 1, 4), "PNG");
  // The width and the height stand at the start of every PNG file.
  assert.equal(image.readUInt32BE(16), image.readUInt32BE(20));
});

test("Grok Bot gets one server, at the address of Enforra and without a key", async () => {
  assert.deepEqual(await readJson("mcp.json"), {
    mcpServers: { enforra: { type: "http", url: ADDRESS } }
  });
});

test("the rule always applies, and the skill is named like its folder", async () => {
  const rule = await readParts(RULE);
  const skill = await readParts(SKILL);
  assert.equal(rule.fields.alwaysApply, "true");
  assert.ok(rule.fields.description);
  assert.equal(resolve(PLUGIN, "skills", skill.fields.name, "SKILL.md"), resolve(PLUGIN, SKILL));
  assert.ok(skill.fields.description.length <= 1024);
});

test("rule and skill have the same text, and it names the tools the Bot has to call", async () => {
  const rule = await readParts(RULE);
  const skill = await readParts(SKILL);
  assert.equal(skill.text, rule.text);
  for (const tool of ["check_action", "report_work"]) assert.ok(rule.text.includes(tool), tool);
});

test("the README has the address, and its links lead to files", async () => {
  const readme = await read("README.md");
  const addresses = [...readme.matchAll(/`(https:\/\/mcp\.[^`]+)`/gu)].map(
    ([, address]) => address
  );
  assert.deepEqual([...new Set(addresses)], [ADDRESS]);
  const links = [...readme.matchAll(/\]\((?!https:|#)([^)]+)\)/gu)].map(([, path]) => path);
  assert.ok(links.length > 0);
  for (const link of links) await access(resolve(PLUGIN, link));
});
