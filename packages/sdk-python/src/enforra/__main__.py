"""Command-line entry points for ``python -m enforra``."""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from .integrity import verify_audit_log
from .policy import load_policy_file
from .policy_cases import format_results, load_cases_file, run_cases

_DEFAULT_AUDIT_PATH = ".enforra/audit.jsonl"
_WITHOUT_HASH_CHAIN = "audit log does not contain integrity metadata"


def main(argv: Sequence[str] | None = None) -> int:
    """Runs ``python -m enforra`` subcommands and returns an exit status (0 on success, 1 on failure)."""
    parser = argparse.ArgumentParser(prog="python -m enforra", allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)

    test = commands.add_parser("test", help="try a policy with a file of cases", allow_abbrev=False)
    test.add_argument("--policy", required=True, metavar="PATH", help="the policy, in YAML")
    test.add_argument("--cases", required=True, metavar="PATH", help="the cases, in YAML")

    audit = commands.add_parser("audit", help="check local audit logs", allow_abbrev=False)
    audit_commands = audit.add_subparsers(dest="audit_command", required=True)
    verify = audit_commands.add_parser(
        "verify", help="verify hash-chain audit log integrity", allow_abbrev=False
    )
    verify.add_argument(
        "--path",
        default=_DEFAULT_AUDIT_PATH,
        metavar="PATH",
        help="the audit log, in JSONL (default: .enforra/audit.jsonl)",
    )
    verify.add_argument("--json", action="store_true", dest="as_json", help="print the result as JSON")

    options = parser.parse_args(argv)

    if options.command == "audit":
        return _run_audit_verify(options.path, options.as_json)

    try:
        policy_file = load_policy_file(options.policy)
        results = run_cases(policy_file, load_cases_file(options.cases))
    except OSError as error:
        print(f"{error.filename}: {error.strerror}", file=sys.stderr)
        return 1
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1

    print(format_results(policy_file, results))
    return 1 if any(result.problems for result in results) else 0


def _run_audit_verify(path_arg: str, as_json: bool) -> int:
    audit_path = Path(path_arg).resolve()
    if not audit_path.exists():
        if as_json:
            print(
                json.dumps(
                    {"valid": False, "eventsChecked": 0, "reason": "Audit log not found"},
                    separators=(",", ":"),
                )
            )
            return 1
        print(f"Audit log not found: {audit_path}", file=sys.stderr)
        print("Run an Enforra-protected tool call first, then try again.", file=sys.stderr)
        return 1

    result = verify_audit_log(audit_path)
    if as_json:
        payload: dict[str, Any] = {
            "valid": result.valid,
            "eventsChecked": result.events_checked,
        }
        if result.first_invalid_line is not None:
            payload["firstInvalidLine"] = result.first_invalid_line
        if result.reason is not None:
            payload["reason"] = result.reason
        print(json.dumps(payload, separators=(",", ":")))
        return 0 if result.valid else 1

    if result.valid:
        print(f"Audit verification: valid\nEvents checked: {result.events_checked}")
        return 0

    if result.first_invalid_line == 1 and result.reason == _WITHOUT_HASH_CHAIN:
        print(
            "Audit verification: not possible\n"
            "This log has no hash chain, so nobody can say whether it was changed. "
            "That is the default, and nothing is wrong with it.\n"
            'For a log that can be checked, create the client with audit_integrity="hash_chain" and a new file:\n'
            "https://github.com/enforra/enforra/blob/main/docs/audit-integrity.md"
        )
        return 1

    first_line = result.first_invalid_line if result.first_invalid_line is not None else "unknown"
    reason = result.reason if result.reason is not None else "unknown"
    print(
        "Audit verification: invalid\n"
        f"Events checked: {result.events_checked}\n"
        f"First invalid line: {first_line}\n"
        f"Reason: {reason}"
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
