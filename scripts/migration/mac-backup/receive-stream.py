#!/usr/bin/env python3
"""Receive only the two fixed framed capture streams into a new private directory."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import struct
import tempfile

START_FREE = 6 * 1024**3
DURING_FREE = 4 * 1024**3
MAX_FRAME = 1024 * 1024
FILES = ('database.dump', 'runtime-private.tar.gz')


def exact_read(stream, length):
    result = bytearray()
    while len(result) < length:
        part = stream.read(length - len(result))
        if not part:
            raise ValueError('TRUNCATED_FRAME')
        result.extend(part)
    return bytes(result)


def receive(stream, directory):
    root = Path(directory)
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('PRIVATE_DIRECTORY_REQUIRED')
    if shutil.disk_usage(root).free < START_FREE:
        raise ValueError('DISK_START_GUARD')
    result = Path(tempfile.mkdtemp(prefix='capture-', dir=root))
    try:
        def frame():
            kind = exact_read(stream, 1)
            size = struct.unpack('>I', exact_read(stream, 4))[0]
            if size > MAX_FRAME:
                raise ValueError('FRAME_TOO_LARGE')
            return kind, exact_read(stream, size)
        kind, payload = frame()
        if kind != b'H':
            raise ValueError('CAPTURE_HEADER_REQUIRED')
        header = json.loads(payload)
        if set(header) != {'captureId', 'nonce'} or any(not isinstance(value, str) or len(value) != 32 or any(c not in '0123456789abcdef' for c in value) for value in header.values()):
            raise ValueError('CAPTURE_HEADER_INVALID')
        files = {}
        for name in FILES:
            partial = result / (name + '.partial')
            fd = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            digest, size = hashlib.sha256(), 0
            with os.fdopen(fd, 'wb') as output:
                while True:
                    kind, payload = frame()
                    if kind == b'E':
                        if payload != name.encode() or not size:
                            raise ValueError('CAPTURE_FILE_INVALID')
                        break
                    if kind != b'D' or not payload:
                        raise ValueError('CAPTURE_FILE_INVALID')
                    if shutil.disk_usage(root).free < DURING_FREE:
                        raise ValueError('DISK_ONGOING_GUARD')
                    output.write(payload); digest.update(payload); size += len(payload)
                output.flush(); os.fsync(output.fileno())
            os.rename(partial, result / name)
            files[name] = {'sha256': digest.hexdigest(), 'size': size}
        kind, payload = frame()
        if kind != b'F':
            raise ValueError('CAPTURE_FACTS_REQUIRED')
        facts = json.loads(payload)
        if facts.get('captureId') != header['captureId'] or facts.get('nonce') != header['nonce'] or facts.get('files') != files:
            raise ValueError('CAPTURE_FACTS_MISMATCH')
        fd = os.open(result / 'capture.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as output:
            output.write(payload); output.flush(); os.fsync(output.fileno())
        fd = os.open(result, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return result
    except BaseException:
        shutil.rmtree(result)
        raise
