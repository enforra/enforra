"""Takes the place of a model: it follows a script, so the example needs no API key and no network."""

from typing import Any

from smolagents import ChatMessage, MessageRole, Model
from smolagents.models import ChatMessageToolCall, ChatMessageToolCallFunction


class ScriptedModel(Model):
    """Every step is a tool call, written as (name, arguments). The last one calls `final_answer`."""

    def __init__(self, *steps: tuple[str, dict[str, Any]]) -> None:
        super().__init__(model_id="scripted")
        self.steps = list(steps)

    def generate(self, *args: Any, **kwargs: Any) -> ChatMessage:
        name, arguments = self.steps.pop(0)
        function = ChatMessageToolCallFunction(name=name, arguments=arguments)
        call = ChatMessageToolCall(id=f"call_{len(self.steps)}", type="function", function=function)
        return ChatMessage(role=MessageRole.ASSISTANT, tool_calls=[call])
