from collections.abc import Sequence
from typing import Literal, get_args

TriageCategory = Literal[
    "improper_authorization",  # CWE-285 Improper Authorization
    "improper_authentication",  # CWE-287 Improper Authentication
    "improper_input_validation",  # CWE-20 Improper Input Validation
    "out_of_bounds_read",  # CWE-125 Out-of-bounds Read
    "origin_validation_error",  # CWE-346 Origin Validation Error
    "injection",  # CWE-74 Injection
    "cross_site_scripting",  # CWE-79 Cross-site Scripting
    "csrf",  # CWE-352 Cross-Site Request Forgery
    "ssrf",  # CWE-918 Server-Side Request Forgery
    "open_redirect",  # CWE-601 Open Redirect
    "path_traversal",  # CWE-22 Path Traversal
    "unrestricted_file_upload",  # CWE-434 Unrestricted File Upload
    "resource_exhaustion",  # CWE-400 Resource Exhaustion
    "insufficiently_protected_credentials",  # CWE-522 Insufficiently Protected Credentials
    "mass_assignment",  # CWE-915 Mass Assignment
    "prototype_pollution",  # CWE-1321 Prototype Pollution
    "deserialization_of_untrusted_data",  # CWE-502 Deserialization of Untrusted Data
    "untrusted_dependency",  # CWE-829 Inclusion of Functionality from Untrusted Control Sphere
    "insecure_default",  # CWE-1188 Insecure Default
    "race_condition",  # CWE-362 Race Condition
    "insufficient_randomness",  # CWE-330 Use of Insufficiently Random Values
    "information_disclosure",  # CWE-200 Information Disclosure
    "unknown",  # Not a CWE entry: the classifier cannot select a CWE Weakness
]

TriageImpact = Literal[
    "confidentiality",
    "integrity",
    "availability",
    "unknown",
]

TRIAGE_CATEGORY_VALUES: tuple[str, ...] = get_args(TriageCategory)

TRIAGE_IMPACT_VALUES: tuple[str, ...] = get_args(TriageImpact)


def validate_impact_selection(values: Sequence[str] | None) -> None:
    if values and "unknown" in values and len(values) > 1:
        raise ValueError("impact 'unknown' must be used alone.")


__all__ = [
    "TRIAGE_CATEGORY_VALUES",
    "TRIAGE_IMPACT_VALUES",
    "TriageCategory",
    "TriageImpact",
    "validate_impact_selection",
]
