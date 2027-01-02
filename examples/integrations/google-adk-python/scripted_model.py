"""A scripted model that needs no API key or network."""

from typing import Any, AsyncGenerator

from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types


class ScriptedModel(BaseLlm):
    model: str = "scripted"
    steps: list[Any]

    async def generate_content_async(
        self,
        llm_request: LlmRequest,
        stream: bool = False,
    ) -> AsyncGenerator[LlmResponse, None]:

        step = self.steps.pop(0)

        if isinstance(step, str):
            yield LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[types.Part(text=step)],
                ),
                usage_metadata=types.GenerateContentResponseUsageMetadata(
                    prompt_token_count=0,
                    candidates_token_count=0,
                ),
            )
            return

        name, arguments = step

        yield LlmResponse(
            content=types.Content(
                role="model",
                parts=[
                    types.Part.from_function_call(
                        name=name,
                        args=arguments,
                    )
                ],
            ),
            usage_metadata=types.GenerateContentResponseUsageMetadata(
                prompt_token_count=0,
                candidates_token_count=0,
            ),
        )
