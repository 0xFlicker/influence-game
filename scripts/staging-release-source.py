"""Select an exact release only after its producing CI attempt has succeeded."""
import argparse
import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import zipfile

spec = importlib.util.spec_from_file_location('mirror', Path(__file__).with_name('staging-ecr-mirror.py'))
mirror = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mirror)
REPOSITORY = 'repos/0xFlicker/influence-game'
SHA_RE = re.compile(r'^[0-9a-f]{40}$')


class ExpiredReleaseArtifactError(ValueError):
    """Raised when a release manifest artifact exists on CI but has expired."""


def require(value, message):
    if not value:
        raise ValueError(message)


def validate_source_ci_run(run):
    sha = mirror.source_run('worker', run)
    require(run.get('status') == 'completed' and run.get('head_branch') == 'main'
            and not run.get('proofSource') and run.get('head_repository', {}).get('id') == 1183905474,
            'only completed ordinary main CI may activate staging')
    return sha


def is_trusted_main_ci_summary(run):
    if not isinstance(run, dict):
        return False
    try:
        validate_source_ci_run(run)
    except ValueError:
        return False
    return True


def _walk_first_parent_page(commits):
    require(isinstance(commits, list) and len(commits) > 0, 'missing main commit history')
    by_sha = {}
    for entry in commits:
        if isinstance(entry, dict) and isinstance(entry.get('sha'), str) and SHA_RE.fullmatch(entry['sha']):
            by_sha[entry['sha']] = entry
    head = commits[0].get('sha') if isinstance(commits[0], dict) else None
    require(isinstance(head, str) and bool(SHA_RE.fullmatch(head)), 'invalid main head commit')
    ordered = []
    seen = set()
    cur = head
    while cur and cur not in seen and cur in by_sha:
        seen.add(cur)
        ordered.append(cur)
        parents = by_sha[cur].get('parents') or []
        first_parent = parents[0] if parents and isinstance(parents[0], dict) else None
        next_sha = first_parent.get('sha') if first_parent else None
        cur = next_sha if isinstance(next_sha, str) and SHA_RE.fullmatch(next_sha) else None
    next_parent = cur if cur and cur not in seen else None
    return ordered, next_parent


def first_parent_shas(commits):
    ordered, _ = _walk_first_parent_page(commits)
    return ordered


def fetch_main_first_parent_shas(
    request,
    *,
    staged_sha=None,
    trigger_sha=None,
    min_commits=30,
    max_pages=5,
    per_page=100,
):
    """Walk main's first-parent lineage across pages until reaching staged_sha or enough history."""
    ordered = []
    seen = set()
    cursor = 'main'
    for _ in range(max_pages):
        commits = json.loads(request(f'{REPOSITORY}/commits?sha={cursor}&per_page={per_page}'))
        page_shas, next_parent = _walk_first_parent_page(commits)
        for sha in page_shas:
            if sha not in seen:
                seen.add(sha)
                ordered.append(sha)
        if not next_parent or next_parent in seen:
            break
        # Once staged_sha is reached along main, any older commit is already superseded.
        if staged_sha and staged_sha in seen:
            break
        # Without staged_sha in sight yet, keep paginating if a large merge truncated the page
        # or if the validated triggering commit hasn't appeared yet.
        trigger_found = (not trigger_sha) or (trigger_sha in seen)
        if trigger_found and len(ordered) >= min_commits and not staged_sha:
            break
        cursor = next_parent
    return ordered


def select_release(run, request):
    sha = validate_source_ci_run(run)
    name = f"influence-release-manifest-{sha}-{run['id']}-{run['run_attempt']}"
    metadata = json.loads(request(f"{REPOSITORY}/actions/runs/{run['id']}/artifacts?name={name}"))
    artifacts = metadata.get('artifacts', [])
    # Tooling-only CI has no release images and must not redeploy an old family.
    if metadata.get('total_count') == 0 and not artifacts:
        return {'eligible': 'false'}
    require(metadata.get('total_count') == 1 and len(artifacts) == 1, 'ambiguous release artifact')
    artifact = artifacts[0]
    require(artifact.get('name') == name
            and artifact.get('workflow_run', {}).get('id') == run['id'] and type(artifact.get('id')) is int,
            'release artifact identity mismatch')
    if artifact.get('expired') is True:
        raise ExpiredReleaseArtifactError('release artifact expired')
    require(artifact.get('expired') is False, 'release artifact identity mismatch')
    raw = request(f"{REPOSITORY}/actions/artifacts/{artifact['id']}/zip")
    require(len(raw) <= 2 * 1024**2 and artifact.get('digest') == 'sha256:' + hashlib.sha256(raw).hexdigest(),
            'release archive digest mismatch')
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        require(archive.namelist() == ['release-manifest.json'] and archive.infolist()[0].file_size <= 512 * 1024,
                'unexpected release archive contents')
        manifest_raw = archive.read('release-manifest.json')
    manifest = json.loads(manifest_raw)
    mirror.evidence_identity('worker', manifest, run)
    policy = json.loads(request(f'{REPOSITORY}/contents/deployment/render-execution.json?ref={sha}'))
    policy_raw = base64.b64decode(policy['content'], validate=False)
    policy = json.loads(policy_raw)
    mode = policy.get('environments', {}).get('staging', {}).get('mode')
    require(policy.get('schemaVersion') == 1 and mode in ['local', 'remote'], 'missing staging execution policy')
    selected = policy['environments']['staging']
    targets = selected.get('targets', {'trailer': 'existing', 'studio-export': 'existing'})
    require(isinstance(targets, dict) and set(targets) == {'trailer', 'studio-export'}
            and all(target in ('existing', 'aws-batch') for target in targets.values()), 'invalid staging targets')
    batch = 'aws-batch' in targets.values()
    require(not batch or (mode == 'remote' and (
        (selected.get('network') == 'direct' and 'apiOrigin' not in selected)
        or (selected.get('network') == 'tailnet' and selected.get('apiOrigin') == 'https://influence-staging.tail8a79ed.ts.net')
    )), 'Batch requires the canonical remote staging policy')
    return {'eligible': 'true', 'mode': mode, 'candidate_sha': sha, 'build_run_id': str(run['id']),
            'batch_required': str(batch).lower(), 'policy_digest': 'sha256:' + hashlib.sha256(policy_raw).hexdigest(),
            'build_run_attempt': str(run['run_attempt']), 'release_manifest_artifact': name,
            'release_manifest_digest': 'sha256:' + hashlib.sha256(manifest_raw).hexdigest(),
            'migration_set': manifest['migration_set'],
            'api_lambda_digest': manifest['images'].get('api_lambda', {}).get('digest', ''),
            **{key + '_digest': manifest['images'][service]['digest'] for key, service in
               [('api', 'api'), ('web', 'web'), ('worker', 'render_worker')]}}


def find_latest_staged_commit(request, *, current_run_id=None, max_runs_to_inspect=20):
    """Return (candidate_sha, run_id) for the most recently completed staging E2E run on main."""
    candidates = {}
    for workflow_file in ('staging-release.yml', 'e2e-staging.yml'):
        resp = json.loads(
            request(f'{REPOSITORY}/actions/workflows/{workflow_file}/runs?branch=main&status=success&per_page=30')
        )
        for run in resp.get('workflow_runs') or []:
            if not isinstance(run, dict):
                continue
            run_id = run.get('id')
            run_attempt = run.get('run_attempt')
            if (
                type(run_id) is not int or run_id <= 0
                or type(run_attempt) is not int or run_attempt <= 0
                or (current_run_id is not None and run_id == current_run_id)
                or run.get('repository', {}).get('id') != 1183905474
                or run.get('head_branch') != 'main'
                or run.get('status') != 'completed'
                or run.get('conclusion') != 'success'
            ):
                continue
            candidates[run_id] = run

    ordered_runs = sorted(
        candidates.values(),
        key=lambda r: (str(r.get('updated_at') or ''), int(r['id'])),
        reverse=True,
    )
    for run in ordered_runs[:max_runs_to_inspect]:
        run_id = run['id']
        run_attempt = run['run_attempt']
        art_resp = json.loads(request(f'{REPOSITORY}/actions/runs/{run_id}/artifacts?per_page=30'))
        pattern = re.compile(rf'^staging-e2e-evidence-([0-9a-f]{{40}})-{run_id}-{run_attempt}$')
        for artifact in art_resp.get('artifacts') or []:
            if not isinstance(artifact, dict):
                continue
            if (artifact.get('workflow_run') or {}).get('id') != run_id:
                continue
            match = pattern.fullmatch(str(artifact.get('name') or ''))
            if match:
                return match.group(1), run_id
    return None, None


def select_latest_main_release(request, *, trigger_run=None, current_run_id=None, force_redeploy=False):
    """Select the newest releasable main commit so out-of-order CI runs never roll staging backwards."""
    trigger_sha = None
    if trigger_run is not None:
        trigger_sha = validate_source_ci_run(trigger_run)

    staged_sha, staged_run_id = (None, None)
    if not force_redeploy:
        staged_sha, staged_run_id = find_latest_staged_commit(request, current_run_id=current_run_id)

    main_shas = fetch_main_first_parent_shas(
        request,
        staged_sha=staged_sha,
        trigger_sha=trigger_sha,
    )
    main_index = {sha: idx for idx, sha in enumerate(main_shas)}

    ci_resp = json.loads(request(f'{REPOSITORY}/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=100'))
    runs_by_sha = {}
    for run in ci_resp.get('workflow_runs') or []:
        if not is_trusted_main_ci_summary(run):
            continue
        sha = run['head_sha']
        if sha not in main_index:
            continue
        runs_by_sha.setdefault(sha, []).append(run)

    # Guard against brief list-runs indexing lag immediately after the triggering CI run completes.
    if trigger_run is not None and trigger_sha in main_index:
        sha_runs = runs_by_sha.setdefault(trigger_sha, [])
        if not any(r['id'] == trigger_run['id'] and r['run_attempt'] == trigger_run['run_attempt'] for r in sha_runs):
            sha_runs.append(trigger_run)

    selected = None
    for sha in main_shas:
        # Stop before validating historical manifests at or behind the currently staged commit.
        if not force_redeploy and staged_sha is not None and sha == staged_sha:
            return {
                'eligible': 'false',
                'skip_reason': 'already-staged',
                'candidate_sha': staged_sha,
                'staged_sha': staged_sha,
                'staged_run_id': str(staged_run_id),
            }

        sha_runs = sorted(
            runs_by_sha.get(sha, []),
            key=lambda r: (int(r['id']), int(r['run_attempt'])),
            reverse=True,
        )
        saw_expired_manifest = False
        for summary_run in sha_runs:
            if (
                trigger_run is not None
                and summary_run['id'] == trigger_run['id']
                and summary_run['run_attempt'] == trigger_run['run_attempt']
            ):
                attempt_run = trigger_run
            else:
                attempt_run = json.loads(
                    request(f"{REPOSITORY}/actions/runs/{summary_run['id']}/attempts/{summary_run['run_attempt']}")
                )
            try:
                result = select_release(attempt_run, request)
            except ExpiredReleaseArtifactError:
                saw_expired_manifest = True
                continue
            if result.get('eligible') == 'true':
                selected = result
                break
        if selected is not None:
            break
        if saw_expired_manifest:
            if force_redeploy or trigger_sha == sha:
                raise ExpiredReleaseArtifactError('release artifact expired')
            skipped = {
                'eligible': 'false',
                'skip_reason': 'expired-manifest',
                'candidate_sha': sha,
            }
            if staged_sha:
                skipped['staged_sha'] = staged_sha
            if staged_run_id is not None:
                skipped['staged_run_id'] = str(staged_run_id)
            return skipped

    if selected is None:
        skipped = {'eligible': 'false', 'skip_reason': 'no-releasable-main-commit'}
        if staged_sha:
            skipped['staged_sha'] = staged_sha
        if staged_run_id is not None:
            skipped['staged_run_id'] = str(staged_run_id)
        return skipped

    if staged_sha:
        selected['staged_sha'] = staged_sha
    if staged_run_id is not None:
        selected['staged_run_id'] = str(staged_run_id)

    return selected


def write_step_summary(result, summary_path):
    if not summary_path:
        return
    eligible = result.get('eligible') == 'true'
    candidate_sha = result.get('candidate_sha', '')
    staged_sha = result.get('staged_sha', '')
    staged_run_id = result.get('staged_run_id', '')
    lines = ['## Staging release selection', '']
    if eligible:
        lines.append(f"- **Decision**: deploy [`{candidate_sha[:8]}`](https://github.com/0xFlicker/influence-game/commit/{candidate_sha}) (`{candidate_sha}`)")
        lines.append(f"- **Source CI**: [#{result['build_run_id']} attempt {result['build_run_attempt']}](https://github.com/0xFlicker/influence-game/actions/runs/{result['build_run_id']}/attempts/{result['build_run_attempt']})")
    else:
        reason = result.get('skip_reason', 'not-eligible')
        lines.append(f"- **Decision**: skip (`{reason}`)")
        if candidate_sha:
            lines.append(f"- **Newest releasable main commit**: [`{candidate_sha[:8]}`](https://github.com/0xFlicker/influence-game/commit/{candidate_sha}) (`{candidate_sha}`)")
    if staged_sha:
        staged_ref = f"`{staged_sha[:8]}`"
        if staged_run_id:
            staged_ref += f" ([run #{staged_run_id}](https://github.com/0xFlicker/influence-game/actions/runs/{staged_run_id}))"
        lines.append(f"- **Latest staging-verified commit**: {staged_ref}")
    with open(summary_path, 'a', encoding='utf-8') as fh:
        fh.write('\n'.join(lines) + '\n')


def github(endpoint):
    result = subprocess.run(['gh', 'api', endpoint], capture_output=True, timeout=60)
    require(result.returncode == 0, 'release evidence read failed; diagnostics withheld')
    return result.stdout


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-metadata')
    parser.add_argument('--latest-main', action='store_true')
    parser.add_argument('--current-run-id', type=int)
    parser.add_argument('--force-redeploy', action='store_true')
    parser.add_argument('--write-summary', action='store_true')
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    try:
        if args.latest_main:
            trigger_run = json.loads(Path(args.run_metadata).read_bytes()) if args.run_metadata else None
            result = select_latest_main_release(
                github,
                trigger_run=trigger_run,
                current_run_id=args.current_run_id,
                force_redeploy=args.force_redeploy,
            )
        else:
            require(bool(args.run_metadata), '--run-metadata is required unless --latest-main is set')
            result = select_release(json.loads(Path(args.run_metadata).read_bytes()), github)
        Path(args.output).write_text(json.dumps(result, indent=2) + '\n')
        if args.write_summary:
            write_step_summary(result, os.environ.get('GITHUB_STEP_SUMMARY', ''))
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            output.write(''.join(f'{key}={value}\n' for key, value in result.items()))
    except Exception:
        raise SystemExit('Staging release evidence rejected; no deployment authority emitted')
