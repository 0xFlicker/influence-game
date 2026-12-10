import base64
import copy
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
import zipfile
spec=importlib.util.spec_from_file_location('release',Path(__file__).with_name('staging-release-source.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class SourceTests(unittest.TestCase):
    def setUp(self):
        self.run={'repository':{'id':1183905474},'head_repository':{'id':1183905474},'path':'.github/workflows/ci.yml','head_branch':'main','status':'completed','conclusion':'success','event':'push','head_sha':'a'*40,'id':123,'run_attempt':2}
        self.manifest={'schema_version':1,'candidate_sha':'a'*40,'build_run_id':123,'build_run_attempt':2,'migration_set':'sha256:'+'b'*64,'images':{k:{'digest':'sha256:'+c*64} for k,c in [('api','c'),('web','d'),('render_worker','e')]}}
        self.name='influence-release-manifest-'+'a'*40+'-123-2'
        self.policy={'schemaVersion':1,'environments':{'staging':{'mode':'remote','network':'direct'}}}
        self.archive_name='release-manifest.json'; self.expired=False;self.count=1;self.bad_hash=False
    def request(self,endpoint):
        stream=io.BytesIO()
        with zipfile.ZipFile(stream,'w') as archive:archive.writestr(self.archive_name,json.dumps(self.manifest))
        raw=stream.getvalue()
        if '/contents/' in endpoint:return json.dumps({'content':base64.b64encode(json.dumps(self.policy).encode()).decode()}).encode()
        if endpoint.endswith('/zip'):return raw
        return json.dumps({'total_count':self.count,'artifacts':[] if not self.count else [{'id':456,'name':self.name,'expired':self.expired,'workflow_run':{'id':123},'digest':'sha256:'+('0'*64 if self.bad_hash else hashlib.sha256(raw).hexdigest())}]}).encode()
    def test_success_keeps_original_source_attempt_and_family(self):
        result=m.select_release(self.run,self.request)
        self.assertEqual(result['build_run_id'],'123');self.assertEqual(result['build_run_attempt'],'2')
        self.assertEqual(result['worker_digest'],'sha256:'+'e'*64);self.assertEqual(result['mode'],'remote')
        self.assertEqual(result['api_lambda_digest'],'')
    def test_four_image_manifest_emits_api_lambda_digest(self):
        self.manifest['images']['api_lambda']={'digest':'sha256:'+'f'*64}
        result=m.select_release(self.run,self.request)
        self.assertEqual(result['api_lambda_digest'],'sha256:'+'f'*64)
        self.assertEqual(result['api_digest'],'sha256:'+'c'*64)
        self.assertEqual(result['web_digest'],'sha256:'+'d'*64)
    def test_tooling_only_ci_does_not_redeploy(self):
        self.count=0;self.assertEqual(m.select_release(self.run,self.request),{'eligible':'false'})
    def test_untrusted_or_nonterminal_source_never_downloads(self):
        for key,value in [('status','in_progress'),('conclusion','failure'),('head_branch','other'),('event','pull_request'),('repository',{'id':1}),('head_repository',{'id':1}),('head_repository',{}),('proofSource',{'purpose':'isolated-staging-render-proof'})]:
            with self.subTest(key=key),self.assertRaises(ValueError):m.select_release({**self.run,key:value},lambda _:self.fail('untrusted source downloaded'))
    def test_wrong_attempt_or_family_rejected(self):
        for key,value in [('build_run_attempt',3),('candidate_sha','f'*40),('images',{'api':{'digest':'sha256:'+'c'*64}})]:
            old=copy.deepcopy(self.manifest);self.manifest[key]=value
            with self.subTest(key=key),self.assertRaises(ValueError):m.select_release(self.run,self.request)
            self.manifest=old
    def test_archive_identity_and_paths_rejected(self):
        for key,value in [('expired',True),('count',2),('bad_hash',True),('archive_name','../release-manifest.json'),('name','wrong')]:
            old=getattr(self,key);setattr(self,key,value)
            with self.subTest(key=key),self.assertRaises(ValueError):m.select_release(self.run,self.request)
            setattr(self,key,old)
    def test_invalid_policy_rejected(self):
        self.policy['environments']['staging']['mode']='surprise'
        with self.assertRaises(ValueError):m.select_release(self.run,self.request)
    def test_batch_selection_binds_raw_policy_digest(self):
        self.assertEqual(m.select_release(self.run,self.request)['batch_required'],'false')
        self.policy['environments']['staging']['targets']={'trailer':'existing','studio-export':'aws-batch'}
        result=m.select_release(self.run,self.request)
        self.assertEqual(result['batch_required'],'true')
        self.assertEqual(result['policy_digest'],'sha256:'+hashlib.sha256(json.dumps(self.policy).encode()).hexdigest())
    def test_bad_batch_policy_cannot_skip_or_dispatch_admission(self):
        for targets in ({'trailer':'aws-batch'}, {'trailer':'aws-batch','studio-export':'typo'}):
            self.policy['environments']['staging']['targets']=targets
            with self.assertRaises(ValueError):m.select_release(self.run,self.request)
        self.policy['environments']['staging'].update(mode='local',targets={'trailer':'existing','studio-export':'aws-batch'})
        with self.assertRaises(ValueError):m.select_release(self.run,self.request)


class LatestMainSelectionTests(unittest.TestCase):
    SHA_NEW = '1' * 40
    SHA_MID = '2' * 40
    SHA_OLD = '3' * 40
    SHA_DOCS = '4' * 40

    def _ci_run(self, run_id, sha, *, attempt=1, event='push'):
        return {
            'id': run_id,
            'run_attempt': attempt,
            'repository': {'id': 1183905474},
            'head_repository': {'id': 1183905474},
            'path': '.github/workflows/ci.yml',
            'head_branch': 'main',
            'status': 'completed',
            'conclusion': 'success',
            'event': event,
            'head_sha': sha,
        }

    def _make_manifest_zip(self, sha, run_id, attempt=1, digit='a'):
        manifest = {
            'schema_version': 1,
            'candidate_sha': sha,
            'build_run_id': run_id,
            'build_run_attempt': attempt,
            'migration_set': 'sha256:' + digit * 64,
            'images': {
                k: {'digest': 'sha256:' + digit * 64}
                for k in ('api', 'web', 'render_worker')
            },
        }
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as zf:
            zf.writestr('release-manifest.json', json.dumps(manifest))
        raw = buf.getvalue()
        return raw, 'sha256:' + hashlib.sha256(raw).hexdigest()

    def _make_request(
        self,
        *,
        commits=None,
        commit_pages=None,
        ci_runs,
        releasable_run_ids,
        expired_run_ids=(),
        staging_runs=None,
        e2e_runs=None,
        staging_artifacts=None,
    ):
        policy = {'schemaVersion': 1, 'environments': {'staging': {'mode': 'remote', 'network': 'direct'}}}
        pages = dict(commit_pages or {})
        if commits is not None:
            pages.setdefault('main', commits)
        runs_by_key = {(r['id'], r['run_attempt']): r for r in ci_runs}
        zips = {}
        artifacts_by_run = {}
        for idx, run in enumerate(ci_runs, start=1):
            if run['id'] in releasable_run_ids or run['id'] in expired_run_ids:
                raw, digest = self._make_manifest_zip(run['head_sha'], run['id'], run['run_attempt'], digit=hex(idx % 16)[2:])
                art_id = 1000 + run['id']
                zips[art_id] = raw
                name = f"influence-release-manifest-{run['head_sha']}-{run['id']}-{run['run_attempt']}"
                artifacts_by_run[(run['id'], name)] = {
                    'total_count': 1,
                    'artifacts': [{
                        'id': art_id,
                        'name': name,
                        'expired': run['id'] in expired_run_ids,
                        'workflow_run': {'id': run['id']},
                        'digest': digest,
                    }],
                }

        def request(endpoint):
            if '/commits?sha=' in endpoint and endpoint.endswith('&per_page=100'):
                cursor = endpoint.split('/commits?sha=')[1].split('&per_page=')[0]
                return json.dumps(pages[cursor]).encode()
            if endpoint.endswith('/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=100'):
                return json.dumps({'workflow_runs': ci_runs}).encode()
            if endpoint.endswith('/actions/workflows/staging-release.yml/runs?branch=main&status=success&per_page=30'):
                return json.dumps({'workflow_runs': staging_runs or []}).encode()
            if endpoint.endswith('/actions/workflows/e2e-staging.yml/runs?branch=main&status=success&per_page=30'):
                return json.dumps({'workflow_runs': e2e_runs or []}).encode()
            if '/attempts/' in endpoint:
                parts = endpoint.split('/')
                rid, attempt = int(parts[-3]), int(parts[-1])
                return json.dumps(runs_by_key[(rid, attempt)]).encode()
            if '/artifacts?name=' in endpoint:
                rid = int(endpoint.split('/runs/')[1].split('/')[0])
                name = endpoint.split('?name=')[1]
                return json.dumps(artifacts_by_run.get((rid, name), {'total_count': 0, 'artifacts': []})).encode()
            if '/artifacts?per_page=' in endpoint:
                rid = int(endpoint.split('/runs/')[1].split('/')[0])
                return json.dumps({'artifacts': (staging_artifacts or {}).get(rid, [])}).encode()
            if endpoint.endswith('/zip'):
                aid = int(endpoint.split('/artifacts/')[1].split('/')[0])
                return zips[aid]
            if '/contents/deployment/render-execution.json?ref=' in endpoint:
                return json.dumps({'content': base64.b64encode(json.dumps(policy).encode()).decode()}).encode()
            raise AssertionError(f'unexpected endpoint: {endpoint}')

        return request

    def _staging_run(self, run_id, updated_at, *, attempt=1):
        return {
            'id': run_id,
            'run_attempt': attempt,
            'repository': {'id': 1183905474},
            'head_branch': 'main',
            'status': 'completed',
            'conclusion': 'success',
            'updated_at': updated_at,
        }

    def test_out_of_order_older_ci_trigger_still_selects_newest_releasable_main_commit(self):
        commits = [
            {'sha': self.SHA_NEW, 'parents': [{'sha': self.SHA_MID}]},
            {'sha': self.SHA_MID, 'parents': [{'sha': self.SHA_OLD}]},
            {'sha': self.SHA_OLD, 'parents': []},
        ]
        ci_new = self._ci_run(202, self.SHA_NEW)
        ci_mid = self._ci_run(201, self.SHA_MID)
        request = self._make_request(
            commits=commits,
            ci_runs=[ci_mid, ci_new],
            releasable_run_ids={201, 202},
            staging_runs=[self._staging_run(900, '2026-12-09T04:00:00Z')],
            staging_artifacts={
                900: [{
                    'name': f'staging-e2e-evidence-{self.SHA_OLD}-900-1',
                    'workflow_run': {'id': 900},
                }],
            },
        )
        result = m.select_latest_main_release(request, trigger_run=ci_mid, current_run_id=901)
        self.assertEqual(result['eligible'], 'true')
        self.assertEqual(result['candidate_sha'], self.SHA_NEW)
        self.assertEqual(result['build_run_id'], '202')
        self.assertEqual(result['staged_sha'], self.SHA_OLD)

    def test_late_older_ci_skips_when_newest_main_commit_already_staged(self):
        commits = [
            {'sha': self.SHA_NEW, 'parents': [{'sha': self.SHA_MID}]},
            {'sha': self.SHA_MID, 'parents': []},
        ]
        ci_new = self._ci_run(202, self.SHA_NEW)
        ci_mid = self._ci_run(201, self.SHA_MID)
        request = self._make_request(
            commits=commits,
            ci_runs=[ci_mid, ci_new],
            releasable_run_ids={201, 202},
            staging_runs=[self._staging_run(905, '2026-12-09T05:00:00Z', attempt=2)],
            staging_artifacts={
                905: [{
                    'name': f'staging-e2e-evidence-{self.SHA_NEW}-905-2',
                    'workflow_run': {'id': 905},
                }],
            },
        )
        result = m.select_latest_main_release(request, trigger_run=ci_mid, current_run_id=906)
        self.assertEqual(result['eligible'], 'false')
        self.assertEqual(result['skip_reason'], 'already-staged')
        self.assertEqual(result['staged_sha'], self.SHA_NEW)
        self.assertEqual(result['staged_run_id'], '905')

    def test_tooling_only_commit_on_top_of_staged_commit_skips_without_redeploy(self):
        commits = [
            {'sha': self.SHA_DOCS, 'parents': [{'sha': self.SHA_NEW}]},
            {'sha': self.SHA_NEW, 'parents': []},
        ]
        ci_docs = self._ci_run(203, self.SHA_DOCS)
        ci_new = self._ci_run(202, self.SHA_NEW)
        request = self._make_request(
            commits=commits,
            ci_runs=[ci_docs, ci_new],
            releasable_run_ids={202},
            staging_runs=[
                self._staging_run(910, '2026-12-09T05:10:00Z'),  # prior no-op run (no evidence artifact)
                self._staging_run(905, '2026-12-09T05:00:00Z'),
            ],
            staging_artifacts={
                910: [],
                905: [{
                    'name': f'staging-e2e-evidence-{self.SHA_NEW}-905-1',
                    'workflow_run': {'id': 905},
                }],
            },
        )
        result = m.select_latest_main_release(request, trigger_run=ci_docs, current_run_id=911)
        self.assertEqual(result['eligible'], 'false')
        self.assertEqual(result['skip_reason'], 'already-staged')

    def test_tooling_only_commit_heals_evicted_unstaged_commit(self):
        commits = [
            {'sha': self.SHA_DOCS, 'parents': [{'sha': self.SHA_NEW}]},
            {'sha': self.SHA_NEW, 'parents': [{'sha': self.SHA_OLD}]},
            {'sha': self.SHA_OLD, 'parents': []},
        ]
        ci_docs = self._ci_run(203, self.SHA_DOCS)
        ci_new = self._ci_run(202, self.SHA_NEW)
        request = self._make_request(
            commits=commits,
            ci_runs=[ci_docs, ci_new],
            releasable_run_ids={202},
            staging_runs=[self._staging_run(900, '2026-12-09T04:00:00Z')],
            staging_artifacts={
                900: [{
                    'name': f'staging-e2e-evidence-{self.SHA_OLD}-900-1',
                    'workflow_run': {'id': 900},
                }],
            },
        )
        result = m.select_latest_main_release(request, trigger_run=ci_docs, current_run_id=911)
        self.assertEqual(result['eligible'], 'true')
        self.assertEqual(result['candidate_sha'], self.SHA_NEW)
        self.assertEqual(result['build_run_id'], '202')

    def test_workflow_dispatch_respects_force_redeploy_and_ignores_current_run(self):
        commits = [{'sha': self.SHA_NEW, 'parents': []}]
        ci_new = self._ci_run(202, self.SHA_NEW, event='workflow_dispatch')
        request = self._make_request(
            commits=commits,
            ci_runs=[ci_new],
            releasable_run_ids={202},
            e2e_runs=[self._staging_run(905, '2026-12-09T05:00:00Z')],
            staging_artifacts={
                905: [{
                    'name': f'staging-e2e-evidence-{self.SHA_NEW}-905-1',
                    'workflow_run': {'id': 905},
                }],
            },
        )
        skipped = m.select_latest_main_release(request, trigger_run=None, current_run_id=906, force_redeploy=False)
        self.assertEqual(skipped['eligible'], 'false')
        self.assertEqual(skipped['skip_reason'], 'already-staged')

        forced = m.select_latest_main_release(request, trigger_run=None, current_run_id=906, force_redeploy=True)
        self.assertEqual(forced['eligible'], 'true')
        self.assertEqual(forced['candidate_sha'], self.SHA_NEW)

    def test_trigger_run_used_even_during_ci_list_indexing_lag(self):
        commits = [{'sha': self.SHA_NEW, 'parents': []}]
        ci_new = self._ci_run(202, self.SHA_NEW)
        # ci_runs list omits ci_new to simulate brief API indexing lag after workflow_run fires.
        request = self._make_request(
            commits=commits,
            ci_runs=[ci_new],
            releasable_run_ids={202},
        )
        def lagging_request(endpoint):
            if endpoint.endswith('/actions/workflows/ci.yml/runs?branch=main&status=success&per_page=100'):
                return json.dumps({'workflow_runs': []}).encode()
            return request(endpoint)

        result = m.select_latest_main_release(lagging_request, trigger_run=ci_new, current_run_id=906)
        self.assertEqual(result['eligible'], 'true')
        self.assertEqual(result['candidate_sha'], self.SHA_NEW)
        self.assertEqual(result['build_run_id'], '202')

    def test_untrusted_trigger_run_fails_closed_before_discovery(self):
        bad_trigger = self._ci_run(202, self.SHA_NEW)
        bad_trigger['head_branch'] = 'proof/staging-render-one'
        with self.assertRaises(ValueError):
            m.select_latest_main_release(
                lambda endpoint: self.fail(f'untrusted trigger called {endpoint}'),
                trigger_run=bad_trigger,
            )

    def test_first_parent_shas_follows_mainline_first_parent(self):
        branch_sha = '9' * 40
        commits = [
            {'sha': self.SHA_NEW, 'parents': [{'sha': self.SHA_MID}, {'sha': branch_sha}]},
            {'sha': branch_sha, 'parents': [{'sha': self.SHA_OLD}]},
            {'sha': self.SHA_MID, 'parents': [{'sha': self.SHA_OLD}]},
            {'sha': self.SHA_OLD, 'parents': []},
        ]
        self.assertEqual(m.first_parent_shas(commits), [self.SHA_NEW, self.SHA_MID, self.SHA_OLD])

    def test_write_step_summary_records_deploy_and_skip_decisions(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            summary_file = Path(tmpdir) / 'summary.md'
            m.write_step_summary(
                {
                    'eligible': 'true',
                    'candidate_sha': self.SHA_NEW,
                    'build_run_id': '202',
                    'build_run_attempt': '1',
                    'staged_sha': self.SHA_OLD,
                    'staged_run_id': '900',
                },
                str(summary_file),
            )
            m.write_step_summary(
                {
                    'eligible': 'false',
                    'skip_reason': 'already-staged',
                    'candidate_sha': self.SHA_NEW,
                    'staged_sha': self.SHA_NEW,
                    'staged_run_id': '905',
                },
                str(summary_file),
            )
            text = summary_file.read_text(encoding='utf-8')
            self.assertIn(f'`{self.SHA_NEW[:8]}`', text)
            self.assertIn('skip (`already-staged`)', text)
            self.assertIn('run #905', text)

    def test_tooling_only_commit_after_14_day_manifest_expiry_returns_already_staged(self):
        commits = [
            {'sha': self.SHA_DOCS, 'parents': [{'sha': self.SHA_NEW}]},
            {'sha': self.SHA_NEW, 'parents': []},
        ]
        ci_docs = self._ci_run(305, self.SHA_DOCS)
        ci_new_expired = self._ci_run(202, self.SHA_NEW)
        request = self._make_request(
            commits=commits,
            ci_runs=[ci_docs, ci_new_expired],
            releasable_run_ids=set(),
            expired_run_ids={202},
            staging_runs=[self._staging_run(905, '2026-12-09T05:00:00Z')],
            staging_artifacts={
                905: [{
                    'name': f'staging-e2e-evidence-{self.SHA_NEW}-905-1',
                    'workflow_run': {'id': 905},
                }],
            },
        )
        # Never downloads or fails on SHA_NEW's expired manifest once staged_sha == SHA_NEW is reached.
        result = m.select_latest_main_release(request, trigger_run=ci_docs, current_run_id=920)
        self.assertEqual(result['eligible'], 'false')
        self.assertEqual(result['skip_reason'], 'already-staged')
        self.assertEqual(result['staged_sha'], self.SHA_NEW)

    def test_expired_unstaged_manifest_skips_for_tooling_trigger_and_fails_for_force_or_same_sha(self):
        commits = [
            {'sha': self.SHA_DOCS, 'parents': [{'sha': self.SHA_NEW}]},
            {'sha': self.SHA_NEW, 'parents': [{'sha': self.SHA_OLD}]},
            {'sha': self.SHA_OLD, 'parents': []},
        ]
        ci_docs = self._ci_run(305, self.SHA_DOCS)
        ci_new_expired = self._ci_run(202, self.SHA_NEW)
        ci_old_fresh = self._ci_run(201, self.SHA_OLD)
        request = self._make_request(
            commits=commits,
            ci_runs=[ci_docs, ci_new_expired, ci_old_fresh],
            releasable_run_ids={201},
            expired_run_ids={202},
        )
        # Tooling-only trigger skips cleanly as expired-manifest instead of failing or rolling back to SHA_OLD.
        skipped = m.select_latest_main_release(request, trigger_run=ci_docs, current_run_id=920)
        self.assertEqual(skipped['eligible'], 'false')
        self.assertEqual(skipped['skip_reason'], 'expired-manifest')
        self.assertEqual(skipped['candidate_sha'], self.SHA_NEW)

        # Force redeploy and direct trigger on the expired release commit still fail closed.
        with self.assertRaises(m.ExpiredReleaseArtifactError):
            m.select_latest_main_release(request, trigger_run=None, current_run_id=920, force_redeploy=True)
        with self.assertRaises(m.ExpiredReleaseArtifactError):
            m.select_latest_main_release(request, trigger_run=ci_new_expired, current_run_id=920)

    def test_paginates_first_parent_main_history_past_large_merge_to_find_trigger(self):
        merge_sha = '5' * 40
        side_branch_shas = [f'{i:040x}' for i in range(10, 45)]
        # Page 1 is exhausted by a merge commit + side-branch history; SHA_NEW is on Page 2 via parents[0].
        page1 = [
            {'sha': merge_sha, 'parents': [{'sha': self.SHA_NEW}, {'sha': side_branch_shas[0]}]},
            *[
                {'sha': sha, 'parents': [{'sha': side_branch_shas[idx + 1]}]}
                for idx, sha in enumerate(side_branch_shas[:-1])
            ],
            {'sha': side_branch_shas[-1], 'parents': [{'sha': self.SHA_OLD}]},
        ]
        page2 = [
            {'sha': self.SHA_NEW, 'parents': [{'sha': self.SHA_OLD}]},
            {'sha': self.SHA_OLD, 'parents': []},
        ]
        ci_merge_docs = self._ci_run(310, merge_sha)
        ci_new = self._ci_run(300, self.SHA_NEW)
        request = self._make_request(
            commit_pages={'main': page1, self.SHA_NEW: page2},
            ci_runs=[ci_merge_docs, ci_new],
            releasable_run_ids={300},
            staging_runs=[self._staging_run(900, '2026-12-09T04:00:00Z')],
            staging_artifacts={
                900: [{
                    'name': f'staging-e2e-evidence-{self.SHA_OLD}-900-1',
                    'workflow_run': {'id': 900},
                }],
            },
        )
        result = m.select_latest_main_release(request, trigger_run=ci_new, current_run_id=921)
        self.assertEqual(result['eligible'], 'true')
        self.assertEqual(result['candidate_sha'], self.SHA_NEW)
        self.assertEqual(result['build_run_id'], '300')
        self.assertEqual(result['staged_sha'], self.SHA_OLD)

    def test_fresh_newer_ci_run_wins_when_older_ci_run_for_same_sha_expired(self):
        commits = [{'sha': self.SHA_NEW, 'parents': []}]
        ci_old_expired = self._ci_run(202, self.SHA_NEW)
        ci_new_fresh = self._ci_run(205, self.SHA_NEW, event='workflow_dispatch')
        request = self._make_request(
            commits=commits,
            ci_runs=[ci_old_expired, ci_new_fresh],
            releasable_run_ids={205},
            expired_run_ids={202},
        )
        result = m.select_latest_main_release(request, trigger_run=None, current_run_id=922)
        self.assertEqual(result['eligible'], 'true')
        self.assertEqual(result['candidate_sha'], self.SHA_NEW)
        self.assertEqual(result['build_run_id'], '205')


if __name__=='__main__':unittest.main()
