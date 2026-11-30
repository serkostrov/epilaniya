#!/usr/bin/env python3
"""Package the root-only Next standalone output without environment files.

The caller must build with output='standalone', tracing root=frontend and
distDir='.next-build'. The archive preserves that distDir; it is not '.next'.
No source checkout, runtime configuration or backend is copied into the bundle.
"""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tarfile

FORMAT = 'epilaniya-frontend-release-v1'
MAX_FILES = 100000
MAX_BYTES = 2 * 1024**3


class BundleError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise BundleError(message)


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def safe_name(name, project_path=True):
    parts = PurePosixPath(name).parts
    require(name and not name.startswith('/') and '\\' not in name and
            all(ord(char) >= 32 and ord(char) != 127 for char in name) and
            all(part not in ('.', '..', '') for part in name.split('/')),
            'Unsafe archive path')
    for part in parts:
        lower = part.lower()
        require(not (lower.startswith('.env') or lower.endswith(('.env', '.pem', '.key')) or
                     lower in ('.runtime', '.git', 'id_rsa', 'id_ed25519', 'credentials.json')),
                'Environment or private runtime file is forbidden')
    # Project-owned data/config must never be traced into a frontend release.
    # Dependency packages may themselves contain directories named config/data.
    if project_path and 'node_modules' not in parts and '.next-build' not in parts:
        require(not {part.lower() for part in parts}.intersection(
                    {'config', 'generated', 'registry', 'data', 'backups'}),
                'Project configuration or data is forbidden')


def collect(source, destination, allowed, files, ancestors=()):
    """Dereference links only inside explicitly approved build/dependency roots."""
    safe_name(destination)
    try:
        resolved = source.resolve(strict=True)
    except (OSError, RuntimeError) as error:
        raise BundleError('Broken or cyclic source link') from error
    require(any(resolved == root or root in resolved.parents for root in allowed),
            'Source link escapes build/dependency roots')
    # Also reject an innocently named link to an environment/key file.
    safe_name(resolved.name, project_path=False)
    info = resolved.stat()
    identity = (info.st_dev, info.st_ino)
    if stat.S_ISDIR(info.st_mode):
        require(identity not in ancestors, 'Cyclic source directory')
        for child in sorted(resolved.iterdir(), key=lambda path: path.name):
            collect(child, destination + '/' + child.name, allowed, files, ancestors + (identity,))
    else:
        require(stat.S_ISREG(info.st_mode), 'Special source file is forbidden')
        require(destination not in files, 'Duplicate archive file')
        require(len(files) < MAX_FILES, 'Too many bundle files')
        files[destination] = (resolved, 0o755 if info.st_mode & 0o111 else 0o644)


def build_bundle(root, output, commit, tree, node_version='v24.19.0'):
    root = Path(root).resolve(strict=True)
    output = Path(output)
    require(re.fullmatch('[0-9a-f]{40}', commit or '') is not None, 'Invalid commit')
    require(re.fullmatch('[0-9a-f]{40}', tree or '') is not None, 'Invalid tree')
    require(node_version == 'v24.19.0', 'Expected Node v24.19.0')
    frontend = root / 'frontend'
    build = frontend / '.next-build'
    standalone = build / 'standalone'
    require(standalone.is_dir() and not standalone.is_symlink(), 'Standalone output missing')
    required = json.loads((build / 'required-server-files.json').read_text())
    require(required.get('config', {}).get('distDir') in ('.next-build', './.next-build'),
            'Expected distDir .next-build')
    require(required.get('config', {}).get('output') == 'standalone', 'Expected standalone output')
    require((standalone / 'server.js').is_file() and not (standalone / 'server.js').is_symlink(),
            'Root standalone/server.js missing; nested monorepo layout is unsupported')
    require((standalone / '.next-build' / 'BUILD_ID').is_file(), 'Standalone BUILD_ID missing')
    build_id = (build / 'BUILD_ID').read_text().strip()
    require(re.fullmatch('[A-Za-z0-9_-]{1,200}', build_id) is not None, 'Invalid BUILD_ID')
    require((standalone / '.next-build' / 'BUILD_ID').read_text().strip() == build_id,
            'Standalone BUILD_ID mismatch')
    allowed = tuple(path.resolve(strict=True) for path in
                    (build, frontend / 'node_modules', root / 'node_modules') if path.exists())
    files = {}
    for child in sorted(standalone.iterdir(), key=lambda path: path.name):
        collect(child, child.name, allowed, files)
    require((build / 'static').is_dir(), 'Static build output missing')
    collect(build / 'static', '.next-build/static', allowed, files)
    public = frontend / 'public'
    if public.exists():
        require(public.is_dir() and not public.is_symlink(), 'Invalid public directory')
        collect(public, 'public', (public.resolve(strict=True),), files)
    require('BUILD_ID' not in files and 'manifest.json' not in files, 'Reserved bundle filename')
    files['BUILD_ID'] = (build / 'BUILD_ID', 0o644)
    manifest_files = {}
    total = 0
    for name, (path, mode) in sorted(files.items()):
        size = path.stat().st_size
        total += size
        require(total <= MAX_BYTES, 'Bundle exceeds unpacked size limit')
        manifest_files[name] = {'sha256': digest(path), 'size': size, 'mode': mode}
    manifest = {
        'format': FORMAT, 'commit': commit, 'tree': tree, 'buildId': build_id,
        'serverPath': 'server.js', 'distDir': '.next-build', 'nodeVersion': node_version,
        'frontendLockSha256': digest(frontend / 'package-lock.json'),
        'rootLockSha256': digest(root / 'package-lock.json'), 'files': manifest_files,
    }
    manifest_bytes = (json.dumps(manifest, sort_keys=True, separators=(',', ':')) + '\n').encode()
    # Exclusive creation avoids overwriting a previously verified artifact.
    try:
        with output.open('xb') as raw:
            with gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode='w|', format=tarfile.USTAR_FORMAT) as archive:
                    for name, (path, mode) in sorted(files.items()):
                        metadata = manifest_files[name]
                        with path.open('rb') as source:
                            before = os.fstat(source.fileno())
                            entry = tarfile.TarInfo(name)
                            entry.mode = mode
                            entry.size = metadata['size']
                            archive.addfile(entry, source)
                            after = os.fstat(source.fileno())
                        require((before.st_size, before.st_mtime_ns, before.st_ctime_ns) ==
                                (after.st_size, after.st_mtime_ns, after.st_ctime_ns) and
                                digest(path) == metadata['sha256'], 'Source changed during packaging')
                    entry = tarfile.TarInfo('manifest.json')
                    entry.mode = 0o644
                    entry.size = len(manifest_bytes)
                    archive.addfile(entry, io.BytesIO(manifest_bytes))
    except BaseException:
        # Only remove a partial output created by this call, never an existing file.
        if 'raw' in locals():
            output.unlink(missing_ok=True)
        raise
    return {'commit': commit, 'sha256': digest(output), 'size': output.stat().st_size,
            'buildId': build_id}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path.cwd())
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--node-version', required=True)
    args = parser.parse_args()
    def git(ref):
        return subprocess.check_output(['git', 'rev-parse', ref], cwd=args.root, text=True).strip()
    print(json.dumps(build_bundle(args.root, args.output, git('HEAD'), git('HEAD^{tree}'),
                                  args.node_version), sort_keys=True))


if __name__ == '__main__':
    main()
