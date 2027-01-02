import io
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock

import pytest
from botocore.exceptions import ClientError

from sec_review_agents.artifacts.reference import (
    ArtifactReference,
    local_artifact_reference,
)
from sec_review_agents.artifacts.s3_adapter import (
    download_s3_object,
    planned_s3_artifact,
    publish_immutable_s3_artifact,
    read_s3_artifact_reference,
    s3_artifact_exists,
)

KEY = "memory/trees/test/tree.tar.zst"
URI = f"s3://sec-review/{KEY}"


def _client_error(status: int, operation: str) -> ClientError:
    return ClientError(
        {
            "ResponseMetadata": {
                "RequestId": "test",
                "HostId": "test",
                "HTTPHeaders": {},
                "RetryAttempts": 0,
                "HTTPStatusCode": status,
            }
        },
        operation,
    )


@pytest.fixture
def create_client(monkeypatch) -> Mock:
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_BUCKET", "sec-review")
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_ENDPOINT", "http://storage.test")
    monkeypatch.delenv("SEC_REVIEW_ARTIFACT_S3_ADDRESSING_STYLE", raising=False)
    factory = Mock()
    monkeypatch.setattr("sec_review_agents.artifacts.s3_adapter.boto3.client", factory)
    return factory


@pytest.fixture
def client(create_client) -> Mock:
    return create_client.return_value


@pytest.mark.parametrize("style", [None, "auto", "path", "virtual"])
def test_configures_s3_client(monkeypatch, create_client, style) -> None:
    if style:
        monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_ADDRESSING_STYLE", style)
    create_client.return_value.list_objects_v2.return_value = {}
    assert read_s3_artifact_reference(key=KEY) is None
    args, kwargs = create_client.call_args
    assert args == ("s3",)
    assert kwargs["endpoint_url"] == "http://storage.test"
    assert kwargs["config"].s3["addressing_style"] == (style or "auto")


def test_rejects_invalid_s3_addressing_style(monkeypatch, create_client) -> None:
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_ADDRESSING_STYLE", "hostname")
    with pytest.raises(ValueError, match="SEC_REVIEW_ARTIFACT_S3_ADDRESSING_STYLE"):
        read_s3_artifact_reference(key=KEY)
    create_client.assert_not_called()


@pytest.mark.parametrize(
    "payload", [b"", b"archive" * 10_000], ids=["empty", "multi-chunk"]
)
def test_downloads_exact_limit_from_one_snapshot(client, tmp_path, payload):
    body = io.BytesIO(payload)
    client.get_object.return_value = {"ContentLength": len(payload), "Body": body}
    destination = tmp_path / "download" / KEY
    result = download_s3_object(
        URI,
        destination,
        expected_size=len(payload),
        maximum_size=len(payload),
        expected_key=KEY,
    )
    client.get_object.assert_called_once_with(Bucket="sec-review", Key=KEY)
    client.head_object.assert_not_called()
    assert result == destination
    assert destination.read_bytes() == payload
    assert body.closed
    assert not destination.with_suffix(".zst.partial").exists()


@pytest.mark.parametrize(
    ("uri", "size", "error"),
    [
        (f"s3://other/{KEY}", 7, "unconfigured S3 bucket"),
        (URI + ".other", 7, "expected object key"),
        (URI, -1, "size limit"),
        (URI, 8, "size limit"),
    ],
)
def test_invalid_download_is_rejected_before_storage_read(
    client, tmp_path, uri, size, error
):
    with pytest.raises(ValueError, match=error):
        download_s3_object(
            uri,
            tmp_path / "bundle",
            expected_size=size,
            maximum_size=7,
            expected_key=KEY,
        )
    client.get_object.assert_not_called()


@pytest.mark.parametrize(
    ("length", "actual", "consumed"),
    [(200, 7, 0), (70_000, 6, 6), (70_000, 80_000, 70_001)],
    ids=["wrong-header", "short", "overrun"],
)
def test_bad_response_never_replaces_destination(
    client, tmp_path, length, actual, consumed
):
    stream = io.BytesIO(b"x" * actual)
    body = Mock()
    body.read.side_effect = stream.read
    client.get_object.return_value = {"ContentLength": length, "Body": body}
    destination = tmp_path / "artifact.zst"
    destination.write_bytes(b"previous")
    with pytest.raises(ValueError, match="size"):
        download_s3_object(URI, destination, expected_size=70_000, maximum_size=70_000)
    # One lookahead byte suffices to reject an oversized body.
    assert stream.tell() == consumed
    body.close.assert_called_once_with()
    assert destination.read_bytes() == b"previous"
    assert not destination.with_suffix(".zst.partial").exists()


def test_interrupted_download_closes_body_and_removes_partial(client, tmp_path):
    body = Mock()
    body.read.side_effect = [b"part", RuntimeError("download failed")]
    client.get_object.return_value = {"ContentLength": 7, "Body": body}
    destination = tmp_path / "artifact.zst"
    with pytest.raises(RuntimeError, match="download failed"):
        download_s3_object(URI, destination, expected_size=7, maximum_size=7)
    body.close.assert_called_once_with()
    assert not destination.exists()
    assert not destination.with_suffix(".zst.partial").exists()


@pytest.fixture
def source(tmp_path: Path) -> ArtifactReference:
    path = tmp_path / "tree.tar.zst"
    path.write_bytes(b"archive")
    return local_artifact_reference(path)


@pytest.fixture
def existing(client, source):
    """Botocore preserves the original casing of RustFS headers."""
    head = {
        "Metadata": {"Sha256": source.digest[7:], "Size-Bytes": "7"},
        "ContentLength": 7,
        "ContentType": source.media_type,
    }
    client.head_object.return_value = head
    client.list_objects_v2.return_value = {"Contents": [{"Key": KEY}]}
    return head


def test_missing_bucket_prevents_local_planning_and_storage_access(
    monkeypatch, create_client, source, tmp_path
):
    monkeypatch.delenv("SEC_REVIEW_ARTIFACT_S3_BUCKET")
    env = "SEC_REVIEW_ARTIFACT_S3_BUCKET"
    with pytest.raises(ValueError, match=env):
        download_s3_object(URI, tmp_path / "tree", expected_size=7, maximum_size=7)
    with pytest.raises(RuntimeError, match=env):
        planned_s3_artifact(source, key=KEY)
    with pytest.raises(RuntimeError, match=env):
        read_s3_artifact_reference(key=KEY)
    with pytest.raises(RuntimeError, match=env):
        publish_immutable_s3_artifact(source, key=KEY, description="tree")
    create_client.assert_not_called()


def test_upload_matches_plan_and_sends_bytes_with_immutable_identity(client, source):
    reference = replace(source, uri=URI)
    assert planned_s3_artifact(source, key=KEY) == reference
    client.put_object.assert_not_called()

    def receive(**request):
        assert request.pop("Body").read() == b"archive"
        assert request == {
            "Bucket": "sec-review",
            "Key": KEY,
            "ContentType": source.media_type,
            "Metadata": {"sha256": source.digest[7:], "size-bytes": "7"},
            "IfNoneMatch": "*",
        }

    client.put_object.side_effect = receive
    assert (
        publish_immutable_s3_artifact(source, key=KEY, description="tree") == reference
    )
    client.put_object.assert_called_once()
    client.head_object.assert_not_called()


def test_discovery_requires_exact_key_and_consistent_metadata(client, source, existing):
    assert read_s3_artifact_reference(key=KEY) == replace(source, uri=URI)
    client.list_objects_v2.assert_called_once_with(
        Bucket="sec-review", Prefix=KEY, MaxKeys=1
    )
    client.head_object.assert_called_once_with(Bucket="sec-review", Key=KEY)
    existing["Metadata"]["Size-Bytes"] = "8"
    with pytest.raises(ValueError, match="size metadata"):
        read_s3_artifact_reference(key=KEY)


@pytest.mark.parametrize("listed", [{}, {"Contents": [{"Key": KEY + ".other"}]}])
def test_discovery_skips_head_when_exact_key_is_absent(client, listed):
    client.list_objects_v2.return_value = listed
    assert read_s3_artifact_reference(key=KEY) is None
    client.head_object.assert_not_called()


def test_only_a_failed_precondition_can_reuse_a_previous_publication(
    client, source, existing
):
    client.put_object.side_effect = _client_error(412, "PutObject")
    assert publish_immutable_s3_artifact(
        source, key=KEY, description="tree"
    ) == replace(source, uri=URI)
    client.head_object.assert_called_once_with(Bucket="sec-review", Key=KEY)

    failure = _client_error(503, "PutObject")
    client.put_object.side_effect = failure
    with pytest.raises(ClientError) as caught:
        publish_immutable_s3_artifact(source, key=KEY, description="tree")
    assert caught.value is failure
    client.head_object.assert_called_once()


def test_retry_preserves_original_failure_on_content_conflict(client, source, existing):
    failure = _client_error(412, "PutObject")
    client.put_object.side_effect = failure
    existing["Metadata"]["Sha256"] = "0" * 64
    with pytest.raises(RuntimeError, match="tree") as caught:
        publish_immutable_s3_artifact(source, key=KEY, description="tree")
    assert caught.value.__cause__ is failure


def test_probe_checks_planned_location_and_identity(client, source, existing):
    with pytest.raises(ValueError, match="unconfigured S3 bucket"):
        s3_artifact_exists(replace(source, uri=f"s3://other/{KEY}"))
    assert s3_artifact_exists(replace(source, uri=URI)) is True
    client.head_object.assert_called_once_with(Bucket="sec-review", Key=KEY)


@pytest.mark.parametrize(
    "field", ["Sha256", "Size-Bytes", "ContentLength", "ContentType", "Metadata"]
)
def test_probe_rejects_each_conflicting_field(source, existing, field):
    if field == "Sha256":
        existing["Metadata"][field] = source.digest[7:].upper()
    elif field == "Size-Bytes":
        existing["Metadata"][field] = "8"
    elif field == "Metadata":
        del existing[field]
    else:
        existing[field] = 8 if field == "ContentLength" else "text/plain"
    with pytest.raises(RuntimeError, match="differs"):
        s3_artifact_exists(replace(source, uri=URI))


@pytest.mark.parametrize("status", [403, 404, 500])
def test_probe_preserves_storage_uncertainty(client, source, status):
    head_error = _client_error(status, "HeadObject")
    list_error = _client_error(403, "ListObjectsV2")
    client.head_object.side_effect = head_error
    client.list_objects_v2.side_effect = list_error
    with pytest.raises(ClientError) as caught:
        s3_artifact_exists(replace(source, uri=URI))
    assert caught.value is (head_error if status == 500 else list_error)
    if status == 500:
        client.list_objects_v2.assert_not_called()


@pytest.mark.parametrize("status", [403, 404])
@pytest.mark.parametrize(
    ("listed", "absent"),
    [
        ({}, True),
        ({"Contents": [{"Key": KEY + ".other"}]}, True),
        ({"Contents": [{"Key": KEY}]}, False),
    ],
)
def test_probe_uses_scoped_listing_after_ambiguous_head(
    client, source, status, listed, absent
):
    failure = _client_error(status, "HeadObject")
    client.head_object.side_effect = failure
    client.list_objects_v2.return_value = listed
    reference = replace(source, uri=URI)
    if absent:
        assert s3_artifact_exists(reference) is False
    else:
        with pytest.raises(ClientError) as caught:
            s3_artifact_exists(reference)
        assert caught.value is failure
    client.list_objects_v2.assert_called_once_with(
        Bucket="sec-review", Prefix=KEY, MaxKeys=1
    )


@pytest.mark.integration
def test_memory_publication_probe_against_s3(monkeypatch, tmp_path):
    """Run with the deployed memory identity to cover HEAD 403 on absent objects."""
    import os
    import secrets

    import boto3
    from botocore.config import Config

    endpoint = os.getenv("SEC_REVIEW_TEST_S3_ENDPOINT")
    bucket = os.getenv("SEC_REVIEW_TEST_S3_BUCKET")
    if not endpoint or not bucket:
        pytest.skip("S3 integration environment is not configured.")
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_BUCKET", bucket)
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_ENDPOINT", endpoint)
    local = tmp_path / "tree.tar.zst"
    local.write_bytes(secrets.token_bytes(32))
    source = local_artifact_reference(local, media_type="application/tar+zstd")
    key = f"memory/trees/{source.digest[7:]}/memory-tree.v1.tar.zst"
    reference = planned_s3_artifact(source, key=key)
    cleanup = None
    if admin_key := os.getenv("SEC_REVIEW_TEST_S3_ADMIN_ACCESS_KEY"):
        cleanup = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=admin_key,
            aws_secret_access_key=os.environ["SEC_REVIEW_TEST_S3_ADMIN_SECRET_KEY"],
            config=Config(s3={"addressing_style": "path"}),
        )
    try:
        assert s3_artifact_exists(reference) is False
        assert (
            publish_immutable_s3_artifact(source, key=key, description="memory tree")
            == reference
        )
        assert s3_artifact_exists(reference) is True
    finally:
        if cleanup is not None:
            cleanup.delete_object(Bucket=bucket, Key=key)
