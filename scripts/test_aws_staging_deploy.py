import hashlib
import importlib.util
import io
import json
import pathlib
import tempfile
import unittest
import zipfile

SCRIPT_PATH = pathlib.Path(__file__).resolve().parent / "aws-staging-deploy.py"
SPEC = importlib.util.spec_from_file_location("aws_staging_deploy", SCRIPT_PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)

SHA = "a" * 40
D_API = "sha256:" + "1" * 64
D_API_LAMBDA = "sha256:" + "2" * 64
D_WEB_LAMBDA = "sha256:" + "3" * 64
D_WORKER = "sha256:" + "4" * 64
D_GW = "sha256:" + "5" * 64
D_CODEX = "sha256:" + "6" * 64
D_MIG = "sha256:" + "7" * 64
D_RECEIPT = "sha256:" + "8" * 64
D_EVIDENCE = "sha256:" + "9" * 64


def make_zip(filename: str, payload: dict | bytes) -> tuple[bytes, str, str]:
    raw_body = payload if isinstance(payload, bytes) else (json.dumps(payload, sort_keys=True, indent=2) + "\n").encode("utf-8")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(filename, raw_body)
    raw_zip = buf.getvalue()
    return raw_zip, "sha256:" + hashlib.sha256(raw_zip).hexdigest(), "sha256:" + hashlib.sha256(raw_body).hexdigest()


class AwsStagingDeployTests(unittest.TestCase):
    def test_deploy_polls_and_verifies_immutable_staging_receipt(self) -> None:
        receipt = {
            "schema_version": 2,
            "environment": "staging",
            "staging_repository": "falsefloor/infra",
            "staging_workflow": ".github/workflows/house-compute-staging-deploy.yml",
            "staging_base_url": "https://staging.thehouse.game",
            "staging_run_id": 9001,
            "staging_run_attempt": 1,
            "infra_sha": "b" * 40,
            "candidate_sha": SHA,
            "migration_set": D_MIG,
            "images": {
                "api": {"digest": D_API},
                "api_lambda": {"digest": D_API_LAMBDA},
                "web_lambda": {"digest": D_WEB_LAMBDA},
                "discord_gateway": {"digest": D_GW},
                "discord_codex": {"digest": D_CODEX},
                "render_worker": {"digest": D_WORKER},
            },
        }
        raw_zip, zip_digest, body_digest = make_zip("staging-receipt.json", receipt)
        calls: list[tuple[str, str]] = []
        polls = [
            {"id": 9001, "run_attempt": 1, "status": "in_progress", "conclusion": None},
            {"id": 9001, "run_attempt": 1, "status": "completed", "conclusion": "success"},
        ]

        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            calls.append((method, endpoint))
            if endpoint.endswith("/house-compute-staging-deploy.yml/dispatches"):
                self.assertEqual(api_version, "2026-03-10")
                self.assertTrue(payload["return_run_details"])
                self.assertEqual(payload["inputs"]["candidate_sha"], SHA)
                return json.dumps({"workflow_run_id": 9001}).encode("utf-8")
            if endpoint.endswith("/actions/runs/9001/attempts/1"):
                return json.dumps(polls.pop(0)).encode("utf-8")
            if "artifacts?name=staging-deployment-receipt-9001-1" in endpoint:
                return json.dumps({
                    "total_count": 1,
                    "artifacts": [{
                        "id": 77,
                        "name": "staging-deployment-receipt-9001-1",
                        "digest": zip_digest,
                        "expired": False,
                        "workflow_run": {"id": 9001},
                    }],
                }).encode("utf-8")
            if endpoint.endswith("/actions/artifacts/77/zip"):
                return raw_zip
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        out = MOD.run_staging_deploy(
            {"CANDIDATE_SHA": SHA, "WORKER_DIGEST": D_WORKER, "MIGRATION_SET": D_MIG},
            api=fake_api,
            sleep=lambda _: None,
            poll_interval=0,
        )
        self.assertEqual(out["staging_run_id"], "9001")
        self.assertEqual(out["staging_receipt_digest"], body_digest)
        self.assertEqual(out["api_lambda_digest"], D_API_LAMBDA)
        self.assertEqual(out["discord_gateway_digest"], D_GW)
        self.assertEqual(out["discord_codex_digest"], D_CODEX)
        self.assertEqual(len(calls), 5)

    def test_deploy_forwards_prebuilt_compute_digests_and_rejects_receipt_mismatch(self) -> None:
        receipt = {
            "schema_version": 2,
            "environment": "staging",
            "staging_repository": "falsefloor/infra",
            "staging_workflow": ".github/workflows/house-compute-staging-deploy.yml",
            "staging_base_url": "https://staging.thehouse.game",
            "staging_run_id": 9001,
            "staging_run_attempt": 1,
            "infra_sha": "b" * 40,
            "candidate_sha": SHA,
            "migration_set": D_MIG,
            "images": {
                "api": {"digest": D_API},
                "api_lambda": {"digest": D_API_LAMBDA},
                "web_lambda": {"digest": D_WEB_LAMBDA},
                "discord_gateway": {"digest": D_GW},
                "discord_codex": {"digest": D_CODEX},
                "render_worker": {"digest": D_WORKER},
            },
        }
        raw_zip, zip_digest, _ = make_zip("staging-receipt.json", receipt)
        dispatched_inputs: dict = {}

        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            if endpoint.endswith("/house-compute-staging-deploy.yml/dispatches"):
                dispatched_inputs.update(payload["inputs"])
                return json.dumps({"workflow_run_id": 9001}).encode("utf-8")
            if endpoint.endswith("/actions/runs/9001/attempts/1"):
                return json.dumps({"id": 9001, "run_attempt": 1, "status": "completed", "conclusion": "success"}).encode("utf-8")
            if "artifacts?name=staging-deployment-receipt-9001-1" in endpoint:
                return json.dumps({
                    "total_count": 1,
                    "artifacts": [{
                        "id": 77,
                        "name": "staging-deployment-receipt-9001-1",
                        "digest": zip_digest,
                        "expired": False,
                        "workflow_run": {"id": 9001},
                    }],
                }).encode("utf-8")
            if endpoint.endswith("/actions/artifacts/77/zip"):
                return raw_zip
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        out = MOD.run_staging_deploy(
            {
                "CANDIDATE_SHA": SHA,
                "API_DIGEST": D_API,
                "API_LAMBDA_DIGEST": D_API_LAMBDA,
                "WEB_LAMBDA_DIGEST": D_WEB_LAMBDA,
                "WORKER_DIGEST": D_WORKER,
                "MIGRATION_SET": D_MIG,
            },
            api=fake_api,
            sleep=lambda _: None,
            poll_interval=0,
        )
        self.assertEqual(dispatched_inputs["api_digest"], D_API)
        self.assertEqual(dispatched_inputs["api_lambda_digest"], D_API_LAMBDA)
        self.assertEqual(dispatched_inputs["web_lambda_digest"], D_WEB_LAMBDA)
        self.assertEqual(out["api_digest"], D_API)
        self.assertEqual(out["api_lambda_digest"], D_API_LAMBDA)
        self.assertEqual(out["web_lambda_digest"], D_WEB_LAMBDA)

        # Legacy 3-image manifests (no API_LAMBDA_DIGEST) must not forward GHCR api/web digests to AWS deploy.
        dispatched_inputs.clear()
        MOD.run_staging_deploy(
            {
                "CANDIDATE_SHA": SHA,
                "API_DIGEST": "sha256:" + "f" * 64,
                "API_LAMBDA_DIGEST": "",
                "WEB_LAMBDA_DIGEST": "sha256:" + "e" * 64,
                "WORKER_DIGEST": D_WORKER,
                "MIGRATION_SET": D_MIG,
            },
            api=fake_api,
            sleep=lambda _: None,
            poll_interval=0,
        )
        self.assertNotIn("api_digest", dispatched_inputs)
        self.assertNotIn("api_lambda_digest", dispatched_inputs)
        self.assertNotIn("web_lambda_digest", dispatched_inputs)

        # Mismatched receipt digest fails closed when expected pre-built compute digests are supplied.
        with self.assertRaisesRegex(MOD.AwsPipelineError, "staging receipt web_lambda digest mismatch"):
            MOD.run_staging_deploy(
                {
                    "CANDIDATE_SHA": SHA,
                    "API_DIGEST": D_API,
                    "API_LAMBDA_DIGEST": D_API_LAMBDA,
                    "WEB_LAMBDA_DIGEST": "sha256:" + "f" * 64,
                    "WORKER_DIGEST": D_WORKER,
                    "MIGRATION_SET": D_MIG,
                },
                api=fake_api,
                sleep=lambda _: None,
                poll_interval=0,
            )

    def test_verify_staging_receipt_rejects_candidate_sha_mismatch(self) -> None:
        receipt = {
            "schema_version": 2,
            "staging_repository": "falsefloor/infra",
            "staging_run_id": 9001,
            "staging_run_attempt": 1,
            "candidate_sha": "c" * 40,
            "migration_set": D_MIG,
            "images": {
                "api": {"digest": D_API},
                "api_lambda": {"digest": D_API_LAMBDA},
                "web_lambda": {"digest": D_WEB_LAMBDA},
                "discord_gateway": {"digest": D_GW},
                "discord_codex": {"digest": D_CODEX},
            },
        }
        raw_zip, zip_digest, _ = make_zip("staging-receipt.json", receipt)
        meta = {"digest": zip_digest, "expired": False, "workflow_run": {"id": 9001}}
        with self.assertRaisesRegex(MOD.AwsPipelineError, "candidate_sha mismatch"):
            MOD.verify_staging_receipt(
                raw_zip,
                meta,
                expected_run_id=9001,
                expected_run_attempt=1,
                expected_sha=SHA,
            )

    def test_prepare_request_verify_policy_and_promote_roundtrip(self) -> None:
        staging_receipt = {
            "schema_version": 2,
            "environment": "staging",
            "staging_repository": "falsefloor/infra",
            "staging_workflow": ".github/workflows/house-compute-staging-deploy.yml",
            "staging_base_url": "https://staging.thehouse.game",
            "staging_run_id": 9001,
            "staging_run_attempt": 1,
            "infra_sha": "b" * 40,
            "candidate_sha": SHA,
            "migration_set": D_MIG,
            "images": {
                "api": {"digest": D_API},
                "api_lambda": {"digest": D_API_LAMBDA},
                "web_lambda": {"digest": D_WEB_LAMBDA},
                "discord_gateway": {"digest": D_GW},
                "discord_codex": {"digest": D_CODEX},
                "render_worker": {"digest": D_WORKER},
            },
        }
        staging_zip, staging_zip_digest, staging_receipt_digest = make_zip("staging-receipt.json", staging_receipt)

        mirror_receipt = {
            "schemaVersion": 1,
            "kind": "prod-worker",
            "sourceSha": SHA,
            "sourceRunId": 7001,
            "sourceRunAttempt": 1,
            "sourceDigest": D_WORKER,
            "published": True,
            "verifiedDestinationDigest": D_WORKER,
        }
        mirror_zip, mirror_zip_digest, _ = make_zip("mirror-receipt.json", mirror_receipt)

        # Simulate main advancing to a newer commit ("f" * 40) before workflow_run triggered!
        mirror_responses = [
            {
                "workflow_runs": [
                    {
                        "id": 501,
                        "run_attempt": 1,
                        "head_sha": "f" * 40,
                        "display_title": "Production renderer 7001",
                        "status": "in_progress",
                        "conclusion": None,
                    }
                ]
            },
            {
                "workflow_runs": [
                    {
                        "id": 501,
                        "run_attempt": 1,
                        "head_sha": "f" * 40,
                        "display_title": "Production renderer 7001",
                        "status": "completed",
                        "conclusion": "success",
                    }
                ]
            },
        ]
        dispatched: dict = {}

        with tempfile.TemporaryDirectory() as tmpdir:
            req_path = pathlib.Path(tmpdir) / "aws-promotion-request.json"
            verified_path = pathlib.Path(tmpdir) / "verified.json"
            summary_path = pathlib.Path(tmpdir) / "summary.md"

            def fake_prepare_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
                if "ci.yml/runs" in endpoint:
                    return json.dumps({
                        "workflow_runs": [{"id": 7001, "head_sha": SHA, "conclusion": "success"}]
                    }).encode("utf-8")
                if "production-renderer-ecr.yml/runs" in endpoint:
                    self.assertNotIn("head_sha=", endpoint)
                    return json.dumps(mirror_responses.pop(0)).encode("utf-8")
                if "runs/501/artifacts?name=production-worker-publication-501-1" in endpoint:
                    return json.dumps({
                        "total_count": 1,
                        "artifacts": [{
                            "id": 55,
                            "name": "production-worker-publication-501-1",
                            "digest": mirror_zip_digest,
                            "expired": False,
                            "workflow_run": {"id": 501},
                        }],
                    }).encode("utf-8")
                if endpoint.endswith("/actions/artifacts/55/zip"):
                    return mirror_zip
                if endpoint.endswith("repos/0xFlicker/influence-game/dispatches"):
                    self.assertEqual(method, "POST")
                    dispatched["approval_dispatch"] = payload
                    return b""
                raise AssertionError(f"unexpected endpoint: {endpoint}")

            prep_out = MOD.prepare_promotion_request(
                {
                    "CANDIDATE_SHA": SHA,
                    "API_DIGEST": D_API,
                    "API_LAMBDA_DIGEST": D_API_LAMBDA,
                    "WEB_LAMBDA_DIGEST": D_WEB_LAMBDA,
                    "WORKER_DIGEST": D_WORKER,
                    "DISCORD_GATEWAY_DIGEST": D_GW,
                    "DISCORD_CODEX_DIGEST": D_CODEX,
                    "MIGRATION_SET": D_MIG,
                    "STAGING_RUN_ID": "9001",
                    "STAGING_RUN_ATTEMPT": "1",
                    "STAGING_RECEIPT_ARTIFACT": "staging-deployment-receipt-9001-1",
                    "STAGING_RECEIPT_DIGEST": staging_receipt_digest,
                    "E2E_RUN_ID": "9002",
                    "E2E_RUN_ATTEMPT": "1",
                    "E2E_EVIDENCE_ARTIFACT": f"staging-e2e-evidence-{SHA}-9002-1",
                    "E2E_EVIDENCE_DIGEST": D_EVIDENCE,
                    "E2E_WORKFLOW_SHA": SHA,
                    "INFLUENCE_GH_TOKEN": "tok",
                },
                output_path=str(req_path),
                api=fake_prepare_api,
                sleep=lambda _: None,
            )
            self.assertEqual(prep_out["request_artifact"], "aws-promotion-request-9002-1")
            self.assertEqual(prep_out["effective_worker_digest"], D_WORKER)

            MOD.dispatch_approval_request(
                {
                    "E2E_RUN_ID": "9002",
                    "E2E_RUN_ATTEMPT": "1",
                    "REQUEST_ARTIFACT": prep_out["request_artifact"],
                    "REQUEST_DIGEST": prep_out["request_digest"],
                    "CANDIDATE_SHA": SHA,
                    "CANDIDATE_SUBJECT": "feat(web): add read-only embed replay surface (#473)",
                },
                api=fake_prepare_api,
            )
            self.assertEqual(dispatched["approval_dispatch"]["event_type"], MOD.AWS_APPROVAL_EVENT_TYPE)
            self.assertEqual(
                sorted(dispatched["approval_dispatch"]["client_payload"].keys()),
                [
                    "candidate_label",
                    "candidate_sha",
                    "e2e_run_attempt",
                    "e2e_run_id",
                    "request_artifact",
                    "request_digest",
                ],
            )
            self.assertEqual(dispatched["approval_dispatch"]["client_payload"]["candidate_sha"], SHA)
            self.assertEqual(
                dispatched["approval_dispatch"]["client_payload"]["candidate_label"],
                f"{SHA[:8]} - feat(web): add read-only embed replay surface (#473) (aws-promotion-request-9002-1)",
            )

            raw_zip, zip_digest, _ = make_zip("aws-promotion-request.json", req_path.read_bytes())
            e2e_polls = [
                {
                    "id": 9002,
                    "run_attempt": 1,
                    "status": "in_progress",
                    "conclusion": None,
                    "head_branch": "main",
                    "path": ".github/workflows/staging-release.yml",
                    "repository": {"full_name": "0xFlicker/influence-game"},
                },
                {
                    "id": 9002,
                    "run_attempt": 1,
                    "status": "completed",
                    "conclusion": "success",
                    "head_branch": "main",
                    "path": ".github/workflows/staging-release.yml",
                    "repository": {"full_name": "0xFlicker/influence-game"},
                },
            ]
            prod_polls = [
                {"id": 8888, "status": "in_progress", "conclusion": None},
                {"id": 8888, "status": "completed", "conclusion": "success"},
            ]

            def fake_verify_and_promote_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
                if endpoint.endswith("/environments/production"):
                    return json.dumps({
                        "can_admins_bypass": False,
                        "protection_rules": [{
                            "type": "required_reviewers",
                            "prevent_self_review": True,
                            "reviewers": [{"type": "User", "reviewer": {"id": 97764360}}],
                        }],
                    }).encode("utf-8")
                if endpoint.endswith("/0xFlicker/influence-game/actions/runs/9002/attempts/1"):
                    return json.dumps(e2e_polls.pop(0)).encode("utf-8")
                if "artifacts?name=aws-promotion-request-9002-1" in endpoint:
                    return json.dumps({
                        "total_count": 1,
                        "artifacts": [{
                            "id": 88,
                            "name": "aws-promotion-request-9002-1",
                            "digest": zip_digest,
                            "expired": False,
                            "workflow_run": {"id": 9002},
                        }],
                    }).encode("utf-8")
                if endpoint.endswith("/0xFlicker/influence-game/actions/artifacts/88/zip"):
                    return raw_zip
                if endpoint.endswith("/falsefloor/infra/actions/runs/9001/attempts/1"):
                    self.assertEqual(token, "infra-tok")
                    return json.dumps({
                        "id": 9001,
                        "run_attempt": 1,
                        "head_branch": "main",
                        "path": ".github/workflows/house-compute-staging-deploy.yml",
                        "status": "completed",
                        "conclusion": "success",
                    }).encode("utf-8")
                if "artifacts?name=staging-deployment-receipt-9001-1" in endpoint:
                    self.assertEqual(token, "infra-tok")
                    return json.dumps({
                        "total_count": 1,
                        "artifacts": [{
                            "id": 77,
                            "name": "staging-deployment-receipt-9001-1",
                            "digest": staging_zip_digest,
                            "expired": False,
                            "workflow_run": {"id": 9001},
                        }],
                    }).encode("utf-8")
                if endpoint.endswith("/falsefloor/infra/actions/artifacts/77/zip"):
                    self.assertEqual(token, "infra-tok")
                    return staging_zip
                if endpoint.endswith("/house-compute-prod-promote.yml/dispatches"):
                    self.assertEqual(api_version, "2026-03-10")
                    self.assertTrue(payload["return_run_details"])
                    dispatched["prod_inputs"] = payload["inputs"]
                    return json.dumps({"workflow_run_id": 8888}).encode("utf-8")
                if endpoint.endswith("/falsefloor/infra/actions/runs/8888/attempts/1"):
                    return json.dumps(prod_polls.pop(0)).encode("utf-8")
                raise AssertionError(f"unexpected endpoint: {endpoint}")

            MOD.verify_promotion_request(
                {
                    "E2E_RUN_ID": "9002",
                    "E2E_RUN_ATTEMPT": "1",
                    "REQUEST_ARTIFACT": prep_out["request_artifact"],
                    "REQUEST_DIGEST": prep_out["request_digest"],
                    "CANDIDATE_SHA": dispatched["approval_dispatch"]["client_payload"]["candidate_sha"],
                    "CANDIDATE_LABEL": dispatched["approval_dispatch"]["client_payload"]["candidate_label"],
                    "VERIFY_POLICY": "true",
                    "POLICY_TOKEN": "pol-tok",
                    "INFRA_GH_TOKEN": "infra-tok",
                    "GITHUB_STEP_SUMMARY": str(summary_path),
                },
                output_path=str(verified_path),
                write_summary=True,
                api=fake_verify_and_promote_api,
                sleep=lambda _: None,
                poll_interval=0,
            )
            self.assertIn("AWS Production Promotion Review", summary_path.read_text(encoding="utf-8"))

            promo_out = MOD.run_prod_promote_dispatch(
                {},
                request_file=str(verified_path),
                wait=True,
                api=fake_verify_and_promote_api,
                sleep=lambda _: None,
                poll_interval=0,
            )
            self.assertEqual(promo_out["prod_promote_run_id"], "8888")
            self.assertEqual(dispatched["prod_inputs"]["worker_digest"], D_WORKER)
            self.assertEqual(dispatched["prod_inputs"]["discord_gateway_digest"], D_GW)
            self.assertEqual(dispatched["prod_inputs"]["staging_run_id"], "9001")
            self.assertEqual(dispatched["prod_inputs"]["e2e_run_id"], "9002")

    def test_verify_policy_rejects_unprotected_production_environment(self) -> None:
        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            return json.dumps({"can_admins_bypass": True, "protection_rules": []}).encode("utf-8")

        with self.assertRaisesRegex(MOD.AwsPipelineError, "can_admins_bypass=false"):
            MOD.verify_production_environment_policy("tok", api=fake_api, sleep=lambda _: None)

    def test_prepare_promotion_omits_worker_when_mirror_run_skipped_publication(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            req_path = pathlib.Path(tmpdir) / "req.json"

            def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
                if "production-renderer-ecr.yml/runs" in endpoint:
                    return json.dumps({
                        "workflow_runs": [{
                            "id": 503,
                            "run_attempt": 1,
                            "display_title": "Production renderer 7001",
                            "status": "completed",
                            "conclusion": "success",
                        }]
                    }).encode("utf-8")
                if "runs/503/artifacts?name=production-worker-publication-503-1" in endpoint:
                    return json.dumps({"total_count": 0, "artifacts": []}).encode("utf-8")
                raise AssertionError(f"unexpected endpoint: {endpoint}")

            out = MOD.prepare_promotion_request(
                {
                    "CANDIDATE_SHA": SHA,
                    "SOURCE_CI_RUN_ID": "7001",
                    "API_DIGEST": D_API,
                    "API_LAMBDA_DIGEST": D_API_LAMBDA,
                    "WEB_LAMBDA_DIGEST": D_WEB_LAMBDA,
                    "WORKER_DIGEST": D_WORKER,
                    "MIGRATION_SET": D_MIG,
                    "STAGING_RUN_ID": "9001",
                    "STAGING_RUN_ATTEMPT": "1",
                    "STAGING_RECEIPT_ARTIFACT": "staging-deployment-receipt-9001-1",
                    "STAGING_RECEIPT_DIGEST": D_RECEIPT,
                    "E2E_RUN_ID": "9002",
                    "E2E_RUN_ATTEMPT": "1",
                    "E2E_EVIDENCE_ARTIFACT": f"staging-e2e-evidence-{SHA}-9002-1",
                    "E2E_EVIDENCE_DIGEST": D_EVIDENCE,
                    "E2E_WORKFLOW_SHA": SHA,
                    "INFLUENCE_GH_TOKEN": "tok",
                },
                output_path=str(req_path),
                api=fake_api,
                sleep=lambda _: None,
            )
            self.assertEqual(out["effective_worker_digest"], "")
            req = json.loads(req_path.read_text(encoding="utf-8"))
            self.assertNotIn("render_worker", req["images"])

    def test_prepare_promotion_fails_closed_if_worker_mirror_failed(self) -> None:
        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            if "production-renderer-ecr.yml/runs" in endpoint:
                return json.dumps({
                    "workflow_runs": [{
                        "id": 502,
                        "run_attempt": 1,
                        "display_title": "Production renderer 7001",
                        "status": "completed",
                        "conclusion": "failure",
                    }]
                }).encode("utf-8")
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        with self.assertRaisesRegex(MOD.AwsPipelineError, "production-renderer-ecr.yml failed"):
            MOD.prepare_promotion_request(
                {
                    "CANDIDATE_SHA": SHA,
                    "SOURCE_CI_RUN_ID": "7001",
                    "API_DIGEST": D_API,
                    "API_LAMBDA_DIGEST": D_API_LAMBDA,
                    "WEB_LAMBDA_DIGEST": D_WEB_LAMBDA,
                    "WORKER_DIGEST": D_WORKER,
                    "MIGRATION_SET": D_MIG,
                    "STAGING_RUN_ID": "9001",
                    "STAGING_RUN_ATTEMPT": "1",
                    "STAGING_RECEIPT_ARTIFACT": "staging-deployment-receipt-9001-1",
                    "STAGING_RECEIPT_DIGEST": D_RECEIPT,
                    "E2E_RUN_ID": "9002",
                    "E2E_RUN_ATTEMPT": "1",
                    "E2E_EVIDENCE_ARTIFACT": f"staging-e2e-evidence-{SHA}-9002-1",
                    "E2E_EVIDENCE_DIGEST": D_EVIDENCE,
                    "E2E_WORKFLOW_SHA": SHA,
                    "INFLUENCE_GH_TOKEN": "tok",
                },
                api=fake_api,
                sleep=lambda _: None,
            )

    def test_verify_promotion_request_rejects_mismatched_staging_receipt_digest(self) -> None:
        staging_receipt = {
            "schema_version": 2,
            "staging_repository": "falsefloor/infra",
            "staging_run_id": 9001,
            "staging_run_attempt": 1,
            "candidate_sha": SHA,
            "migration_set": D_MIG,
            "images": {
                "api": {"digest": D_API},
                "api_lambda": {"digest": D_API_LAMBDA},
                "web_lambda": {"digest": D_WEB_LAMBDA},
                "discord_gateway": {"digest": D_GW},
                "discord_codex": {"digest": D_CODEX},
            },
        }
        staging_zip, staging_zip_digest, staging_receipt_digest = make_zip("staging-receipt.json", staging_receipt)
        tampered_api = "sha256:" + "f" * 64
        req = {
            "schema_version": 1,
            "target": "aws-production",
            "candidate_sha": SHA,
            "migration_set": D_MIG,
            "staging": {
                "repository": "falsefloor/infra",
                "run_id": 9001,
                "run_attempt": 1,
                "receipt_artifact": "staging-deployment-receipt-9001-1",
                "receipt_digest": staging_receipt_digest,
            },
            "e2e": {
                "repository": "0xFlicker/influence-game",
                "run_id": 9002,
                "run_attempt": 1,
                "evidence_artifact": f"staging-e2e-evidence-{SHA}-9002-1",
                "evidence_digest": D_EVIDENCE,
                "workflow_sha": SHA,
            },
            "images": {
                "api": {"digest": tampered_api},
                "api_lambda": {"digest": D_API_LAMBDA},
                "web_lambda": {"digest": D_WEB_LAMBDA},
            },
        }
        req_zip, req_zip_digest, req_body_digest = make_zip("aws-promotion-request.json", req)

        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            if endpoint.endswith("/0xFlicker/influence-game/actions/runs/9002/attempts/1"):
                return json.dumps({
                    "id": 9002,
                    "run_attempt": 1,
                    "status": "completed",
                    "conclusion": "success",
                    "head_branch": "main",
                    "path": ".github/workflows/e2e-staging.yml",
                    "repository": {"full_name": "0xFlicker/influence-game"},
                }).encode("utf-8")
            if "artifacts?name=aws-promotion-request-9002-1" in endpoint:
                return json.dumps({
                    "total_count": 1,
                    "artifacts": [{
                        "id": 88,
                        "name": "aws-promotion-request-9002-1",
                        "digest": req_zip_digest,
                        "expired": False,
                        "workflow_run": {"id": 9002},
                    }],
                }).encode("utf-8")
            if endpoint.endswith("/0xFlicker/influence-game/actions/artifacts/88/zip"):
                return req_zip
            if endpoint.endswith("/falsefloor/infra/actions/runs/9001/attempts/1"):
                return json.dumps({
                    "id": 9001,
                    "run_attempt": 1,
                    "head_branch": "main",
                    "path": ".github/workflows/house-compute-staging-deploy.yml",
                    "status": "completed",
                    "conclusion": "success",
                }).encode("utf-8")
            if "artifacts?name=staging-deployment-receipt-9001-1" in endpoint:
                return json.dumps({
                    "total_count": 1,
                    "artifacts": [{
                        "id": 77,
                        "name": "staging-deployment-receipt-9001-1",
                        "digest": staging_zip_digest,
                        "expired": False,
                        "workflow_run": {"id": 9001},
                    }],
                }).encode("utf-8")
            if endpoint.endswith("/falsefloor/infra/actions/artifacts/77/zip"):
                return staging_zip
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        with tempfile.TemporaryDirectory() as tmpdir:
            with self.assertRaisesRegex(MOD.AwsPipelineError, "images.api.digest does not match staging receipt"):
                MOD.verify_promotion_request(
                    {
                        "E2E_RUN_ID": "9002",
                        "E2E_RUN_ATTEMPT": "1",
                        "REQUEST_ARTIFACT": "aws-promotion-request-9002-1",
                        "REQUEST_DIGEST": req_body_digest,
                        "INFRA_GH_TOKEN": "infra-tok",
                    },
                    output_path=str(pathlib.Path(tmpdir) / "out.json"),
                    api=fake_api,
                    sleep=lambda _: None,
                    poll_interval=0,
                )

    def test_poll_workflow_run_attempt_tolerates_initial_null_and_404_then_succeeds(self) -> None:
        responses: list[bytes | Exception] = [
            b"null",
            MOD.GitHubApiError("gh api GET ... failed: gh: Not Found (HTTP 404)", retryable=False),
            b"",
            json.dumps({"id": 9001, "run_attempt": 1, "status": "in_progress", "conclusion": None}).encode("utf-8"),
            json.dumps({"id": 9001, "run_attempt": 1, "status": "completed", "conclusion": "success"}).encode("utf-8"),
        ]
        slept: list[int] = []

        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            item = responses.pop(0)
            if isinstance(item, Exception):
                raise item
            return item

        run = MOD.poll_workflow_run_attempt(
            MOD.INFRA_REPO,
            9001,
            1,
            label="AWS staging deploy",
            identity_error="unexpected staging run identity",
            timeout_error="timeout",
            api=fake_api,
            sleep=slept.append,
            poll_interval=20,
            max_polls=10,
            max_unmaterialized_polls=6,
        )
        self.assertEqual(run["conclusion"], "success")
        self.assertEqual(slept, [5, 5, 5, 20])

    def test_poll_workflow_run_attempt_fails_closed_after_persistent_null(self) -> None:
        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            return b"null"

        with self.assertRaisesRegex(MOD.AwsPipelineError, "expected JSON object"):
            MOD.poll_workflow_run_attempt(
                MOD.INFRA_REPO,
                9001,
                1,
                label="AWS staging deploy",
                identity_error="unexpected staging run identity",
                timeout_error="timeout",
                api=fake_api,
                sleep=lambda _: None,
                poll_interval=0,
                max_polls=10,
                max_unmaterialized_polls=2,
            )

    def test_format_approval_label_sanitizes_and_truncates_subject(self) -> None:
        raw_subject = "feat(web): `embed` ${{secrets.X}}\n\t" + ("a" * 90)
        label = MOD.format_approval_label(SHA, "aws-promotion-request-9002-1", raw_subject)
        self.assertTrue(label.startswith(f"{SHA[:8]} - feat(web): embed secrets.X "))
        self.assertTrue(label.endswith("... (aws-promotion-request-9002-1)"))
        self.assertNotIn("`", label)
        self.assertNotIn("${{", label)
        self.assertNotIn("\n", label)
        self.assertEqual(
            MOD.format_approval_label(SHA, "aws-promotion-request-9002-1", ""),
            f"{SHA[:8]} (aws-promotion-request-9002-1)",
        )

    def test_dispatch_approval_request_allows_legacy_payload_without_candidate_sha(self) -> None:
        captured: dict = {}

        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            captured["payload"] = payload
            return b""

        MOD.dispatch_approval_request(
            {
                "E2E_RUN_ID": "9002",
                "E2E_RUN_ATTEMPT": "1",
                "REQUEST_ARTIFACT": "aws-promotion-request-9002-1",
                "REQUEST_DIGEST": D_RECEIPT,
            },
            api=fake_api,
        )
        self.assertEqual(
            sorted(captured["payload"]["client_payload"].keys()),
            ["e2e_run_attempt", "e2e_run_id", "request_artifact", "request_digest"],
        )

    def test_verify_promotion_request_rejects_mismatched_dispatch_candidate_identity(self) -> None:
        req = {
            "schema_version": 1,
            "target": "aws-production",
            "candidate_sha": SHA,
            "migration_set": D_MIG,
            "staging": {
                "repository": "falsefloor/infra",
                "run_id": 9001,
                "run_attempt": 1,
                "receipt_artifact": "staging-deployment-receipt-9001-1",
                "receipt_digest": D_RECEIPT,
            },
            "e2e": {
                "repository": "0xFlicker/influence-game",
                "run_id": 9002,
                "run_attempt": 1,
                "evidence_artifact": f"staging-e2e-evidence-{SHA}-9002-1",
                "evidence_digest": D_EVIDENCE,
                "workflow_sha": SHA,
            },
            "images": {
                "api": {"digest": D_API},
                "api_lambda": {"digest": D_API_LAMBDA},
                "web_lambda": {"digest": D_WEB_LAMBDA},
            },
        }
        req_zip, req_zip_digest, req_body_digest = make_zip("aws-promotion-request.json", req)

        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            if endpoint.endswith("/0xFlicker/influence-game/actions/runs/9002/attempts/1"):
                return json.dumps({
                    "id": 9002,
                    "run_attempt": 1,
                    "status": "completed",
                    "conclusion": "success",
                    "head_branch": "main",
                    "path": ".github/workflows/staging-release.yml",
                    "repository": {"full_name": "0xFlicker/influence-game"},
                }).encode("utf-8")
            if "artifacts?name=aws-promotion-request-9002-1" in endpoint:
                return json.dumps({
                    "total_count": 1,
                    "artifacts": [{
                        "id": 88,
                        "name": "aws-promotion-request-9002-1",
                        "digest": req_zip_digest,
                        "expired": False,
                        "workflow_run": {"id": 9002},
                    }],
                }).encode("utf-8")
            if endpoint.endswith("/0xFlicker/influence-game/actions/artifacts/88/zip"):
                return req_zip
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        with tempfile.TemporaryDirectory() as tmpdir:
            with self.assertRaisesRegex(MOD.AwsPipelineError, "dispatch candidate_sha does not match"):
                MOD.verify_promotion_request(
                    {
                        "E2E_RUN_ID": "9002",
                        "E2E_RUN_ATTEMPT": "1",
                        "REQUEST_ARTIFACT": "aws-promotion-request-9002-1",
                        "REQUEST_DIGEST": req_body_digest,
                        "CANDIDATE_SHA": "b" * 40,
                        "INFRA_GH_TOKEN": "infra-tok",
                    },
                    output_path=str(pathlib.Path(tmpdir) / "out.json"),
                    api=fake_api,
                    sleep=lambda _: None,
                    poll_interval=0,
                )
            with self.assertRaisesRegex(MOD.AwsPipelineError, "dispatch candidate_label does not match"):
                MOD.verify_promotion_request(
                    {
                        "E2E_RUN_ID": "9002",
                        "E2E_RUN_ATTEMPT": "1",
                        "REQUEST_ARTIFACT": "aws-promotion-request-9002-1",
                        "REQUEST_DIGEST": req_body_digest,
                        "CANDIDATE_SHA": SHA,
                        "CANDIDATE_LABEL": "bbbbbbbb - spoofed (aws-promotion-request-9002-1)",
                        "INFRA_GH_TOKEN": "infra-tok",
                    },
                    output_path=str(pathlib.Path(tmpdir) / "out.json"),
                    api=fake_api,
                    sleep=lambda _: None,
                    poll_interval=0,
                )


if __name__ == "__main__":
    unittest.main()
