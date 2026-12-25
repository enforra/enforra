"""Checks every tool call of an AI agent with Enforra before it runs.

    from enforra_guard import Guard

    guard = Guard("support-agent")  # reads ENFORRA_API_KEY
    guard.run("issue_refund", {"amount": 75}, lambda args: issue_refund(**args))

For LangChain, CrewAI and the OpenAI Agents SDK there is less to write: see enforra_guard.langchain,
enforra_guard.crewai and enforra_guard.openai_agents. Each needs its framework only when you import it.
"""

from .guard import VERSION as __version__
from .guard import Blocked, Guard, NoDecision, Permit

__all__ = ["Blocked", "Guard", "NoDecision", "Permit", "__version__"]
