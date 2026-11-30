#!/usr/bin/env python3
"""Operator-side fixed SSH workflow for the Mac backup protocol."""
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

HERE = Path(__file__).resolve().parent
HOME = Path.home()
STORAGE = HOME / 'Folder/01_WORK/01_CLIENTS/Epilaniya/.runtime/mac-backup-receipts/backups'
CONFIG = HOME / '.config/epilaniya/mac-backup-ssh.json'
REMOTE_LAUNCHER = '/usr/local/libexec/epilaniya-mac-backup/launch.py'


def private_file(path):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    info=os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077 or info.st_nlink!=1:
        os.close(fd); raise ValueError('PRIVATE_FILE_REQUIRED')
    return fd


def ssh_args():
    fd=private_file(CONFIG)
    with os.fdopen(fd,'r') as stream: config=json.load(stream)
    if set(config) not in ({'host','identityFile'},{'host','identityFile','sshConfig'}) or not isinstance(config['host'],str) or not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.@-]{0,252}',config['host']):
        raise ValueError('SSH_CONFIG_INVALID')
    key=Path(config['identityFile'])
    if not key.is_absolute(): raise ValueError('SSH_KEY_INVALID')
    fd=private_file(key);os.close(fd)
    args=['/usr/bin/ssh']
    if 'sshConfig' in config:
        if not isinstance(config['sshConfig'],str) or not Path(config['sshConfig']).is_absolute(): raise ValueError('SSH_CONFIG_INVALID')
        ssh_config=Path(config['sshConfig'])
        fd=private_file(ssh_config);os.close(fd)
        args+=['-F',str(ssh_config)]
    return args+['-i',str(key),'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=7',config['host']]


def remote_registry(value):
    command=ssh_args()+[f'sudo -n /usr/bin/env -i PATH=/usr/bin:/bin LANG=C /usr/bin/python3 -I {REMOTE_LAUNCHER} registry']
    result=subprocess.run(command,input=json.dumps(value,separators=(',',':')).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=30)
    if result.returncode: raise ValueError('SERVER_REGISTRY_UNAVAILABLE')
    return json.loads(result.stdout)


def attest(value):
    result=subprocess.run(['node',str(HERE/'attest.mjs')],input=json.dumps(value,separators=(',',':')).encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=1900)
    if result.returncode: raise ValueError('LOCAL_ATTESTATION_FAILED')
    return json.loads(result.stdout)


def save_receipt(directory,receipt):
    root=Path(directory).resolve(strict=True)
    if root.parent!=STORAGE.resolve(strict=True): raise ValueError('CAPTURE_DIRECTORY_INVALID')
    receipt_id=receipt.get('payload',{}).get('receiptId','')
    if not re.fullmatch(r'[a-f0-9]{32}',receipt_id): raise ValueError('RECEIPT_INVALID')
    target=root/('receipt-'+receipt_id+'.json')
    fd=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'w') as output:
        json.dump(receipt,output,separators=(',',':'));output.flush();os.fsync(output.fileno())
    directory_fd=os.open(root,os.O_RDONLY)
    try: os.fsync(directory_fd)
    finally: os.close(directory_fd)
    return target


def register(receipt, receipt_file):
    receipt_id=receipt['payload']['receiptId']
    pending={'status':'registration_pending','receiptId':receipt_id,'receiptFile':str(receipt_file)}
    print(json.dumps(pending,separators=(',',':')),flush=True)
    response=remote_registry({'action':'register','receipt':receipt})
    if response.get('receiptId')!=receipt_id: raise ValueError('REGISTRATION_UNCONFIRMED')
    return {**pending,'status':'registered','backupReference':'mac-receipt:'+receipt_id}


def main():
    data=json.load(sys.stdin)
    action=data.get('action')
    if action=='capture':
        if set(data)!={'action'}: raise ValueError('INVALID_INPUT')
        STORAGE.mkdir(mode=0o700,exist_ok=True)
        spec=importlib.util.spec_from_file_location('receive_stream',HERE/'receive-stream.py')
        receiver=importlib.util.module_from_spec(spec);spec.loader.exec_module(receiver)
        command=ssh_args()+[f'sudo -n /usr/bin/env -i PATH=/usr/bin:/bin LANG=C /usr/bin/python3 -I {REMOTE_LAUNCHER} capture']
        process=subprocess.Popen(command,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
        directory=None
        try:
            directory=receiver.receive(process.stdout,STORAGE)
            if process.wait(timeout=30)!=0: raise ValueError('SERVER_CAPTURE_FAILED')
        except BaseException:
            if process.poll() is None: process.kill();process.wait()
            if directory is not None:
                import shutil
                shutil.rmtree(directory)
            raise
        return {'captureDirectory':str(directory)}
    if action=='receipt':
        if set(data)!={'action','captureDirectory','actorId','operationKey','request','attachmentHashes'}: raise ValueError('INVALID_INPUT')
        request={**data,'mode':'receipt'};del request['action']
        receipt=attest(request)
        saved=save_receipt(data['captureDirectory'],receipt)
        return register(receipt,saved)
    if action in ('register','lease'):
        if set(data)!=({'action','receiptFile'} if action=='register' else {'action','receiptFile','captureDirectory'}): raise ValueError('INVALID_INPUT')
        fd=private_file(Path(data['receiptFile']))
        with os.fdopen(fd,'r') as stream: receipt=json.load(stream)
        receipt_id=receipt.get('payload',{}).get('receiptId')
        if not isinstance(receipt_id,str) or not re.fullmatch(r'[a-f0-9]{32}',receipt_id): raise ValueError('RECEIPT_INVALID')
        if action=='register': return register(receipt,data['receiptFile'])
        challenge=remote_registry({'action':'challenge','receiptId':receipt_id})
        lease=attest({'mode':'lease','captureDirectory':data['captureDirectory'],'receipt':receipt,'nonce':challenge['nonce']})
        return remote_registry({'action':'lease','receiptId':receipt_id,'lease':lease})
    raise ValueError('INVALID_ACTION')


if __name__=='__main__':
    print(json.dumps(main(),separators=(',',':')))
