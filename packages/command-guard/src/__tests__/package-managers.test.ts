import { describe, expect, it } from "vitest";
import { classifyCommand } from "../index.js";

const INSTALL_SIGNALS = ["package_install", "package_mutation", "network_download"];
const MUTATION_SIGNALS = ["package_mutation"];
const EXEC_SIGNALS = ["package_execution", "network_download", "code_execution"];

describe("ecosystem package managers", () => {
  it.each([
    ["pip install requests", INSTALL_SIGNALS],
    ["pip3 download requests", INSTALL_SIGNALS],
    ["pip uninstall requests", MUTATION_SIGNALS],
    ["pipx install black", INSTALL_SIGNALS],
    ["pipx inject black ruff", INSTALL_SIGNALS],
    ["pipx uninstall black", MUTATION_SIGNALS],
    ["pipx upgrade black", MUTATION_SIGNALS],
    ["uv add httpx", INSTALL_SIGNALS],
    ["uv sync", INSTALL_SIGNALS],
    ["uv pip install requests", INSTALL_SIGNALS],
    ["uv pip sync requirements.txt", INSTALL_SIGNALS],
    ["uv tool install ruff", INSTALL_SIGNALS],
    ["uv remove httpx", MUTATION_SIGNALS],
    ["uv pip uninstall requests", MUTATION_SIGNALS],
    ["uv tool uninstall ruff", MUTATION_SIGNALS],
    ["uv tool upgrade ruff", MUTATION_SIGNALS],
    ["poetry add pydantic", INSTALL_SIGNALS],
    ["poetry install", INSTALL_SIGNALS],
    ["poetry remove pydantic", MUTATION_SIGNALS],
    ["poetry update", MUTATION_SIGNALS],
    ["conda install numpy", INSTALL_SIGNALS],
    ["conda create -n env python=3.12", INSTALL_SIGNALS],
    ["mamba remove numpy", MUTATION_SIGNALS],
    ["mamba uninstall numpy", MUTATION_SIGNALS],
    ["mamba update --all", MUTATION_SIGNALS],
    ["cargo install ripgrep", INSTALL_SIGNALS],
    ["cargo add serde", INSTALL_SIGNALS],
    ["cargo uninstall ripgrep", MUTATION_SIGNALS],
    ["cargo remove serde", MUTATION_SIGNALS],
    ["cargo update", MUTATION_SIGNALS],
    ["go install example.com/tool@latest", INSTALL_SIGNALS],
    ["go get example.com/pkg", INSTALL_SIGNALS],
    ["gem install rails", INSTALL_SIGNALS],
    ["gem uninstall rails", MUTATION_SIGNALS],
    ["gem update rails", MUTATION_SIGNALS],
    ["bundle install", INSTALL_SIGNALS],
    ["bundle add rack", INSTALL_SIGNALS],
    ["bundle remove rack", MUTATION_SIGNALS],
    ["bundle update", MUTATION_SIGNALS],
    ["composer install", INSTALL_SIGNALS],
    ["composer require monolog/monolog", INSTALL_SIGNALS],
    ["composer remove monolog/monolog", MUTATION_SIGNALS],
    ["composer update", MUTATION_SIGNALS],
    ["brew install jq", INSTALL_SIGNALS],
    ["brew reinstall jq", INSTALL_SIGNALS],
    ["brew uninstall jq", MUTATION_SIGNALS],
    ["brew remove jq", MUTATION_SIGNALS],
    ["brew upgrade jq", MUTATION_SIGNALS],
    ["apt install curl", INSTALL_SIGNALS],
    ["apt-get install curl", INSTALL_SIGNALS],
    ["apt remove curl", MUTATION_SIGNALS],
    ["apt-get purge curl", MUTATION_SIGNALS],
    ["apt upgrade", MUTATION_SIGNALS],
    ["apt-get autoremove", MUTATION_SIGNALS],
    ["dnf install git", INSTALL_SIGNALS],
    ["yum install git", INSTALL_SIGNALS],
    ["dnf remove git", MUTATION_SIGNALS],
    ["yum upgrade", MUTATION_SIGNALS],
    ["dnf autoremove", MUTATION_SIGNALS],
    ["apk add curl", INSTALL_SIGNALS],
    ["apk del curl", MUTATION_SIGNALS],
    ["apk upgrade", MUTATION_SIGNALS],
    ["winget install Git.Git", INSTALL_SIGNALS],
    ["winget uninstall Git.Git", MUTATION_SIGNALS],
    ["winget upgrade Git.Git", MUTATION_SIGNALS],
    ["choco install git", INSTALL_SIGNALS],
    ["choco uninstall git", MUTATION_SIGNALS],
    ["choco upgrade git", MUTATION_SIGNALS]
  ])("classifies %s", (command, expectedSignals) => {
    const result = classifyCommand([command]);
    expect(result.tool).toBe("package.install");
    expect(result.suggestedRisk).toBe("medium");
    for (const signal of expectedSignals) {
      expect(result.signals).toContain(signal);
    }
  });

  it.each(["pipx run black .", "uv tool run ruff check", "uvx ruff check"])(
    "classifies %s as package execution",
    (command) => {
      const result = classifyCommand([command]);
      expect(result.tool).toBe("package.exec");
      expect(result.suggestedRisk).toBe("medium");
      for (const signal of EXEC_SIGNALS) {
        expect(result.signals).toContain(signal);
      }
    }
  );

  it("handles python -m pip", () => {
    const result = classifyCommand(["python -m pip install requests"]);
    expect(result.tool).toBe("package.install");
    expect(result.suggestedRisk).toBe("medium");
    for (const signal of INSTALL_SIGNALS) {
      expect(result.signals).toContain(signal);
    }
  });

  it.each([
    "python -m pip -q install requests",
    "python3 -m pip --no-cache-dir install requests",
    "python -Im pip install requests",
    "python -W ignore -m pip install requests",
    "uv pip --directory web install requests"
  ])("finds the install behind options: %s", (command) => {
    const result = classifyCommand([command]);
    expect(result.suggestedRisk).toBe("medium");
    for (const signal of INSTALL_SIGNALS) {
      expect(result.signals).toContain(signal);
    }
  });

  it.each(["python app.py -m pip install", "python -- pip install -m x"])(
    "leaves the arguments of a script alone: %s",
    (command) => {
      expect(classifyCommand([command]).signals).not.toContain("package_install");
    }
  );

  it.each(["uvx --help", "uvx --version"])("%s starts no package", (command) => {
    const result = classifyCommand([command]);
    expect(result.signals).toEqual([]);
    expect(result.suggestedRisk).toBe("low");
  });

  it.each(["uvx some-package --help", "uvx some-package -v", "uvx --from some-package tool -h"])(
    "%s runs the package, whatever it is asked for",
    (command) => {
      expect(classifyCommand([command]).signals).toEqual(expect.arrayContaining(EXEC_SIGNALS));
    }
  );

  it("handles sudo prefix", () => {
    const result = classifyCommand(["sudo apt-get install curl"]);
    expect(result.suggestedRisk).toBe("high");
    expect(result.signals).toContain("privilege_change");
    for (const signal of INSTALL_SIGNALS) {
      expect(result.signals).toContain(signal);
    }
  });

  it("handles options before the subcommand", () => {
    const aptResult = classifyCommand(["apt-get -y install curl"]);
    expect(aptResult.tool).toBe("package.install");
    for (const signal of INSTALL_SIGNALS) {
      expect(aptResult.signals).toContain(signal);
    }

    const uvResult = classifyCommand(["uv --directory web add httpx"]);
    expect(uvResult.tool).toBe("package.install");
    for (const signal of INSTALL_SIGNALS) {
      expect(uvResult.signals).toContain(signal);
    }
  });

  it("keeps unknown subcommands as unknown_command", () => {
    const result = classifyCommand(["cargo publish"]);
    expect(result.signals).toContain("unknown_command");
  });

  it.each(["toString x", "constructor install x"])(
    "does not throw on Object.prototype names: %s",
    (command) => {
      const result = classifyCommand([command]);
      expect(result.signals).toContain("unknown_command");
    }
  );

  it("handles versioned pip executables like pip3.12", () => {
    const result = classifyCommand(["pip3.12 install requests"]);
    expect(result.tool).toBe("package.install");
    expect(result.suggestedRisk).toBe("medium");
    for (const signal of INSTALL_SIGNALS) {
      expect(result.signals).toContain(signal);
    }
  });
});
