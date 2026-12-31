"""Takes the place of a model: it follows a script, so the example needs no API key and no network."""

import json
from typing import Any

from crewai import BaseLLM


class ScriptedModel(BaseLLM):
    """Every step is a tool call, written as (name, arguments), or the final answer."""

    steps: list[Any]

    def call(self, *args: Any, **kwargs: Any) -> Any:
        step = self.steps.pop(0)
        if isinstance(step, str):
            return step
        name, arguments = step
        function = {"name": name, "arguments": json.dumps(arguments)}
        return [{"type": "function", "id": f"call_{len(self.steps)}", "function": function}]

    async def acall(self, *args: Any, **kwargs: Any) -> Any:
        return self.call()

    def supports_function_calling(self) -> bool:
        return True

    def get_input_tokens_count(self, *args: Any, **kwargs: Any) -> int:
        return 0
