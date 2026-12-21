import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
type Step = { name?: string; if?: string; uses?: string; with?: Record<string, string>; run?: string; env?: Record<string, string> };
type Workflow = {
  on?: Record<string, unknown>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean | string };
  jobs: Record<string, { if: string; name?: string; 'runs-on'?: string; permissions?: Record<string, string>; needs: string[]; steps: Step[]; strategy: { matrix: { command?: string[]; shard?: number[]; include: { target: string; runner?: string }[] } } }>;
};
const ci = Bun.YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as Workflow;
const linuxTests = Bun.YAML.parse(readFileSync('.github/workflows/linux-tests.yml', 'utf8')) as Workflow;
const mirror = Bun.YAML.parse(readFileSync('.github/workflows/staging-renderer-ecr.yml', 'utf8')) as Workflow;
function allowed(job: string, event: string, ref: string, proof = false, actor = '97764360', repo = '1183905474') {
  // Evaluate the checked workflow's actual guard for representative requests.
  return Boolean(new Function('github', 'inputs', 'needs', 'startsWith', `return (${ci.jobs[job].if.replaceAll('needs.release-scope', 'needs["release-scope"]')});`)(
    { event_name: event, ref, repository_id: repo, actor_id: actor }, { proof_publication: proof },
    { 'release-scope': { outputs: { release_required: 'true' } } }, (value: string, prefix: string) => value.startsWith(prefix)));
}
test('proof publication builds all three images but can never dispatch ordinary staging', () => {
  for (const job of ['docker-build-push', 'release-manifest']) {
    expect(allowed(job, 'push', 'refs/heads/main')).toBe(true);
    expect(allowed(job, 'workflow_dispatch', 'refs/heads/main')).toBe(true);
    expect(allowed(job, 'workflow_dispatch', 'refs/heads/proof/staging-render-one', true)).toBe(true);
    for (const [event, ref, proof, actor, repo] of [
      ['workflow_dispatch', 'refs/heads/main', true, '97764360', '1183905474'],
      ['pull_request', 'refs/heads/proof/staging-render-one', true, '97764360', '1183905474'],
      ['workflow_dispatch', 'refs/heads/feature/other', true, '97764360', '1183905474'],
      ['workflow_dispatch', 'refs/heads/proof/staging-render-one', true, 'other', '1183905474'],
      ['workflow_dispatch', 'refs/heads/proof/staging-render-one', true, '97764360', 'other'],
    ] as const) expect(allowed(job, event, ref, proof, actor, repo)).toBe(false);
  }
  expect(ci.jobs['trigger-deploy']).toBeUndefined();
  expect(ci.jobs['docker-build-push'].strategy.matrix.include.map((x) => x.target).sort()).toEqual(['api', 'render-worker', 'web']);
  const matrixByTarget = Object.fromEntries(ci.jobs['docker-build-push'].strategy.matrix.include.map((x) => [x.target, x]));
  expect(matrixByTarget.api.runner).toBe('ubuntu-24.04-arm');
  expect(matrixByTarget.web.runner).toBe('ubuntu-24.04-arm');
  expect(matrixByTarget['render-worker'].runner).toBe('ubuntu-latest');
  expect(ci.jobs['docker-build-push']['runs-on']).toContain('inputs.proof_publication');
  expect(ci.jobs['docker-build-push'].permissions?.['id-token']).toBe('write');
  const awsOidcStep = ci.jobs['docker-build-push'].steps.find((x) => x.name === 'Configure AWS OIDC credentials for compute ECR publish')!;
  expect(awsOidcStep.if).toContain('!inputs.proof_publication');
  expect(awsOidcStep.if).toContain("github.ref == 'refs/heads/main'");
  expect(awsOidcStep.with?.['role-to-assume']).toBe('arn:aws:iam::978355607658:role/house/compute/staging/publish/HouseComputeStagingImagePublisher');
  expect(ci.jobs['release-manifest'].needs).toEqual(['check', 'docker-build-push']);
  const build = ci.jobs['docker-build-push'].steps.find((x) => x.name === 'Build and push ${{ matrix.target }}')!;
  expect(build.run!).toContain('if [ "$PROOF_PUBLICATION" != true ]; then\n            docker push'.replaceAll('            ', '  '));
  expect(build.env!.POSTHOG_PERSONAL_API_KEY).toContain('!inputs.proof_publication');
});
test('workflow shell scripts parse and mirror verifies proof commit independently before credentials', () => {
  for (const workflow of [ci, linuxTests, mirror]) for (const job of Object.values(workflow.jobs)) for (const step of job.steps ?? []) {
    if (step.run) expect(spawnSync('bash', ['-n'], { input: step.run.replace(/\$\{\{[\s\S]*?\}\}/g, 'VALUE'), encoding: 'utf8' }).status).toBe(0);
  }
  const steps = mirror.jobs.mirror.steps;
  const verify = steps.findIndex((s) => s.name === 'Verify source run before downloading release evidence');
  const auth = steps.findIndex((s) => s.name === "Authenticate only to this repository's existing GHCR package");
  expect(steps[verify].run!).toContain('staging-proof-source.py --run-metadata source-run.json');
  expect(verify).toBeLessThan(auth);
});
test('proof web packaging removes unuploaded maps and preserves chunks and the release assertion', () => {
  const root = mkdtempSync(join(tmpdir(), 'proof-web-packaging-'));
  try {
    const output = join(root, 'Dockerfile');
    const source = readFileSync('Dockerfile.web', 'utf8');
    const assertion = `RUN test -z "$(find .next/static -name '*.map' -print -quit)"`;
    const cleanup = `RUN find .next/static -type f -name '*.map' -delete\n`;
    const generate = (input: string) => spawnSync('python3', ['scripts/staging-proof-web-dockerfile.py', '--source', input, '--output', output], { encoding: 'utf8' });
    expect(generate('Dockerfile.web').status).toBe(0);
    const derived = readFileSync(output, 'utf8');
    expect(derived).toBe(source.replace(assertion, cleanup + assertion));
    mkdirSync(join(root, '.next/static/chunks'), { recursive: true });
    writeFileSync(join(root, '.next/static/chunks/page.js'), 'chunk');
    writeFileSync(join(root, '.next/static/chunks/page.js.map'), 'private map');
    const commands = derived.slice(derived.indexOf(cleanup), derived.indexOf(assertion) + assertion.length)
      .split('\n').map(line => line.replace(/^RUN /, '')).join('\n');
    expect(spawnSync('sh', ['-ec', commands], { cwd: root }).status).toBe(0);
    expect(readFileSync(join(root, '.next/static/chunks/page.js'), 'utf8')).toBe('chunk');
    const invalid = join(root, 'invalid');
    for (const content of [source.replace(assertion, ''), source + '\n' + assertion]) {
      writeFileSync(invalid, content); expect(generate(invalid).status).not.toBe(0);
    }
    const build = ci.jobs['docker-build-push'].steps.find(step => step.name === 'Build and push ${{ matrix.target }}')!.run!;
    expect(build).toContain('if [ "$PROOF_PUBLICATION" = true ] && [ "${{ matrix.target }}" = web ]; then');
    expect(build).toContain('docker buildx build --load -f "$dockerfile"');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('actual release-scope command excludes only the policy test, while policy edits still require release', () => {
  const root = mkdtempSync(join(tmpdir(), 'proof-release-scope-'));
  const run = (command: string, args: string[], env = process.env) => {
    const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8' });
    expect(result.status).toBe(0); return result.stdout.trim();
  };
  try {
    run('git', ['init', '--quiet']);
    mkdirSync(join(root, 'deployment'), { recursive: true });
    mkdirSync(join(root, 'packages/engine/src/__tests__'), { recursive: true });
    mkdirSync(join(root, 'packages/mcp-apps/src'), { recursive: true });
    const testFile = join(root, 'packages/engine/src/__tests__/render-execution-config.test.ts');
    const policyFile = join(root, 'deployment/render-execution.json');
    const mcpAppsFile = join(root, 'packages/mcp-apps/src/index.ts');
    writeFileSync(testFile, 'first'); writeFileSync(policyFile, 'local'); writeFileSync(mcpAppsFile, 'v1');
    const commit = () => { run('git', ['add', '.']); run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'fixture']); return run('git', ['rev-parse', 'HEAD']); };
    let base = commit();
    const scope = ci.jobs['release-scope'].steps.find(s => s.name === 'Detect release image input changes')!.run!;
    for (const [file, content, expected] of [[testFile, 'second', 'false'], [policyFile, 'remote', 'true'], [mcpAppsFile, 'v2', 'true']] as const) {
      writeFileSync(file, content); const head = commit(); const output = join(root, 'output');
      writeFileSync(output, ''); run('bash', ['-c', scope], { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_SHA: head, BASE_SHA: base, PROOF_PUBLICATION: 'false', GITHUB_OUTPUT: output });
      expect(readFileSync(output, 'utf8').trim()).toBe(`release_required=${expected}`); base = head;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ordinary staging activates only after successful source CI and verified mirror', () => {
  const release = Bun.YAML.parse(readFileSync('.github/workflows/staging-release.yml', 'utf8'));
  const approval = Bun.YAML.parse(readFileSync('.github/workflows/aws-production-approval.yml', 'utf8'));
  expect(release.on.workflow_run).toEqual({ workflows: ['CI'], types: ['completed'], branches: ['main'] });
  expect(release.on.workflow_dispatch).toEqual({
    inputs: {
      force_redeploy: {
        description: expect.any(String),
        type: 'boolean',
        default: false,
      },
    },
  });
  for (const job of Object.values(release.jobs) as Array<{ steps?: Step[] }>) {
    for (const step of job.steps ?? []) {
      if (step.run) expect(spawnSync('bash', ['-n'], { input: step.run.replace(/\$\{\{[\s\S]*?\}\}/g, 'VALUE'), encoding: 'utf8' }).status).toBe(0);
    }
  }
  const guard = release.jobs.release.if;
  const source = { conclusion: 'success', head_branch: 'main', head_repository: { id: 1183905474 } };
  const allowedRelease = (
    workflowRun: typeof source,
    repo = '1183905474',
    eventName = 'workflow_run',
    ref = 'refs/heads/main',
  ) => Boolean(new Function('github', `return (${guard});`)({
    repository_id: repo, repository_owner_id: '97764360', ref, event_name: eventName, event: { workflow_run: workflowRun },
  }));
  expect(allowedRelease(source)).toBe(true);
  expect(allowedRelease(source, '1183905474', 'workflow_dispatch', 'refs/heads/main')).toBe(true);
  expect(allowedRelease(source, '1183905474', 'workflow_dispatch', 'refs/heads/feature')).toBe(false);
  expect(allowedRelease(source, 'fork', 'workflow_dispatch', 'refs/heads/main')).toBe(false);
  expect(allowedRelease({ ...source, conclusion: 'failure' })).toBe(false);
  expect(allowedRelease({ ...source, head_branch: 'proof/staging-render-one' })).toBe(false);
  expect(allowedRelease({ ...source, head_repository: { id: 1 } })).toBe(false);
  expect(allowedRelease(source, 'fork')).toBe(false);
  expect(release.jobs.mirror.needs).toBe('release');
  expect(release.jobs['trigger-deploy'].needs).toEqual(['release', 'mirror', 'batch-admit']);
  expect(release.jobs['batch-admit'].needs).toEqual(['release', 'mirror']);
  const batchApp = release.jobs['batch-admit'].steps.find((step: Step) => step.name === 'Generate infra-only workflow token');
  const hostApp = release.jobs['trigger-deploy'].steps.find((step: Step) => step.name === 'Generate GitHub App token');
  expect(batchApp.with['client-id']).toBe('${{ vars.HOUSE_RENDER_APP_CLIENT_ID }}');
  expect(batchApp.with['private-key']).toBe('${{ secrets.HOUSE_RENDER_APP_PRIVATE_KEY }}');
  expect(batchApp.with['permission-actions']).toBe('write');
  expect(batchApp.with['permission-contents']).toBe('read');
  expect(hostApp.with['client-id']).toBe('${{ vars.GH_APP_CLIENT_ID }}');
  const deploymentGuard = release.jobs['trigger-deploy'].if.replaceAll('needs.batch-admit', 'needs["batch-admit"]');
  const canDeploy = (
    batch: boolean,
    admission: string,
    mirror = 'success',
    cancelled = false,
    eligible = 'true',
    target = 'linode',
  ) =>
    Boolean(new Function('needs', 'always', 'cancelled', 'vars', `return (${deploymentGuard});`)(
      { release: { outputs: { eligible, batch_required: String(batch) } }, mirror: { result: mirror }, 'batch-admit': { result: admission } },
      () => true, () => cancelled, { HOUSE_STAGING_DEPLOY_TARGET: target }));
  expect(canDeploy(false, 'skipped')).toBe(true);
  expect(canDeploy(true, 'success')).toBe(true);
  expect(canDeploy(true, 'skipped')).toBe(false);
  expect(canDeploy(true, 'failure')).toBe(false);
  expect(canDeploy(false, 'failure')).toBe(false);
  expect(canDeploy(true, 'success', 'failure')).toBe(false);
  expect(canDeploy(true, 'success', 'success', true)).toBe(false);
  expect(canDeploy(true, 'success', 'success', false, 'false')).toBe(false);
  expect(canDeploy(true, 'success', 'success', false, 'true', 'aws')).toBe(false);
  expect(release.jobs.mirror.uses).toBe('./.github/workflows/staging-renderer-ecr.yml');
  expect(release.jobs.mirror.permissions['id-token']).toBe('write');
  const trigger = release.jobs['trigger-deploy'].steps.find((step: Step) => step.name === 'Trigger staging only after mirror admission succeeds').with.script;
  expect(trigger).toContain('build_run_id: process.env.BUILD_RUN_ID');
  expect(trigger).toContain('build_run_attempt: process.env.BUILD_RUN_ATTEMPT');
  expect(trigger).toContain('worker_mirror_receipt_digest: process.env.WORKER_MIRROR_RECEIPT_DIGEST');
  expect(trigger).toContain('batch_admission_receipt_digest: process.env.BATCH_ADMISSION_RECEIPT_DIGEST');
  expect(JSON.stringify(release.jobs['trigger-deploy'].env)).not.toContain('github.run_id');
  expect(JSON.stringify(release.jobs.release.steps)).not.toContain('workflow_run.head_sha');
  const awsDeployStep = release.jobs['aws-staging-deploy'].steps.find((step: Step) => step.name === 'Deploy AWS staging and verify immutable staging receipt');
  expect(awsDeployStep.env.API_DIGEST).toBe('${{ needs.release.outputs.api_digest }}');
  expect(awsDeployStep.env.API_LAMBDA_DIGEST).toBe('${{ needs.release.outputs.api_lambda_digest }}');
  expect(awsDeployStep.env.WEB_LAMBDA_DIGEST).toBe('${{ needs.release.outputs.web_digest }}');
  expect(approval['run-name']).toContain('github.event.client_payload.candidate_label');
  expect(approval.jobs.validate.env.CANDIDATE_SHA).toBe('${{ github.event.client_payload.candidate_sha }}');
  expect(approval.jobs['approve-and-promote'].env.CANDIDATE_SHA).toBe('${{ github.event.client_payload.candidate_sha }}');
  expect(ci.jobs['trigger-deploy']).toBeUndefined();
});

test('reusable publication receipts are attempt bound and preserve main-only AWS scope', () => {
  const workflow = Bun.YAML.parse(readFileSync('.github/workflows/staging-renderer-ecr.yml', 'utf8'));
  expect(workflow.on.workflow_call.inputs.source_run_attempt.type).toBe('string');
  expect(workflow.jobs.mirror.if).toContain("github.ref == 'refs/heads/main'");
  const aws = workflow.jobs.mirror.steps.find((step: Step) => step.name === 'Assume the dedicated publisher only for an approved copy');
  expect(JSON.stringify(aws)).toContain('HouseRenderStagingWorkerImagePublisher');
  const receipt = workflow.jobs.mirror.steps.find((step: Step) => step.name === 'Upload attempt-bound worker publication evidence');
  expect(receipt.with.name).toBe('staging-worker-publication-${{ github.run_id }}-${{ github.run_attempt }}');
  expect(receipt.with.path).toBe('mirror-receipt.json');
});

test('CI consolidates fast static checks and moves heavy Linux test suites to manual dispatch', () => {
  expect(ci.concurrency?.['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}");
  const checkRuns = ci.jobs.check.steps.map((step) => step.run).filter(Boolean);
  expect(checkRuns).toContain('bun run test:classification');
  expect(checkRuns).toContain('bun run typecheck');
  expect(checkRuns).toContain('bun run mcp:schemas:check');
  expect(checkRuns).toContain('bun run lint');
  for (const removed of [
    'release-guards',
    'static-checks',
    'provider-free',
    'provider-free-shards',
    'api-postgres',
    'api-postgres-shards',
    'api-pr-build',
    'web-pr-build',
    'render-worker-pr-build',
  ]) {
    expect(ci.jobs[removed]).toBeUndefined();
  }

  expect(Object.keys(linuxTests.on ?? {})).toEqual(['workflow_dispatch']);
  const shards = linuxTests.jobs['provider-free-shards'];
  expect(shards.strategy.matrix.shard).toEqual([1, 2, 3]);
  expect(shards.steps.at(-1)!.run).toBe('bun run test:provider-free --shard=${{ matrix.shard }}/3');
  const gate = linuxTests.jobs['provider-free'];
  expect(gate.name).toBe('Provider-free tests');
  expect([gate.needs].flat()).toEqual(['provider-free-shards']);
  expect(gate.if).toBe('${{ always() && inputs.provider_free }}');
  for (const result of ['success', 'failure', 'cancelled', 'skipped', '']) {
    const script = gate.steps[0].run!.replace('${{ needs.provider-free-shards.result }}', result);
    expect(spawnSync('bash', ['-e', '-c', script]).status).toBe(result === 'success' ? 0 : 1);
  }
});
