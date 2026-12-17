"""Scripted stand-in for an agent, executed inside a Linux sandbox."""
import json
import sys

# The POC has no LLM dependency. This stand-in proposes the requested action.
print(json.dumps(json.load(sys.stdin)))
