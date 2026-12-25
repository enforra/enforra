/** Starts the stand-in for the API before each test and collects what the plugin prints. */
import { afterEach, beforeEach } from "node:test";
import { Guard } from "../src/index.js";
import { API_KEY, FakeEnforra } from "./fake-enforra.js";

export const at: { enforra: FakeEnforra; printed: string[] } = {
  enforra: new FakeEnforra(),
  printed: []
};

const warn = console.warn;

beforeEach(async () => {
  at.enforra = await new FakeEnforra().start();
  at.printed = [];
  console.warn = (...values: unknown[]): void => {
    at.printed.push(values.map(String).join(" "));
  };
  Guard.pollMs = 10;
  for (const name of [
    "ENFORRA_AGENT_KEY",
    "ENFORRA_AGENT_ENVIRONMENT",
    "ENFORRA_APPROVAL_WAIT_SECONDS"
  ])
    delete process.env[name];
  process.env.ENFORRA_API_KEY = API_KEY;
  process.env.ENFORRA_API_BASE = at.enforra.url;
});

afterEach(() => {
  at.enforra.stop();
  console.warn = warn;
});
