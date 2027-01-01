import { describe, expect, it } from "vitest";
import { formatEventsCsv } from "../src/csv.js";

describe("formatEventsCsv", () => {
  it("gives only the header for no events", () => {
    expect(formatEventsCsv([])).toBe(
      "timestamp,agent,tool,decision,observedDecision,matchedPolicyId,status,reason"
    );
  });

  it.each(["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx"])("puts a ' before %j", (tool) => {
    const line = formatEventsCsv([{ tool }]).split("\r\n")[1] ?? "";

    expect(line).toContain(tool.startsWith("\r") ? `"'${tool}"` : `'${tool}`);
  });

  it("quotes a comma, a quote and a line break, and leaves a plain value alone", () => {
    const line = formatEventsCsv([{ agent: "a,b", tool: 'q"q', reason: "x\ny", status: "ok" }]);

    expect(line.split("\r\n")[1]).toBe(',"a,b","q""q",,,,ok,"x\ny"');
  });
});
