import importlib.util
import base64
import hashlib
import io
import sys
from contextlib import redirect_stdout, redirect_stderr
import subprocess
from unittest.mock import patch
from argparse import Namespace
from pathlib import Path
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

spec = importlib.util.spec_from_file_location('intake', Path(__file__).resolve().parents[2] / 'scripts/ci/repair/intake.py')
intake = importlib.util.module_from_spec(spec)
spec.loader.exec_module(intake)

SHA = 'a' * 40
BASE = 'b' * 40
MERGE = 'e' * 40
REPO = intake.REPO


def args(**changes):
    value = dict(sha=SHA, signature='assertion:scope', repair_id='repair-1', classification='confirmed-product',
                 reproduced=True, path=['frontend/src/a.ts'], run=101, attempt=1, job=201, step=4)
    value.update(changes)
    return Namespace(**value)


def fixtures():
    return {
        'attempts/1': {'repository': {'full_name': REPO}, 'event': 'pull_request', 'status': 'completed',
                       'conclusion': 'failure', 'run_attempt': 1, 'head_sha': SHA,
                       'id': 101, 'path': '.github/workflows/release.yml', 'pull_requests': [{'number': 42}]},
        'pulls/42': {'state': 'open', 'head': {'sha': SHA, 'ref': 'feature-x', 'repo': {'full_name': REPO}},
                     'base': {'ref': 'main', 'sha': BASE}},
        'branches/main': {'commit': {'sha': BASE}},
        'git/commits/' + MERGE: {'parents': [{'sha': BASE}, {'sha': SHA}]},
        'git/commits/' + SHA: {'tree': {'sha': 'd' * 40}},
        'git/trees/' + ('d' * 40) + '?recursive=1': {'truncated': False, 'tree': [{'path': 'frontend/src/a.ts', 'type': 'blob', 'mode': '100644'}]},
        'jobs?per_page=100': {'total_count': 1, 'jobs': [{'id': 201, 'name': 'build', 'status': 'completed',
                             'conclusion': 'failure', 'steps': [{'number': 4, 'conclusion': 'failure'}]}]},
    }


def getter(data):
    def get(path):
        for suffix, value in data.items():
            if path.endswith(suffix):
                return value
        raise AssertionError(path)
    return get


def verified(a, data):
    return intake.verify(a, getter(data), lambda run, job, pr, get: MERGE)


class IntakeTest(unittest.TestCase):
    def test_confirmed_failure_generates_operator_only_handoff(self):
        evidence = verified(args(), fixtures())
        with tempfile.TemporaryDirectory() as tmp:
            fingerprint, attempt, initial_sha = intake.reserve(Path(tmp) / 'ledger.db', evidence, 'campaign-1')
        result = intake.handoff(evidence, fingerprint, attempt, initial_sha)
        self.assertEqual(result['attempt'], 1)
        self.assertEqual(result['createThread']['model'], 'gpt-6.1-terra')
        self.assertEqual(result['createThread']['thinking'], 'high')
        self.assertEqual(result['dispatch'], 'operator-only; not sent')
        self.assertIn(SHA, result['createThread']['prompt'])

    def test_repeated_request_is_idempotent_and_limit_crosses_job_ids(self):
        evidence = verified(args(), fixtures())
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'ledger.db'
            first = intake.reserve(path, evidence, 'campaign-1')
            self.assertEqual(intake.reserve(path, evidence, 'campaign-1'), first)
            second = {**evidence, 'repairId': 'repair-2', 'job': 202, 'runAttempt': 2}
            with self.assertRaisesRegex(ValueError, 'terminal receipt'):
                intake.reserve(path, second, 'campaign-1', True)
            intake.reconcile(path, 'repair-1', 'thread-1', 'failed', 99)
            with self.assertRaisesRegex(ValueError, 'same-failure'):
                intake.reserve(path, second, 'campaign-1')
            second['sha'] = 'f' * 40
            self.assertEqual(intake.reserve(path, second, 'campaign-1', True)[1], 2)
            intake.reconcile(path, 'repair-2', 'thread-2', 'failed', None)
            with self.assertRaisesRegex(ValueError, 'limit'):
                intake.reserve(path, {**evidence, 'repairId': 'repair-3', 'job': 203}, 'campaign-1', True)
            with self.assertRaisesRegex(ValueError, 'identity or failure changed'):
                intake.reserve(path, {**evidence, 'signature': 'other'}, 'campaign-1')

    def test_concurrent_requests_reserve_one_attempt(self):
        evidence = verified(args(), fixtures())
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'ledger.db'
            with ThreadPoolExecutor(max_workers=4) as pool:
                results = list(pool.map(lambda _: intake.reserve(path, evidence, 'campaign-1'), range(4)))
            self.assertTrue(all(r == results[0] for r in results))

    def test_refuses_stale_head_and_base(self):
        for change in ('head', 'base'):
            data = fixtures()
            data['pulls/42'][change]['sha'] = 'c' * 40
            with self.assertRaises(ValueError):
                verified(args(), data)

    def test_refuses_successful_unfinished_unknown_or_unreproduced(self):
        for change in ('success', 'in_progress'):
            data = fixtures()
            data['attempts/1']['conclusion'] = change
            with self.assertRaises(ValueError):
                verified(args(), data)
        data = fixtures()
        data['attempts/1']['path'] = '.github/workflows/promote-frontend.yml'
        with self.assertRaises(ValueError):
            verified(args(), data)
        with self.assertRaises(ValueError):
            verified(args(reproduced=False), fixtures())

    def test_refuses_fork_bad_step_paths_and_untrusted_text(self):
        data = fixtures()
        data['pulls/42']['head']['repo']['full_name'] = 'other/project'
        with self.assertRaises(ValueError):
            verified(args(), data)
        for value in ('frontend/../secrets', '/tmp/a', 'scripts/deploy/a', 'frontend/a\nsecret'):
            with self.assertRaises(ValueError):
                verified(args(path=[value]), fixtures())
        with self.assertRaises(ValueError):
            verified(args(path=['frontend/src/not-tracked.ts']), fixtures())
        data = fixtures()
        data['git/trees/' + ('d' * 40) + '?recursive=1']['truncated'] = True
        with self.assertRaises(ValueError):
            verified(args(), data)
        with self.assertRaises(ValueError):
            verified(args(step=5), fixtures())
        with self.assertRaises(ValueError):
            verified(args(signature='https://example.com/token'), fixtures())

    def test_tested_merge_requires_valid_provenance_and_matching_parents(self):
        data = fixtures()
        with self.assertRaisesRegex(ValueError, 'job is not tied'):
            intake.verify(args(), getter(data))
        data['git/commits/' + MERGE]['parents'][1]['sha'] = 'c' * 40
        with self.assertRaisesRegex(ValueError, 'tested merge'):
            verified(args(), data)

    def test_checkout_receipt_and_spoofing(self):
        prefix = 'build\tUNKNOWN STEP\t2026-11-03T02:00:00Z '
        checkout = (prefix + '##[group]Run ' + intake.CHECKOUT_ACTION + '\n' +
                    prefix + '  ref: ' + MERGE + '\n' +
                    prefix + '[command]/usr/bin/git log -1 --format=%H\n' + prefix + MERGE + '\n' +
                    prefix + '##[group]Run test "$(git rev-parse HEAD)" = "$GITHUB_SHA"\n')
        content = b'trusted workflow'
        data = { 'contents/.github/workflows/release.yml?ref=' + sha:
                 {'encoding': 'base64', 'content': base64.b64encode(content).decode()}
                 for sha in (SHA, BASE, MERGE) }
        job = {'id': 201, 'name': 'build', 'run_id': 101, 'run_attempt': 1, 'head_sha': SHA,
               'steps': [{'number': 2, 'name': 'Checkout the event commit', 'status': 'completed', 'conclusion': 'success'},
                         {'number': 3, 'name': 'Verify checkout commit', 'status': 'completed', 'conclusion': 'success'}]}
        run = {'id': 101, 'run_attempt': 1, 'head_sha': SHA, 'path': '.github/workflows/release.yml'}
        pr = {'base': {'sha': BASE}, 'head': {'sha': SHA}, 'merge_commit_sha': MERGE}
        with patch.object(intake, 'RELEASE_HASH', hashlib.sha256(content).hexdigest()):
            call = lambda text: intake.trusted_tested_sha(run, job, pr, getter(data), lambda *args: text)
            self.assertEqual(call(checkout), MERGE)
            for altered in (checkout.replace(intake.CHECKOUT_ACTION, 'actions/checkout@bad'),
                            checkout.replace('  ref: ' + MERGE, '  ref: ' + SHA),
                            checkout.replace('##[group]Run test ', '##[group]Run spoof '),
                            checkout.replace('  ref: ' + MERGE, '  ref: ' + MERGE + '\n' + prefix + '  ref: ' + MERGE),
                            ''):
                with self.assertRaises(ValueError):
                    call(altered)
            changed = dict(data)
            changed['contents/.github/workflows/release.yml?ref=' + SHA] = {'encoding': 'base64', 'content': base64.b64encode(b'changed').decode()}
            with self.assertRaisesRegex(ValueError, 'workflow changed'):
                intake.trusted_tested_sha(run, job, pr, getter(changed), lambda *args: checkout)
            with self.assertRaisesRegex(ValueError, 'merge ref changed'):
                intake.trusted_tested_sha(run, job, {**pr, 'merge_commit_sha': SHA}, getter(data), lambda *args: checkout)
            for error in (TimeoutError(), subprocess.CalledProcessError(1, 'gh')):
                with self.assertRaises(type(error)):
                    intake.trusted_tested_sha(run, job, pr, getter(data), lambda *args: (_ for _ in ()).throw(error))
            for changed_job in ({**job, 'run_attempt': 2}, {**job, 'head_sha': MERGE},
                                {**job, 'steps': job['steps'][:1]}):
                with self.assertRaises(ValueError):
                    intake.trusted_tested_sha(run, changed_job, pr, getter(data), lambda *args: checkout)

    def test_dry_run_verifies_without_opening_or_changing_ledger(self):
        evidence = verified(args(), fixtures())
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / 'ledger.db'
            ledger.write_bytes(b'unchanged')
            argv = ['intake.py', '--dry-run', '--run', '101', '--attempt', '1', '--job', '201', '--step', '4',
                    '--sha', SHA, '--signature', 'assertion:scope', '--repair-id', 'repair-1',
                    '--classification', 'confirmed-product', '--reproduced', '--path', 'frontend/src/a.ts',
                    '--ledger', str(ledger)]
            with patch.object(sys, 'argv', argv), patch.object(intake, 'verify', return_value=evidence), \
                 patch.object(intake, 'open_ledger', side_effect=AssertionError('ledger opened')), redirect_stdout(io.StringIO()) as output:
                self.assertEqual(intake.main(), 0)
            self.assertEqual(ledger.read_bytes(), b'unchanged')
            self.assertIn('verification-only', output.getvalue())
            ledger.unlink()
            with patch.object(sys, 'argv', argv), patch.object(intake, 'verify', side_effect=ValueError('untrusted')), \
                 patch.object(intake, 'open_ledger', side_effect=AssertionError('ledger opened')), redirect_stderr(io.StringIO()):
                self.assertEqual(intake.main(), 1)
            self.assertFalse(ledger.exists())

    def test_campaign_cannot_be_restarted_or_consume_repair_pr(self):
        evidence = verified(args(), fixtures())
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'ledger.db'
            intake.reserve(path, evidence, 'campaign-1')
            with self.assertRaisesRegex(ValueError, 'another campaign'):
                intake.reserve(path, {**evidence, 'repairId': 'repair-2', 'sha': 'f' * 40}, 'campaign-2')
            intake.reconcile(path, 'repair-1', 'thread-1', 'failed', 99)
            with self.assertRaisesRegex(ValueError, 'repair PR'):
                intake.reserve(path, {**evidence, 'pr': 99, 'repairId': 'repair-3'}, 'campaign-3')

    def test_refuses_symlink_ledger(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'link'
            path.symlink_to(Path(tmp) / 'target')
            with self.assertRaises(ValueError):
                intake.reserve(path, verified(args(), fixtures()), 'campaign-1')


if __name__ == '__main__':
    unittest.main()
