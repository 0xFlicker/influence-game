#!/usr/bin/env python3
"""Orchestrate AWS staging deployment in falsefloor/infra, prepare and verify
immutable AWS production approval requests on public 0xFlicker/influence-game,
and dispatch approved promotions to falsefloor/infra."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import zipfile

INFRA_REPO = "repos/falsefloor/infra"
INFLUENCE_REPO = "repos/0xFlicker/influence-game"
APPROVER_USER_ID = 97764360
ALLOWED_E2E_WORKFLOW_PATHS = (
    ".github/workflows/staging-release.yml",
    ".github/workflows/e2e-staging.yml",
)
STAGING_DEPLOY_WORKFLOW_PATH = ".github/workflows/house-compute-staging-deploy.yml"
AWS_APPROVAL_EVENT_TYPE = "influence-aws-production-approval-requested"
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
POS_INT_RE = re.compile(r"^[1-9][0-9]*$")
ARTIFACT_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,255}$")


class AwsPipelineError(ValueError):
    """Fail-closed validation or workflow orchestration error."""


class GitHubApiError(AwsPipelineError):
    def __init__(self, message: str, *, retryable: bool = False):
        super().__init__(message)
        self.retryable = retryable


def require(cond: bool, message: str) -> None:
    if not cond:
        raise AwsPipelineError(message)


def gh_api(
    endpoint: str,
    *,
    method: str = "GET",
    payload: dict | None = None,
    token: str | None = None,
    api_version: str | None = None,
) -> bytes:
    cmd = ["gh", "api"]
    if api_version:
        cmd.extend(["-H", f"X-GitHub-Api-Version: {api_version}"])
    if method != "GET":
        cmd.extend(["--method", method])
    cmd.append(endpoint)
    stdin_bytes = None
    if payload is not None:
        cmd.extend(["--input", "-"])
        stdin_bytes = json.dumps(payload).encode("utf-8")
    env = os.environ.copy()
    if token is not None:
        env["GH_TOKEN"] = token
    res = subprocess.run(cmd, input=stdin_bytes, capture_output=True, timeout=60, env=env)
    if res.returncode != 0:
        err = res.stderr.decode("utf-8", errors="replace").strip()
        retryable = any(code in err for code in ("HTTP 500", "HTTP 502", "HTTP 503", "HTTP 504", "HTTP 429", "timed out"))
        raise GitHubApiError(f"gh api {method} {endpoint} failed: {err[:240]}", retryable=retryable)
    return res.stdout


def with_retry(fn, *, sleep=time.sleep):
    for delay in (5, 10, 20):
        try:
            return fn()
        except GitHubApiError as exc:
            if not exc.retryable:
                raise
            print(f"Transient GitHub API error ({exc}); retrying in {delay}s", file=sys.stderr, flush=True)
            sleep(delay)
    return fn()


def poll_workflow_run_attempt(
    repo: str,
    run_id: int,
    run_attempt: int,
    *,
    label: str,
    identity_error: str,
    timeout_error: str,
    token: str | None = None,
    check_attempt: bool = True,
    api=gh_api,
    sleep=time.sleep,
    poll_interval: int = 20,
    max_polls: int = 135,
    max_unmaterialized_polls: int = 6,
) -> dict:
    """Poll a workflow run attempt until completed, tolerating GitHub's brief
    post-dispatch eventual consistency window where /attempts/1 returns null or 404."""
    unmaterialized = 0
    for _ in range(max_polls):
        try:
            raw = with_retry(
                lambda: api(f"{repo}/actions/runs/{run_id}/attempts/{run_attempt}", token=token),
                sleep=sleep,
            )
        except GitHubApiError as exc:
            if "HTTP 404" in str(exc) and unmaterialized < max_unmaterialized_polls:
                unmaterialized += 1
                print(
                    f"Waiting for {label} run {run_id} attempt {run_attempt} to materialize (HTTP 404, {unmaterialized}/{max_unmaterialized_polls})",
                    file=sys.stderr,
                    flush=True,
                )
                sleep(min(poll_interval, 5))
                continue
            raise

        text = raw.decode("utf-8").strip()
        run = json.loads(text) if text else None
        if not isinstance(run, dict):
            if unmaterialized < max_unmaterialized_polls:
                unmaterialized += 1
                print(
                    f"Waiting for {label} run {run_id} attempt {run_attempt} to materialize (empty/null response, {unmaterialized}/{max_unmaterialized_polls})",
                    file=sys.stderr,
                    flush=True,
                )
                sleep(min(poll_interval, 5))
                continue
            raise AwsPipelineError(f"unexpected {label} run response: expected JSON object")

        require(
            run.get("id") == run_id and (not check_attempt or run.get("run_attempt") == run_attempt),
            identity_error,
        )
        if run.get("status") == "completed":
            return run
        sleep(poll_interval)
    raise AwsPipelineError(timeout_error)


def verify_staging_receipt(
    raw_zip: bytes,
    artifact_meta: dict,
    *,
    expected_run_id: int,
    expected_run_attempt: int,
    expected_sha: str,
    expected_migration_set: str = "",
    expected_worker_digest: str = "",
    expected_api_digest: str = "",
    expected_api_lambda_digest: str = "",
    expected_web_lambda_digest: str = "",
) -> tuple[dict, str]:
    require(len(raw_zip) <= 2 * 1024 * 1024, "staging receipt archive exceeds size bound")
    archive_digest = "sha256:" + hashlib.sha256(raw_zip).hexdigest()
    require(artifact_meta.get("digest") == archive_digest, "staging receipt archive digest mismatch")
    require(artifact_meta.get("expired") is False, "staging receipt artifact expired")
    require(
        (artifact_meta.get("workflow_run") or {}).get("id") == expected_run_id,
        "staging receipt artifact workflow_run mismatch",
    )

    with zipfile.ZipFile(io.BytesIO(raw_zip)) as zf:
        names = zf.namelist()
        require(names == ["staging-receipt.json"], f"unexpected staging receipt members: {names}")
        info = zf.infolist()[0]
        require(info.file_size <= 256 * 1024, "staging-receipt.json exceeds size bound")
        body = zf.read("staging-receipt.json")

    receipt_digest = "sha256:" + hashlib.sha256(body).hexdigest()
    receipt = json.loads(body.decode("utf-8"))
    require(receipt.get("schema_version") == 2, "unsupported staging receipt schema_version")
    require(receipt.get("staging_repository") == "falsefloor/infra", "staging receipt repository mismatch")
    require(receipt.get("staging_run_id") == expected_run_id, "staging receipt run_id mismatch")
    require(receipt.get("staging_run_attempt") == expected_run_attempt, "staging receipt run_attempt mismatch")
    require(receipt.get("candidate_sha") == expected_sha, "staging receipt candidate_sha mismatch")

    migration_set = str(receipt.get("migration_set") or "")
    require(bool(DIGEST_RE.fullmatch(migration_set)), "staging receipt missing valid migration_set")
    if expected_migration_set:
        require(migration_set == expected_migration_set, "staging receipt migration_set mismatch")

    images = receipt.get("images") or {}
    for key in ("api", "api_lambda", "web_lambda", "discord_gateway", "discord_codex"):
        digest = str((images.get(key) or {}).get("digest") or "")
        require(bool(DIGEST_RE.fullmatch(digest)), f"staging receipt missing valid images.{key}.digest")

    for key, expected_digest in (
        ("api", expected_api_digest),
        ("api_lambda", expected_api_lambda_digest),
        ("web_lambda", expected_web_lambda_digest),
    ):
        if expected_digest:
            require(
                str((images.get(key) or {}).get("digest") or "") == expected_digest,
                f"staging receipt {key} digest mismatch",
            )

    receipt_worker = str((images.get("render_worker") or {}).get("digest") or "")
    if expected_worker_digest:
        require(receipt_worker == expected_worker_digest, "staging receipt render_worker digest mismatch")

    return receipt, receipt_digest


def fetch_and_verify_staging_receipt(
    *,
    run_id: int,
    run_attempt: int,
    artifact_name: str,
    expected_sha: str,
    expected_receipt_digest: str = "",
    expected_migration_set: str = "",
    expected_worker_digest: str = "",
    expected_api_digest: str = "",
    expected_api_lambda_digest: str = "",
    expected_web_lambda_digest: str = "",
    infra_token: str | None = None,
    verify_run_completed: bool = False,
    api=gh_api,
    sleep=time.sleep,
) -> tuple[dict, str]:
    expected_artifact_name = f"staging-deployment-receipt-{run_id}-{run_attempt}"
    require(artifact_name == expected_artifact_name, "staging receipt artifact name mismatch")

    if verify_run_completed:
        staging_run = json.loads(
            with_retry(
                lambda: api(
                    f"{INFRA_REPO}/actions/runs/{run_id}/attempts/{run_attempt}",
                    token=infra_token,
                ),
                sleep=sleep,
            ).decode("utf-8")
        )
        require(
            isinstance(staging_run, dict)
            and staging_run.get("id") == run_id
            and staging_run.get("run_attempt") == run_attempt,
            "unexpected staging run identity",
        )
        require(staging_run.get("head_branch") == "main", "staging deploy run must execute on main")
        require(
            staging_run.get("path") == STAGING_DEPLOY_WORKFLOW_PATH,
            f"unexpected staging deploy workflow path: {staging_run.get('path')}",
        )
        require(staging_run.get("status") == "completed", f"staging deploy run {run_id} is not completed")
        require(
            staging_run.get("conclusion") == "success",
            f"staging deploy run {run_id} did not succeed (conclusion={staging_run.get('conclusion')})",
        )

    artifacts_resp = json.loads(
        with_retry(
            lambda: api(
                f"{INFRA_REPO}/actions/runs/{run_id}/artifacts?name={artifact_name}",
                token=infra_token,
            ),
            sleep=sleep,
        ).decode("utf-8")
    )
    records = artifacts_resp.get("artifacts") or []
    require(artifacts_resp.get("total_count") == 1 and len(records) == 1, f"missing unique staging receipt {artifact_name}")
    record = records[0]
    require(record.get("name") == artifact_name and type(record.get("id")) is int, "invalid staging receipt artifact record")

    raw_zip = with_retry(
        lambda: api(f"{INFRA_REPO}/actions/artifacts/{record['id']}/zip", token=infra_token),
        sleep=sleep,
    )
    receipt, receipt_digest = verify_staging_receipt(
        raw_zip,
        record,
        expected_run_id=run_id,
        expected_run_attempt=run_attempt,
        expected_sha=expected_sha,
        expected_migration_set=expected_migration_set,
        expected_worker_digest=expected_worker_digest,
        expected_api_digest=expected_api_digest,
        expected_api_lambda_digest=expected_api_lambda_digest,
        expected_web_lambda_digest=expected_web_lambda_digest,
    )
    if expected_receipt_digest:
        require(receipt_digest == expected_receipt_digest, "staging receipt content digest mismatch")
    return receipt, receipt_digest


def run_staging_deploy(
    env: dict[str, str],
    *,
    api=gh_api,
    sleep=time.sleep,
    poll_interval: int = 20,
    max_polls: int = 135,
) -> dict[str, str]:
    sha = (env.get("CANDIDATE_SHA") or "").strip()
    api_digest = (env.get("API_DIGEST") or "").strip()
    api_lambda_digest = (env.get("API_LAMBDA_DIGEST") or "").strip()
    web_lambda_digest = (env.get("WEB_LAMBDA_DIGEST") or "").strip()
    worker_digest = (env.get("WORKER_DIGEST") or "").strip()
    migration_set = (env.get("MIGRATION_SET") or "").strip()
    require(bool(SHA_RE.fullmatch(sha)), "invalid CANDIDATE_SHA")
    if worker_digest:
        require(bool(DIGEST_RE.fullmatch(worker_digest)), "invalid WORKER_DIGEST")
    if migration_set:
        require(bool(DIGEST_RE.fullmatch(migration_set)), "invalid MIGRATION_SET")

    # Pre-built ARM64 ECR compute digests are forwarded only when api_lambda_digest is present,
    # keeping legacy 3-image GHCR-only manifests backward compatible.
    expected_api_digest = ""
    expected_api_lambda_digest = ""
    expected_web_lambda_digest = ""
    if api_lambda_digest:
        require(bool(DIGEST_RE.fullmatch(api_digest)), "invalid API_DIGEST")
        require(bool(DIGEST_RE.fullmatch(api_lambda_digest)), "invalid API_LAMBDA_DIGEST")
        require(bool(DIGEST_RE.fullmatch(web_lambda_digest)), "invalid WEB_LAMBDA_DIGEST")
        expected_api_digest = api_digest
        expected_api_lambda_digest = api_lambda_digest
        expected_web_lambda_digest = web_lambda_digest

    inputs = {
        "candidate_sha": sha,
        "run_migrations": "true",
        **({"worker_digest": worker_digest} if worker_digest else {}),
        **({"migration_set": migration_set} if migration_set else {}),
        **({"api_digest": expected_api_digest} if expected_api_digest else {}),
        **({"api_lambda_digest": expected_api_lambda_digest} if expected_api_lambda_digest else {}),
        **({"web_lambda_digest": expected_web_lambda_digest} if expected_web_lambda_digest else {}),
    }
    raw_started = api(
        f"{INFRA_REPO}/actions/workflows/house-compute-staging-deploy.yml/dispatches",
        method="POST",
        payload={"ref": "main", "return_run_details": True, "inputs": inputs},
        api_version="2026-03-10",
    )
    started = json.loads(raw_started.decode("utf-8"))
    run_id = started.get("workflow_run_id") if isinstance(started, dict) else None
    require(type(run_id) is int and run_id > 0, "AWS staging dispatch did not return exact workflow_run_id")
    print(f"Dispatched falsefloor/infra house-compute-staging-deploy.yml run {run_id}", flush=True)

    run_attempt = 1
    run = poll_workflow_run_attempt(
        INFRA_REPO,
        run_id,
        run_attempt,
        label="AWS staging deploy",
        identity_error="unexpected staging run identity",
        timeout_error=f"Timed out waiting for AWS staging deploy run {run_id}",
        api=api,
        sleep=sleep,
        poll_interval=poll_interval,
        max_polls=max_polls,
    )
    require(
        run.get("conclusion") == "success",
        f"AWS staging deploy run {run_id} finished with conclusion={run.get('conclusion')}",
    )

    artifact_name = f"staging-deployment-receipt-{run_id}-{run_attempt}"
    receipt, receipt_digest = fetch_and_verify_staging_receipt(
        run_id=run_id,
        run_attempt=run_attempt,
        artifact_name=artifact_name,
        expected_sha=sha,
        expected_migration_set=migration_set,
        expected_worker_digest=worker_digest,
        expected_api_digest=expected_api_digest,
        expected_api_lambda_digest=expected_api_lambda_digest,
        expected_web_lambda_digest=expected_web_lambda_digest,
        api=api,
        sleep=sleep,
    )
    images = receipt["images"]
    return {
        "staging_run_id": str(run_id),
        "staging_run_attempt": str(run_attempt),
        "staging_receipt_artifact": artifact_name,
        "staging_receipt_digest": receipt_digest,
        "migration_set": receipt["migration_set"],
        "api_digest": images["api"]["digest"],
        "api_lambda_digest": images["api_lambda"]["digest"],
        "web_lambda_digest": images["web_lambda"]["digest"],
        "discord_gateway_digest": images["discord_gateway"]["digest"],
        "discord_codex_digest": images["discord_codex"]["digest"],
        "worker_digest": (images.get("render_worker") or {}).get("digest", worker_digest),
    }


def verify_prod_worker_publication_receipt(
    raw_zip: bytes,
    artifact_meta: dict,
    *,
    expected_mirror_run_id: int,
    expected_sha: str,
    expected_worker_digest: str,
    expected_source_run_ids: set[int] | None = None,
) -> dict:
    require(len(raw_zip) <= 2 * 1024 * 1024, "worker publication receipt archive exceeds size bound")
    archive_digest = "sha256:" + hashlib.sha256(raw_zip).hexdigest()
    require(artifact_meta.get("digest") == archive_digest, "worker publication receipt archive digest mismatch")
    require(artifact_meta.get("expired") is False, "worker publication receipt artifact expired")
    require(
        (artifact_meta.get("workflow_run") or {}).get("id") == expected_mirror_run_id,
        "worker publication receipt workflow_run mismatch",
    )

    with zipfile.ZipFile(io.BytesIO(raw_zip)) as zf:
        names = zf.namelist()
        require(names == ["mirror-receipt.json"], f"unexpected worker publication receipt members: {names}")
        info = zf.infolist()[0]
        require(info.file_size <= 256 * 1024, "mirror-receipt.json exceeds size bound")
        body = zf.read("mirror-receipt.json")

    receipt = json.loads(body.decode("utf-8"))
    require(receipt.get("schemaVersion") == 1, "unsupported worker publication receipt schemaVersion")
    require(receipt.get("kind") == "prod-worker", "worker publication receipt kind mismatch")
    require(receipt.get("sourceSha") == expected_sha, "worker publication receipt sourceSha mismatch")
    source_run_id = receipt.get("sourceRunId")
    require(type(source_run_id) is int and source_run_id > 0, "worker publication receipt missing valid sourceRunId")
    if expected_source_run_ids is not None:
        require(source_run_id in expected_source_run_ids, "worker publication receipt sourceRunId mismatch")
    require(receipt.get("published") is True, "worker mirror run did not publish to production ECR")
    require(receipt.get("sourceDigest") == expected_worker_digest, "worker publication receipt sourceDigest mismatch")
    require(
        receipt.get("verifiedDestinationDigest") == expected_worker_digest,
        "worker publication receipt verifiedDestinationDigest mismatch",
    )
    return receipt


def resolve_source_ci_run_ids(
    candidate_sha: str,
    influence_token: str,
    *,
    explicit_source_run_id: int | None = None,
    api=gh_api,
    sleep=time.sleep,
) -> set[int]:
    if explicit_source_run_id is not None:
        return {explicit_source_run_id}
    endpoint = (
        f"{INFLUENCE_REPO}/actions/workflows/ci.yml/runs"
        f"?head_sha={candidate_sha}&branch=main&status=success&per_page=20"
    )
    data = json.loads(
        with_retry(lambda: api(endpoint, token=influence_token), sleep=sleep).decode("utf-8")
    )
    return {
        int(r["id"])
        for r in (data.get("workflow_runs") or [])
        if type(r.get("id")) is int and r.get("head_sha") == candidate_sha and r.get("conclusion") == "success"
    }


def wait_for_prod_worker_mirror(
    candidate_sha: str,
    worker_digest: str,
    influence_token: str,
    *,
    source_ci_run_id: int | None = None,
    api=gh_api,
    sleep=time.sleep,
    poll_interval: int = 15,
    max_polls: int = 20,
) -> int | None:
    """Wait for the production-renderer-ecr.yml mirror bound to the candidate's
    source CI run (not mirror head_sha, which moves on workflow_run) and verify
    its attempt-bound production-worker-publication-* receipt before accepting."""
    source_ci_run_ids = resolve_source_ci_run_ids(
        candidate_sha,
        influence_token,
        explicit_source_run_id=source_ci_run_id,
        api=api,
        sleep=sleep,
    )
    if not source_ci_run_ids:
        return None
    expected_titles = {f"Production renderer {rid}" for rid in source_ci_run_ids}
    endpoint = f"{INFLUENCE_REPO}/actions/workflows/production-renderer-ecr.yml/runs?branch=main&per_page=50"

    for _ in range(max_polls):
        data = json.loads(
            with_retry(lambda: api(endpoint, token=influence_token), sleep=sleep).decode("utf-8")
        )
        all_runs = data.get("workflow_runs") or []
        matching = [
            r for r in all_runs
            if r.get("display_title") in expected_titles or r.get("name") in expected_titles
        ]
        succeeded = [r for r in matching if r.get("status") == "completed" and r.get("conclusion") == "success"]
        for run in succeeded:
            run_id = run.get("id")
            run_attempt = run.get("run_attempt") or 1
            if type(run_id) is not int or type(run_attempt) is not int:
                continue
            artifact_name = f"production-worker-publication-{run_id}-{run_attempt}"
            art_resp = json.loads(
                with_retry(
                    lambda rid=run_id, name=artifact_name: api(
                        f"{INFLUENCE_REPO}/actions/runs/{rid}/artifacts?name={name}",
                        token=influence_token,
                    ),
                    sleep=sleep,
                ).decode("utf-8")
            )
            records = art_resp.get("artifacts") or []
            if not records:
                # Mirror job was skipped (e.g. HOUSE_PROD_RENDER_IMAGES_ENABLED != true or publish=false).
                continue
            require(
                art_resp.get("total_count") == 1 and len(records) == 1,
                f"expected unique worker publication artifact {artifact_name}",
            )
            record = records[0]
            require(record.get("name") == artifact_name and type(record.get("id")) is int, "invalid worker publication artifact record")
            raw_zip = with_retry(
                lambda aid=record["id"]: api(
                    f"{INFLUENCE_REPO}/actions/artifacts/{aid}/zip",
                    token=influence_token,
                ),
                sleep=sleep,
            )
            verify_prod_worker_publication_receipt(
                raw_zip,
                record,
                expected_mirror_run_id=run_id,
                expected_sha=candidate_sha,
                expected_worker_digest=worker_digest,
                expected_source_run_ids=source_ci_run_ids,
            )
            return run_id

        active = [r for r in matching if r.get("status") in ("queued", "in_progress", "waiting", "pending")]
        if not active:
            failed = [r for r in matching if r.get("status") == "completed" and r.get("conclusion") != "success"]
            if failed:
                raise AwsPipelineError(
                    f"production-renderer-ecr.yml failed for {candidate_sha} (run {failed[0].get('id')})"
                )
            return None
        sleep(poll_interval)
    raise AwsPipelineError(f"Timed out waiting for production-renderer-ecr.yml mirror on {candidate_sha}")


def validate_promotion_request_schema(
    req: dict,
    *,
    expected_e2e_run_id: int | None = None,
    expected_e2e_run_attempt: int | None = None,
) -> None:
    require(isinstance(req, dict), "promotion request must be a JSON object")
    require(req.get("schema_version") == 1, "unsupported promotion request schema_version")
    require(req.get("target") == "aws-production", "promotion request target mismatch")
    require(bool(SHA_RE.fullmatch(str(req.get("candidate_sha") or ""))), "invalid request candidate_sha")
    require(bool(DIGEST_RE.fullmatch(str(req.get("migration_set") or ""))), "invalid request migration_set")

    staging = req.get("staging")
    require(isinstance(staging, dict), "missing staging block")
    require(staging.get("repository") == "falsefloor/infra", "invalid staging.repository")
    require(type(staging.get("run_id")) is int and staging["run_id"] > 0, "invalid staging.run_id")
    require(type(staging.get("run_attempt")) is int and staging["run_attempt"] > 0, "invalid staging.run_attempt")
    require(bool(ARTIFACT_NAME_RE.fullmatch(str(staging.get("receipt_artifact") or ""))), "invalid staging.receipt_artifact")
    require(bool(DIGEST_RE.fullmatch(str(staging.get("receipt_digest") or ""))), "invalid staging.receipt_digest")

    e2e = req.get("e2e")
    require(isinstance(e2e, dict), "missing e2e block")
    require(e2e.get("repository") == "0xFlicker/influence-game", "invalid e2e.repository")
    require(type(e2e.get("run_id")) is int and e2e["run_id"] > 0, "invalid e2e.run_id")
    require(type(e2e.get("run_attempt")) is int and e2e["run_attempt"] > 0, "invalid e2e.run_attempt")
    if expected_e2e_run_id is not None:
        require(e2e["run_id"] == expected_e2e_run_id, "promotion request e2e.run_id mismatch")
    if expected_e2e_run_attempt is not None:
        require(e2e["run_attempt"] == expected_e2e_run_attempt, "promotion request e2e.run_attempt mismatch")
    require(bool(ARTIFACT_NAME_RE.fullmatch(str(e2e.get("evidence_artifact") or ""))), "invalid e2e.evidence_artifact")
    require(bool(DIGEST_RE.fullmatch(str(e2e.get("evidence_digest") or ""))), "invalid e2e.evidence_digest")
    require(bool(SHA_RE.fullmatch(str(e2e.get("workflow_sha") or ""))), "invalid e2e.workflow_sha")

    images = req.get("images")
    require(isinstance(images, dict), "missing images block")
    for key in ("api", "api_lambda", "web_lambda"):
        digest = str((images.get(key) or {}).get("digest") or "")
        require(bool(DIGEST_RE.fullmatch(digest)), f"missing or invalid images.{key}.digest")
    for key in ("render_worker", "discord_gateway", "discord_codex"):
        entry = images.get(key)
        if entry is not None:
            digest = str(entry.get("digest") or "")
            if digest:
                require(bool(DIGEST_RE.fullmatch(digest)), f"invalid optional images.{key}.digest")


def prepare_promotion_request(
    env: dict[str, str],
    *,
    output_path: str = "aws-promotion-request.json",
    api=gh_api,
    sleep=time.sleep,
) -> dict[str, str]:
    sha = (env.get("CANDIDATE_SHA") or "").strip()
    api_digest = (env.get("API_DIGEST") or "").strip()
    api_lambda_digest = (env.get("API_LAMBDA_DIGEST") or "").strip()
    web_lambda_digest = (env.get("WEB_LAMBDA_DIGEST") or "").strip()
    worker_digest = (env.get("WORKER_DIGEST") or "").strip()
    discord_gateway_digest = (env.get("DISCORD_GATEWAY_DIGEST") or "").strip()
    discord_codex_digest = (env.get("DISCORD_CODEX_DIGEST") or "").strip()
    migration_set = (env.get("MIGRATION_SET") or "").strip()
    staging_run_id = (env.get("STAGING_RUN_ID") or "").strip()
    staging_run_attempt = (env.get("STAGING_RUN_ATTEMPT") or "").strip()
    staging_receipt_artifact = (env.get("STAGING_RECEIPT_ARTIFACT") or "").strip()
    staging_receipt_digest = (env.get("STAGING_RECEIPT_DIGEST") or "").strip()
    e2e_run_id = (env.get("E2E_RUN_ID") or "").strip()
    e2e_run_attempt = (env.get("E2E_RUN_ATTEMPT") or "").strip()
    e2e_evidence_artifact = (env.get("E2E_EVIDENCE_ARTIFACT") or "").strip()
    e2e_evidence_digest = (env.get("E2E_EVIDENCE_DIGEST") or "").strip()
    e2e_workflow_sha = (env.get("E2E_WORKFLOW_SHA") or "").strip()

    for label, val in [("STAGING_RUN_ID", staging_run_id), ("STAGING_RUN_ATTEMPT", staging_run_attempt), ("E2E_RUN_ID", e2e_run_id), ("E2E_RUN_ATTEMPT", e2e_run_attempt)]:
        require(bool(POS_INT_RE.fullmatch(val)), f"invalid {label}")

    influence_token = (env.get("INFLUENCE_GH_TOKEN") or "").strip()
    source_ci_run_id_raw = (env.get("SOURCE_CI_RUN_ID") or "").strip()
    source_ci_run_id: int | None = None
    if source_ci_run_id_raw:
        require(bool(POS_INT_RE.fullmatch(source_ci_run_id_raw)), "invalid SOURCE_CI_RUN_ID")
        source_ci_run_id = int(source_ci_run_id_raw)
    effective_worker_digest = worker_digest
    if worker_digest and influence_token:
        mirror_run_id = wait_for_prod_worker_mirror(
            sha,
            worker_digest,
            influence_token,
            source_ci_run_id=source_ci_run_id,
            api=api,
            sleep=sleep,
        )
        if mirror_run_id is None:
            print(
                f"No verified production-renderer-ecr.yml publication found for {sha}; omitting worker_digest so HouseRenderBatch-prod keeps its existing digest.",
                file=sys.stderr,
                flush=True,
            )
            effective_worker_digest = ""

    images: dict[str, dict[str, str]] = {
        "api": {"digest": api_digest},
        "api_lambda": {"digest": api_lambda_digest},
        "web_lambda": {"digest": web_lambda_digest},
    }
    if effective_worker_digest:
        images["render_worker"] = {"digest": effective_worker_digest}
    if discord_gateway_digest:
        images["discord_gateway"] = {"digest": discord_gateway_digest}
    if discord_codex_digest:
        images["discord_codex"] = {"digest": discord_codex_digest}

    req = {
        "schema_version": 1,
        "target": "aws-production",
        "candidate_sha": sha,
        "migration_set": migration_set,
        "staging": {
            "repository": "falsefloor/infra",
            "run_id": int(staging_run_id),
            "run_attempt": int(staging_run_attempt),
            "receipt_artifact": staging_receipt_artifact,
            "receipt_digest": staging_receipt_digest,
        },
        "e2e": {
            "repository": "0xFlicker/influence-game",
            "run_id": int(e2e_run_id),
            "run_attempt": int(e2e_run_attempt),
            "evidence_artifact": e2e_evidence_artifact,
            "evidence_digest": e2e_evidence_digest,
            "workflow_sha": e2e_workflow_sha,
        },
        "images": images,
    }
    validate_promotion_request_schema(req, expected_e2e_run_id=int(e2e_run_id), expected_e2e_run_attempt=int(e2e_run_attempt))

    encoded = (json.dumps(req, sort_keys=True, indent=2) + "\n").encode("utf-8")
    pathlib.Path(output_path).write_bytes(encoded)
    request_digest = "sha256:" + hashlib.sha256(encoded).hexdigest()
    request_artifact = f"aws-promotion-request-{e2e_run_id}-{e2e_run_attempt}"
    print(f"Prepared immutable AWS promotion request {request_artifact} ({request_digest})", flush=True)
    return {
        "request_artifact": request_artifact,
        "request_digest": request_digest,
        "effective_worker_digest": effective_worker_digest,
    }


def sanitize_commit_subject(raw: str, max_len: int = 72) -> str:
    cleaned = re.sub(r"[\x00-\x1f\x7f`${}]+", " ", raw or "")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[: max_len - 3].rstrip() + "..."
    return cleaned


def format_approval_label(candidate_sha: str, request_artifact: str, candidate_subject: str = "") -> str:
    require(bool(SHA_RE.fullmatch(candidate_sha)), "invalid CANDIDATE_SHA")
    require(bool(ARTIFACT_NAME_RE.fullmatch(request_artifact)), "invalid REQUEST_ARTIFACT")
    short_sha = candidate_sha[:8]
    subject = sanitize_commit_subject(candidate_subject)
    if subject:
        return f"{short_sha} - {subject} ({request_artifact})"
    return f"{short_sha} ({request_artifact})"


def dispatch_approval_request(env: dict[str, str], *, api=gh_api) -> dict[str, str]:
    e2e_run_id = (env.get("E2E_RUN_ID") or "").strip()
    e2e_run_attempt = (env.get("E2E_RUN_ATTEMPT") or "").strip()
    request_artifact = (env.get("REQUEST_ARTIFACT") or "").strip()
    request_digest = (env.get("REQUEST_DIGEST") or "").strip()
    candidate_sha = (env.get("CANDIDATE_SHA") or "").strip()
    candidate_subject = (env.get("CANDIDATE_SUBJECT") or "").strip()
    require(bool(POS_INT_RE.fullmatch(e2e_run_id)), "invalid E2E_RUN_ID")
    require(bool(POS_INT_RE.fullmatch(e2e_run_attempt)), "invalid E2E_RUN_ATTEMPT")
    require(
        request_artifact == f"aws-promotion-request-{e2e_run_id}-{e2e_run_attempt}",
        "request_artifact does not match E2E run identity",
    )
    require(bool(DIGEST_RE.fullmatch(request_digest)), "invalid REQUEST_DIGEST")

    client_payload: dict[str, int | str] = {
        "e2e_run_id": int(e2e_run_id),
        "e2e_run_attempt": int(e2e_run_attempt),
        "request_artifact": request_artifact,
        "request_digest": request_digest,
    }
    if candidate_sha:
        require(bool(SHA_RE.fullmatch(candidate_sha)), "invalid CANDIDATE_SHA")
        client_payload["candidate_sha"] = candidate_sha
        client_payload["candidate_label"] = format_approval_label(
            candidate_sha,
            request_artifact,
            candidate_subject,
        )

    api(
        f"{INFLUENCE_REPO}/dispatches",
        method="POST",
        payload={
            "event_type": AWS_APPROVAL_EVENT_TYPE,
            "client_payload": client_payload,
        },
    )
    actions_url = "https://github.com/0xFlicker/influence-game/actions/workflows/aws-production-approval.yml"
    print(f"Dispatched {AWS_APPROVAL_EVENT_TYPE} to 0xFlicker/influence-game ({request_artifact})", flush=True)
    return {"approval_workflow_url": actions_url}


def verify_production_environment_policy(policy_token: str, *, api=gh_api, sleep=time.sleep) -> None:
    env_meta = json.loads(
        with_retry(
            lambda: api(f"{INFLUENCE_REPO}/environments/production", token=policy_token),
            sleep=sleep,
        ).decode("utf-8")
    )
    require(env_meta.get("can_admins_bypass") is False, "production environment must set can_admins_bypass=false")
    rules = env_meta.get("protection_rules") or []
    reviewer_rules = [r for r in rules if r.get("type") == "required_reviewers"]
    require(len(reviewer_rules) == 1, "production environment missing required_reviewers rule")
    rule = reviewer_rules[0]
    require(rule.get("prevent_self_review") is True, "production environment must set prevent_self_review=true")
    reviewer_ids = {
        (entry.get("reviewer") or {}).get("id")
        for entry in (rule.get("reviewers") or [])
        if entry.get("type") == "User"
    }
    require(APPROVER_USER_ID in reviewer_ids, f"production environment must require reviewer id {APPROVER_USER_ID}")


def verify_promotion_request(
    env: dict[str, str],
    *,
    output_path: str = "verified-request.json",
    write_summary: bool = False,
    api=gh_api,
    sleep=time.sleep,
    poll_interval: int = 5,
    max_polls: int = 60,
) -> dict:
    e2e_run_id_raw = (env.get("E2E_RUN_ID") or "").strip()
    e2e_run_attempt_raw = (env.get("E2E_RUN_ATTEMPT") or "").strip()
    request_artifact = (env.get("REQUEST_ARTIFACT") or "").strip()
    request_digest = (env.get("REQUEST_DIGEST") or "").strip()
    require(bool(POS_INT_RE.fullmatch(e2e_run_id_raw)), "invalid E2E_RUN_ID")
    require(bool(POS_INT_RE.fullmatch(e2e_run_attempt_raw)), "invalid E2E_RUN_ATTEMPT")
    e2e_run_id = int(e2e_run_id_raw)
    e2e_run_attempt = int(e2e_run_attempt_raw)
    require(
        request_artifact == f"aws-promotion-request-{e2e_run_id}-{e2e_run_attempt}",
        "request_artifact does not match E2E run identity",
    )
    require(bool(DIGEST_RE.fullmatch(request_digest)), "invalid REQUEST_DIGEST")

    if (env.get("VERIFY_POLICY") or "").strip().lower() == "true":
        policy_token = (env.get("POLICY_TOKEN") or "").strip()
        require(bool(policy_token), "POLICY_TOKEN is required when VERIFY_POLICY=true")
        verify_production_environment_policy(policy_token, api=api, sleep=sleep)

    run = poll_workflow_run_attempt(
        INFLUENCE_REPO,
        e2e_run_id,
        e2e_run_attempt,
        label="E2E",
        identity_error="unexpected E2E run identity",
        timeout_error=f"Timed out waiting for E2E run {e2e_run_id} to complete",
        api=api,
        sleep=sleep,
        poll_interval=poll_interval,
        max_polls=max_polls,
        max_unmaterialized_polls=3,
    )

    require((run.get("repository") or {}).get("full_name") == "0xFlicker/influence-game", "E2E run repository mismatch")
    require(run.get("head_branch") == "main", "E2E run must execute on main")
    require(run.get("path") in ALLOWED_E2E_WORKFLOW_PATHS, f"unexpected E2E workflow path: {run.get('path')}")
    require(run.get("conclusion") == "success", f"E2E run {e2e_run_id} did not succeed (conclusion={run.get('conclusion')})")

    artifacts_resp = json.loads(
        with_retry(
            lambda: api(f"{INFLUENCE_REPO}/actions/runs/{e2e_run_id}/artifacts?name={request_artifact}"),
            sleep=sleep,
        ).decode("utf-8")
    )
    records = artifacts_resp.get("artifacts") or []
    require(artifacts_resp.get("total_count") == 1 and len(records) == 1, f"missing unique promotion request {request_artifact}")
    record = records[0]
    require(record.get("name") == request_artifact and type(record.get("id")) is int, "invalid promotion request artifact record")
    require(record.get("expired") is False, "promotion request artifact expired")
    require((record.get("workflow_run") or {}).get("id") == e2e_run_id, "promotion request artifact workflow_run mismatch")

    raw_zip = with_retry(
        lambda: api(f"{INFLUENCE_REPO}/actions/artifacts/{record['id']}/zip"),
        sleep=sleep,
    )
    require(len(raw_zip) <= 2 * 1024 * 1024, "promotion request archive exceeds size bound")
    archive_digest = "sha256:" + hashlib.sha256(raw_zip).hexdigest()
    require(record.get("digest") == archive_digest, "promotion request archive digest mismatch")

    with zipfile.ZipFile(io.BytesIO(raw_zip)) as zf:
        names = zf.namelist()
        require(names == ["aws-promotion-request.json"], f"unexpected promotion request members: {names}")
        info = zf.infolist()[0]
        require(info.file_size <= 256 * 1024, "aws-promotion-request.json exceeds size bound")
        body = zf.read("aws-promotion-request.json")

    actual_digest = "sha256:" + hashlib.sha256(body).hexdigest()
    require(actual_digest == request_digest, "promotion request content digest mismatch")
    req = json.loads(body.decode("utf-8"))
    validate_promotion_request_schema(req, expected_e2e_run_id=e2e_run_id, expected_e2e_run_attempt=e2e_run_attempt)

    expected_candidate_sha = (env.get("CANDIDATE_SHA") or "").strip()
    if expected_candidate_sha:
        require(bool(SHA_RE.fullmatch(expected_candidate_sha)), "invalid dispatch CANDIDATE_SHA")
        require(
            req["candidate_sha"] == expected_candidate_sha,
            "dispatch candidate_sha does not match immutable promotion request",
        )
    expected_candidate_label = (env.get("CANDIDATE_LABEL") or "").strip()
    if expected_candidate_label:
        require(
            expected_candidate_label.startswith(req["candidate_sha"][:8])
            and expected_candidate_label.endswith(f"({request_artifact})"),
            "dispatch candidate_label does not match immutable promotion request",
        )

    # Bind the promoted candidate, migration set, and every image digest to the
    # immutable staging deployment receipt from falsefloor/infra.
    infra_token = (env.get("INFRA_GH_TOKEN") or "").strip()
    require(bool(infra_token), "INFRA_GH_TOKEN is required to verify the referenced staging receipt")
    staging = req["staging"]
    req_images = req["images"]
    staging_receipt, _ = fetch_and_verify_staging_receipt(
        run_id=staging["run_id"],
        run_attempt=staging["run_attempt"],
        artifact_name=staging["receipt_artifact"],
        expected_sha=req["candidate_sha"],
        expected_receipt_digest=staging["receipt_digest"],
        expected_migration_set=req["migration_set"],
        expected_worker_digest=(req_images.get("render_worker") or {}).get("digest", ""),
        infra_token=infra_token,
        verify_run_completed=True,
        api=api,
        sleep=sleep,
    )
    receipt_images = staging_receipt["images"]
    for key in ("api", "api_lambda", "web_lambda"):
        require(
            req_images[key]["digest"] == receipt_images[key]["digest"],
            f"promotion request images.{key}.digest does not match staging receipt",
        )
    for key in ("render_worker", "discord_gateway", "discord_codex"):
        req_entry = req_images.get(key)
        if req_entry and req_entry.get("digest"):
            require(
                req_entry["digest"] == (receipt_images.get(key) or {}).get("digest"),
                f"promotion request images.{key}.digest does not match staging receipt",
            )

    pathlib.Path(output_path).write_bytes(body)

    if write_summary and env.get("GITHUB_STEP_SUMMARY"):
        images = req["images"]
        staging = req["staging"]
        e2e = req["e2e"]
        sha = req["candidate_sha"]
        summary = [
            "## AWS Production Promotion Review (`production`)",
            "",
            f"- **Candidate commit**: [`{sha}`](https://github.com/0xFlicker/influence-game/commit/{sha})",
            f"- **Migration set**: `{req['migration_set']}`",
            f"- **Staging deploy**: [falsefloor/infra #{staging['run_id']}](https://github.com/falsefloor/infra/actions/runs/{staging['run_id']}/attempts/{staging['run_attempt']})",
            f"- **Staging E2E**: [0xFlicker/influence-game #{e2e['run_id']}](https://github.com/0xFlicker/influence-game/actions/runs/{e2e['run_id']}/attempts/{e2e['run_attempt']})",
            f"- **Request artifact**: `{request_artifact}` (`{request_digest}`)",
            "",
            "### Immutable Image Digests",
            "| Target | Digest |",
            "| --- | --- |",
            f"| `house-api` | `{images['api']['digest']}` |",
            f"| `house-api-lambda` | `{images['api_lambda']['digest']}` |",
            f"| `house-web-lambda` | `{images['web_lambda']['digest']}` |",
            f"| `house-render-prod-worker` | `{(images.get('render_worker') or {}).get('digest') or '<preserve live prod>'}` |",
            f"| `house-discord-agent` (gateway) | `{(images.get('discord_gateway') or {}).get('digest') or '<preserve live prod>'}` |",
            f"| `house-discord-agent` (codex) | `{(images.get('discord_codex') or {}).get('digest') or '<preserve live prod>'}` |",
            "",
            "### Production Stacks Reconciled on Approval (`falsefloor/infra`)",
            "1. `HouseAsyncBus-prod`",
            "2. `HouseDiscord-prod`",
            "3. `HouseRenderBatch-prod`",
            "4. `HouseCompute-prod`",
            "5. `HouseEdge-prod`",
            "6. `HouseDiscordAgent-prod` (EC2 rolls only if digest or template changed)",
        ]
        with open(env["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as fh:
            fh.write("\n".join(summary) + "\n")

    print(f"Verified immutable AWS promotion request {request_artifact} for {req['candidate_sha']}", flush=True)
    return req


def run_prod_promote_dispatch(
    env: dict[str, str],
    *,
    request_file: str | None = None,
    wait: bool = False,
    api=gh_api,
    sleep=time.sleep,
    poll_interval: int = 20,
    max_polls: int = 120,
) -> dict[str, str]:
    if request_file:
        req = json.loads(pathlib.Path(request_file).read_text(encoding="utf-8"))
        validate_promotion_request_schema(req)
        images = req["images"]
        sha = req["candidate_sha"]
        api_digest = images["api"]["digest"]
        api_lambda_digest = images["api_lambda"]["digest"]
        web_lambda_digest = images["web_lambda"]["digest"]
        effective_worker_digest = (images.get("render_worker") or {}).get("digest", "")
        discord_gateway_digest = (images.get("discord_gateway") or {}).get("digest", "")
        discord_codex_digest = (images.get("discord_codex") or {}).get("digest", "")
        staging_run_id = str(req["staging"]["run_id"])
        e2e_run_id = str(req["e2e"]["run_id"])
    else:
        sha = (env.get("CANDIDATE_SHA") or "").strip()
        api_digest = (env.get("API_DIGEST") or "").strip()
        api_lambda_digest = (env.get("API_LAMBDA_DIGEST") or "").strip()
        web_lambda_digest = (env.get("WEB_LAMBDA_DIGEST") or "").strip()
        worker_digest = (env.get("WORKER_DIGEST") or "").strip()
        discord_gateway_digest = (env.get("DISCORD_GATEWAY_DIGEST") or "").strip()
        discord_codex_digest = (env.get("DISCORD_CODEX_DIGEST") or "").strip()
        staging_run_id = (env.get("STAGING_RUN_ID") or "").strip()
        e2e_run_id = (env.get("E2E_RUN_ID") or "").strip()

        require(bool(SHA_RE.fullmatch(sha)), "invalid CANDIDATE_SHA")
        for name, val in [
            ("API_DIGEST", api_digest),
            ("API_LAMBDA_DIGEST", api_lambda_digest),
            ("WEB_LAMBDA_DIGEST", web_lambda_digest),
        ]:
            require(bool(DIGEST_RE.fullmatch(val)), f"missing or invalid {name} for AWS prod promotion")
        for name, val in [
            ("WORKER_DIGEST", worker_digest),
            ("DISCORD_GATEWAY_DIGEST", discord_gateway_digest),
            ("DISCORD_CODEX_DIGEST", discord_codex_digest),
        ]:
            if val:
                require(bool(DIGEST_RE.fullmatch(val)), f"invalid optional {name}")
        for name, val in [("STAGING_RUN_ID", staging_run_id), ("E2E_RUN_ID", e2e_run_id)]:
            if val:
                require(bool(POS_INT_RE.fullmatch(val)), f"invalid {name}")

        influence_token = (env.get("INFLUENCE_GH_TOKEN") or "").strip()
        source_ci_run_id_raw = (env.get("SOURCE_CI_RUN_ID") or "").strip()
        source_ci_run_id: int | None = None
        if source_ci_run_id_raw:
            require(bool(POS_INT_RE.fullmatch(source_ci_run_id_raw)), "invalid SOURCE_CI_RUN_ID")
            source_ci_run_id = int(source_ci_run_id_raw)
        effective_worker_digest = worker_digest
        if worker_digest and influence_token:
            mirror_run_id = wait_for_prod_worker_mirror(
                sha,
                worker_digest,
                influence_token,
                source_ci_run_id=source_ci_run_id,
                api=api,
                sleep=sleep,
            )
            if mirror_run_id is None:
                effective_worker_digest = ""

    inputs = {
        "infra_only": False,
        "candidate_sha": sha,
        "api_digest": api_digest,
        "api_lambda_digest": api_lambda_digest,
        "web_lambda_digest": web_lambda_digest,
        "worker_digest": effective_worker_digest,
        "discord_gateway_digest": discord_gateway_digest,
        "discord_codex_digest": discord_codex_digest,
        "staging_run_id": staging_run_id,
        "e2e_run_id": e2e_run_id,
        "run_migrations": True,
        "maintenance_during_migration": False,
        "maintenance_mode": "0",
    }
    raw_started = api(
        f"{INFRA_REPO}/actions/workflows/house-compute-prod-promote.yml/dispatches",
        method="POST",
        payload={"ref": "main", "return_run_details": True, "inputs": inputs},
        api_version="2026-03-10",
    )
    started = json.loads(raw_started.decode("utf-8"))
    run_id = started.get("workflow_run_id") if isinstance(started, dict) else None
    require(type(run_id) is int and run_id > 0, "AWS prod promote dispatch did not return exact workflow_run_id")
    url = f"https://github.com/falsefloor/infra/actions/runs/{run_id}"
    print(f"Dispatched AWS production promotion in falsefloor/infra: {url}", flush=True)

    if wait:
        run = poll_workflow_run_attempt(
            INFRA_REPO,
            run_id,
            1,
            label="AWS production promotion",
            identity_error="unexpected prod promote run identity",
            timeout_error=f"Timed out waiting for AWS production promotion run {run_id} ({url})",
            check_attempt=False,
            api=api,
            sleep=sleep,
            poll_interval=poll_interval,
            max_polls=max_polls,
        )
        require(
            run.get("conclusion") == "success",
            f"AWS production promotion run {run_id} finished with conclusion={run.get('conclusion')} ({url})",
        )
        print(f"AWS production promotion succeeded: {url}", flush=True)

    return {
        "prod_promote_run_id": str(run_id),
        "prod_promote_url": url,
    }


def write_github_outputs(outputs: dict[str, str], env: dict[str, str]) -> None:
    out_path = env.get("GITHUB_OUTPUT")
    if not out_path:
        return
    with open(out_path, "a", encoding="utf-8") as fh:
        for k, v in outputs.items():
            fh.write(f"{k}={v}\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="AWS staging deployment & prod approval handoff")
    parser.add_argument(
        "action",
        choices=["deploy", "prepare-promotion", "request-approval", "verify-request", "promote"],
    )
    parser.add_argument("--output", default="", help="Output file path for prepare-promotion or verify-request")
    parser.add_argument("--request-file", default="", help="Verified promotion request JSON for promote")
    parser.add_argument("--write-summary", action="store_true", help="Append review summary to GITHUB_STEP_SUMMARY")
    parser.add_argument("--wait", action="store_true", help="Wait for falsefloor/infra prod promotion run to complete")
    args = parser.parse_args(argv)
    env = dict(os.environ)

    if args.action == "deploy":
        outputs = run_staging_deploy(env)
    elif args.action == "prepare-promotion":
        outputs = prepare_promotion_request(env, output_path=args.output or "aws-promotion-request.json")
    elif args.action == "request-approval":
        outputs = dispatch_approval_request(env)
    elif args.action == "verify-request":
        verify_promotion_request(
            env,
            output_path=args.output or "verified-request.json",
            write_summary=args.write_summary,
        )
        outputs = {}
    else:
        outputs = run_prod_promote_dispatch(
            env,
            request_file=args.request_file or None,
            wait=args.wait,
        )
    write_github_outputs(outputs, env)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except AwsPipelineError as exc:
        print(f"AWS release pipeline error: {exc}", file=sys.stderr)
        raise SystemExit(1) from None
