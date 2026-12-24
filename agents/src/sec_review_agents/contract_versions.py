"""Canonical versions of cross-package contracts consumed by agents.

This module deliberately has no imports. Build hooks can therefore read the
same version constants as runtime code without importing runtime dependencies.
Each constant names its contract family explicitly; the versions may evolve
independently.
"""

AGENT_TRAJECTORY_VERSION = "v1"
EXECUTION_API_VERSION = "v1"
EXECUTION_WORKFLOW_VERSION = "v1"
MEMORY_CATALOG_API_VERSION = "v1"
TOKEN_USAGE_VERSION = "v1"
TAR_ZSTD_ENVELOPE_VERSION = "v1"
INPUT_BUNDLE_ARTIFACT_VERSION = "v1"
MEMORY_TREE_ARTIFACT_VERSION = "v1"
EXECUTION_ARCHIVE_ARTIFACT_VERSION = "v1"

__all__ = [
    "AGENT_TRAJECTORY_VERSION",
    "EXECUTION_API_VERSION",
    "EXECUTION_ARCHIVE_ARTIFACT_VERSION",
    "EXECUTION_WORKFLOW_VERSION",
    "INPUT_BUNDLE_ARTIFACT_VERSION",
    "MEMORY_CATALOG_API_VERSION",
    "MEMORY_TREE_ARTIFACT_VERSION",
    "TAR_ZSTD_ENVELOPE_VERSION",
    "TOKEN_USAGE_VERSION",
]
