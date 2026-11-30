import pytest
from deepagents.backends.protocol import ExecuteResponse

from sec_review_agents.filesystem.command_output import combine_command_output
from sec_review_agents.filesystem.docker_listing import parse_directory_listing


@pytest.mark.parametrize(
    "response",
    [
        ExecuteResponse(output="", exit_code=1),
        ExecuteResponse(output="[]", exit_code=0, truncated=True),
        ExecuteResponse(output="not JSON", exit_code=0),
        ExecuteResponse(output='[{"path": 1, "is_dir": false}]', exit_code=0),
        ExecuteResponse(output='[{"path": "/tmp", "is_dir": "false"}]', exit_code=0),
    ],
)
def test_listing_failure_is_not_an_empty_directory(response: ExecuteResponse) -> None:
    result = parse_directory_listing(response, "/workspace")
    assert result.error
    assert result.entries is None


def test_listing_ignores_container_stderr_diagnostics() -> None:
    """A container's Python can print startup errors on stderr.

    Settings.GenericSetup-style broken ``.pth`` files make every interpreter
    invocation emit diagnostics that the sandbox merges after stdout. A valid
    JSON listing must still parse, otherwise skill discovery reports a missing
    skill set and preflight fails the case before any model call.
    """
    # Build the response through the real producer so a formatting change in
    # combine_command_output cannot silently reintroduce the parse failure.
    response = ExecuteResponse(
        output=combine_command_output(
            '[{"path": "/skills/cwe", "is_dir": true}]\n',
            "Error processing line 1 of Products.GenericSetup-nspkg.pth:\n"
            "Remainder of file ignored",
        ),
        exit_code=0,
    )

    result = parse_directory_listing(response, "/skills")

    assert result.error is None
    assert result.entries == [{"path": "/skills/cwe", "is_dir": True}]


@pytest.mark.parametrize(("exit_code", "truncated"), [(1, False), (0, True)])
def test_listing_failure_preserves_stderr_diagnostics(
    exit_code: int, truncated: bool
) -> None:
    """A valid stdout payload must not hide command failure or truncation."""
    output = combine_command_output("[]\n", "directory listing diagnostic")
    response = ExecuteResponse(output=output, exit_code=exit_code, truncated=truncated)

    result = parse_directory_listing(response, "/skills")

    assert result.entries is None
    assert result.error == f"Path '/skills': {output}"
