import { describe, expect, it } from "vitest";
import { classifyCommand } from "../index.js";

describe("git detector - destructive commands (#168)", () => {
    const destructiveCases: string[] = [
        "git reset --hard",
        "git reset --hard HEAD~3",
        "git -C web reset --hard",
        "git clean -f",
        "git clean --force",
        "git clean -fdx",
        "git push --force",
        "git push -f",
        "git push --force-with-lease",
        "git push --force-with-lease=main origin main",
        "git push --delete origin feature",
        "git push -d origin feature",
        "git push --mirror",
        "git push --prune",
        "git push origin +main",
        "git push origin :old-branch",
        "git checkout --force main",
        "git checkout -f main",
        "git checkout -- .",
        "git checkout .",
        "git switch --force main",
        "git switch -f main",
        "git switch --discard-changes main",
        "git restore .",
        "git restore src/index.ts",
        "git restore --staged --worktree src/index.ts",
        "git branch -D old-branch",
        "git branch --delete --force old-branch",
        "git tag --delete v1.0.0",
        "git tag -d v1.0.0",
        "git stash drop",
        "git stash drop stash@{0}",
        "git stash clear",
        "git clean -f -- -n",
        "git clean -f -e -n",
        "git clean -f -n --no-dry-run",
        "git restore -- -S",
        "git checkout -- file.txt"
    ];

    for (const command of destructiveCases) {
        it(`flags "${command}" as high-risk delete_operation`, () => {
            const result = classifyCommand([command]);
            expect(result.signals).toContain("delete_operation");
            expect(result.risk).toBe("high");
        });
    }

    it("adds source_control_write for git checkout -- .", () => {
        const result = classifyCommand(["git checkout -- ."]);
        expect(result.signals).toContain("source_control_write");
        expect(result.signals).toContain("delete_operation");
        expect(result.risk).toBe("high");
    });

    const harmlessCases: string[] = [
        "git reset --soft HEAD~1",
        "git reset HEAD file.txt",
        "git clean -n",
        "git clean --dry-run",
        "git clean -fn",
        "git clean -f --dry-run",
        "git push",
        "git push origin main",
        "git checkout main",
        "git switch main",
        "git restore --staged src/index.ts",
        "git restore -S src/index.ts",
        "git branch -d merged-branch",
        "git tag v1.0.0",
        "git stash list",
        "git stash pop",
        'git commit -m "never use --force"',
        "git push --force --dry-run origin main",
        "git push -f -n origin main",
        "git restore --staged --worktree --no-worktree src/index.ts",
        "git checkout main --"
    ];

    for (const command of harmlessCases) {
        it(`does not flag harmless "${command}" as delete_operation`, () => {
            const result = classifyCommand([command]);
            expect(result.signals).not.toContain("delete_operation");
        });
    }
});