"""Takes the place of a model: it follows a script, so the example needs no API key and no network."""

import json
from typing import Any

from agno.models.base import Model
from agno.models.response import ModelResponse


class ScriptedModel(Model):
    """Every step is a tool call, written as (name, arguments), or the final answer."""

    def __init__(self, *steps: Any) -> None:
        super().__init__(id="scripted")
        self.steps = list(steps)

    def invoke(self, *args: Any, **kwargs: Any) -> ModelResponse:
        step = self.steps.pop(0)
        if isinstance(step, str):
            return ModelResponse(role="assistant", content=step)
        name, arguments = step
        function = {"name": name, "arguments": json.dumps(arguments)}
        call = {"id": f"call_{len(self.steps)}", "type": "function", "function": function}
        return ModelResponse(role="assistant", tool_calls=[call])

    # Agno asks every model for these five. This example never calls them.
    def _not_here(self, *args: Any, **kwargs: Any) -> Any:
        raise NotImplementedError("This example only uses agent.run without streaming.")

    ainvoke = invoke_stream = ainvoke_stream = _not_here
    _parse_provider_response = _parse_provider_response_delta = _not_here
