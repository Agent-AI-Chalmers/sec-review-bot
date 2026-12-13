"""Observe repeated results in one agent invocation without changing the graph."""

import json
from collections import deque
from collections.abc import Sequence
from hashlib import sha256

from langchain_core.messages import ToolMessage

from sec_review_agents.observability.log_config import logger

_HISTORY_SIZE = 64
_REPEAT_THRESHOLD = 6
_FILE_WRITES = {"edit_file", "write_file", "delete"}


def _result_digest(message: ToolMessage) -> bytes | None:
    content = message.content
    if not content:
        return None
    try:
        # Preserve the distinction between text and blocks containing the same JSON.
        payload = json.dumps(
            content, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        return sha256(payload.encode()).digest()
    except TypeError, ValueError, RecursionError:
        # A provider-specific block may not have a stable JSON representation.
        return None


class ToolResultDiagnostics:
    def __init__(self, *, agent_name: str) -> None:
        self._agent_name = agent_name
        self._seen = deque[bytes](maxlen=_HISTORY_SIZE)
        self._model_turn = 0
        self._first_turn = 0
        self._repeats = 0

    def observe_update(self, node: str, messages: Sequence[object]) -> None:
        # Middleware can re-emit history. Only count fresh root node updates.
        if node == "model":
            self._model_turn += 1
        elif node == "tools":
            for message in messages:
                if isinstance(message, ToolMessage) and message.status == "success":
                    self._observe_result(message)

    def _observe_result(self, message: ToolMessage) -> None:
        if message.name in _FILE_WRITES:
            # Different edits can return the same acknowledgement.
            self._seen.clear()
            self._repeats = 0
            return

        digest = _result_digest(message)
        if digest is None or digest not in self._seen:
            if digest is not None:
                self._seen.append(digest)
            self._repeats = 0
            return

        if not self._repeats:
            self._first_turn = self._model_turn
        self._repeats += 1
        if self._repeats == _REPEAT_THRESHOLD:
            logger.warning(
                "repeated_tool_results",
                agent_name=self._agent_name,
                repeated_results=self._repeats,
                first_model_turn=self._first_turn,
                model_turn=self._model_turn,
            )
