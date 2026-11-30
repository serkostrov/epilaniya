import importlib.util
from pathlib import Path
import unittest
import tempfile
import json
import subprocess
import sys
from unittest.mock import patch

path = Path(__file__).resolve().parents[2] / 'scripts/ci/graphify/impact.py'
spec = importlib.util.spec_from_file_location('impact', path)
impact = importlib.util.module_from_spec(spec)
spec.loader.exec_module(impact)


class SelectorTest(unittest.TestCase):
    def setUp(self):
        self.graph = {'nodes': [
            {'id': 'src', 'source_file': 'src/a.ts'},
            {'id': 'test', 'source_file': 'tests/a.test.ts'},
            {'id': 'other', 'source_file': 'tests/other.test.ts'},
        ], 'edges': [{'source': 'test', 'target': 'src', 'relation': 'dynamic_import'}]}
        self.tests = ['tests/a.test.ts', 'tests/other.test.ts']

    def test_reverse_dynamic_import_and_direct_test_change(self):
        self.assertEqual(impact.select(self.graph, ['src/a.ts', 'tests/other.test.ts'], self.tests), (self.tests, []))

    def test_unknown_and_deleted_paths_reported(self):
        self.assertEqual(impact.select(self.graph, ['missing.ts', 'deleted.ts'], self.tests), ([], ['deleted.ts', 'missing.ts']))

    def test_dangling_and_duplicate_nodes_are_untrusted(self):
        self.graph['edges'].append({'source': 'nope', 'target': 'src'})
        with self.assertRaises(ValueError):
            impact.select(self.graph, ['src/a.ts'], self.tests)
        self.graph['edges'].pop()
        self.graph['nodes'].append(self.graph['nodes'][0])
        with self.assertRaises(ValueError):
            impact.select(self.graph, ['src/a.ts'], self.tests)

    def test_inventory_includes_test_families(self):
        paths = ['tests/domain/a.test.mjs', 'frontend/e2e/role.spec.ts', 'tests/config/test_a.py', 'foo.ts']
        self.assertEqual(impact.inventory(dict.fromkeys(paths)), sorted(paths[:3]))

    def test_report_tracks_additions_deletions_and_uncovered_files(self):
        snapshot = {'tests/a.test.ts': {'mode': '100644', 'sha256': 'a'}}
        def fake_git(*args):
            if args[0] == 'rev-parse':
                return b'head\n'
            return b'M\0src/a.ts\0A\0new.ts\0D\0old.ts\0'
        with tempfile.TemporaryDirectory() as tmp, patch.object(impact, 'tracked_snapshot', return_value=snapshot), patch.object(impact, 'git', side_effect=fake_git):
            graph = Path(tmp) / 'graph.json'
            graph.write_text(json.dumps(self.graph))
            result = impact.report('base', 'head', graph, snapshot)
        self.assertEqual(result['requiredScope'], 'full')
        self.assertEqual(result['candidates'], ['tests/a.test.ts'])
        self.assertTrue(any('new.ts' in reason for reason in result['reasons']))
        self.assertTrue(any('old.ts' in reason for reason in result['reasons']))

    def test_corrupted_graph_is_rejected(self):
        snapshot = {'tests/a.test.ts': {'mode': '100644', 'sha256': 'a'}}
        with tempfile.TemporaryDirectory() as tmp, patch.object(impact, 'tracked_snapshot', return_value=snapshot), patch.object(impact, 'git', side_effect=lambda *args: b'head\n' if args[0] == 'rev-parse' else b''):
            graph = Path(tmp) / 'graph.json'
            graph.write_text('not json')
            with self.assertRaises(ValueError):
                impact.report('base', 'head', graph, snapshot)

    def test_real_graphify_finds_indirect_test(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / 'source'
            source.mkdir()
            (source / 'math.mjs').write_text('export function add(a, b) { return a + b; }\n')
            (source / 'middle.mjs').write_text("import { add } from './math.mjs';\nexport function calculate() { return add(1, 2); }\n")
            (source / 'math.test.mjs').write_text("import { calculate } from './middle.mjs';\ncalculate();\n")
            subprocess.run(['graphify', 'extract', str(source), '--out', str(root), '--code-only', '--no-cluster', '--max-workers', '1'], check=True)
            graph = json.loads((root / 'graphify-out/graph.json').read_text())
            candidates, missing = impact.select(graph, ['math.mjs'], ['math.test.mjs'])
        self.assertEqual(missing, [])
        self.assertEqual(candidates, ['math.test.mjs'])
        print('Indirect graph candidate: math.mjs -> middle.mjs -> math.test.mjs')

    def test_input_failure_emits_full_scope_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / 'report.json'
            argv = ['impact.py', '--base', 'base', '--head', 'head', '--output', str(output)]
            with patch.object(sys, 'argv', argv), patch.object(impact, 'tracked_snapshot', side_effect=ValueError('bad corpus')):
                impact.main()
            result = json.loads(output.read_text())
        self.assertEqual(result['requiredScope'], 'full')
        self.assertEqual(result['candidates'], [])
        self.assertIn('bad corpus', result['reasons'][0])
        self.assertNotIn('graphSha256', result)

    def test_changed_corpus_is_rejected(self):
        with patch.object(impact, 'tracked_snapshot', return_value={'new': {}}):
            with self.assertRaisesRegex(ValueError, 'changed during'):
                impact.report('base', 'head', Path('unused'), {})


if __name__ == '__main__':
    unittest.main()
