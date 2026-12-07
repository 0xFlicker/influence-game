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
        mirror_responses = [
            {"workflow_runs": [{"id": 501, "status": "in_progress", "conclusion": None}]},
            {"workflow_runs": [{"id": 501, "status": "completed", "conclusion": "success"}]},
        ]
        dispatched: dict = {}

        with tempfile.TemporaryDirectory() as tmpdir:
            req_path = pathlib.Path(tmpdir) / "aws-promotion-request.json"
            verified_path = pathlib.Path(tmpdir) / "verified.json"
            summary_path = pathlib.Path(tmpdir) / "summary.md"

            def fake_prepare_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
                if "production-renderer-ecr.yml/runs" in endpoint:
                    return json.dumps(mirror_responses.pop(0)).encode("utf-8")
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
                    "STAGING_RECEIPT_DIGEST": D_RECEIPT,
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
                },
                api=fake_prepare_api,
            )
            self.assertEqual(dispatched["approval_dispatch"]["event_type"], MOD.AWS_APPROVAL_EVENT_TYPE)
            self.assertEqual(
                sorted(dispatched["approval_dispatch"]["client_payload"].keys()),
                ["e2e_run_attempt", "e2e_run_id", "request_artifact", "request_digest"],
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
                if endpoint.endswith("/actions/artifacts/88/zip"):
                    return raw_zip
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
                    "VERIFY_POLICY": "true",
                    "POLICY_TOKEN": "pol-tok",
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

    def test_prepare_promotion_fails_closed_if_worker_mirror_failed(self) -> None:
        def fake_api(endpoint, *, method="GET", payload=None, token=None, api_version=None):
            return json.dumps({
                "workflow_runs": [{"id": 502, "status": "completed", "conclusion": "failure"}]
            }).encode("utf-8")

        with self.assertRaisesRegex(MOD.AwsPipelineError, "production-renderer-ecr.yml failed"):
            MOD.prepare_promotion_request(
                {
                    "CANDIDATE_SHA": SHA,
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


if __name__ == "__main__":
    unittest.main()
