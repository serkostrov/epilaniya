#!/usr/bin/env python3
"""Read exact selected CSV rows for WF-27. Output is private handler input."""
import csv
import datetime as dt
import hashlib
import gzip
import io
import json
import re
import sys
from decimal import Decimal, InvalidOperation
from pathlib import Path

PIPELINES = {
    'База клиентов': ('5041372', {'Неразобранное':'45370630','Услуга оказана':'45370633',
        'Был, не купил абонемент':'67257502','Купил абонемент':'67257506',
        'Был записан не пришел':'67666682','Закончился абонемент':'67257510',
        'Взят в работу':'47220097','ЗАПИСАН НА ПРОЦЕДУРУ':'47220196',
        'ВИЗИТ ПОДТВЕРЖДЁН':'45370639','Клиент пришел':'142','ЗАКРЫТО И НЕ РЕАЛИЗОВАНО':'143'}),
    'Первичная продажа': ('5298880', {'Неразобранное':'47219209','НОВАЯ ЗАЯВКА':'47219212',
        'НАЗНАЧЕН ОТВЕТСТВЕННЫЙ':'47219215','КВАЛИФИкация пройдена':'47339275',
        'ПРОБНАЯ ПРОЦЕДУРА НАЗНАЧЕНА':'50460808','ВИЗИТ ПОДТВЕРЖДЕН':'47219314',
        'УСПЕШНО РЕАЛИЗОВАНО':'142','Отказ':'143'}),
}

def canonical(value):
    return json.dumps(value,ensure_ascii=False,separators=(',',':')).encode()

def local_time(value):
    for fmt in ('%d.%m.%Y %H:%M:%S','%d.%m.%Y %H:%M'):
        try:return dt.datetime.strptime(value,fmt).isoformat(timespec='seconds')
        except ValueError:pass
    raise ValueError('SOURCE_DATE_INVALID')

MAX_SOURCE_BYTES=64*1024*1024

def source_bytes(path):
    with path.open('rb') as raw:
        compressed=raw.read(2)==b'\x1f\x8b';raw.seek(0)
        if compressed:
            with gzip.GzipFile(fileobj=raw) as stream:content=stream.read(MAX_SOURCE_BYTES+1)
        else:content=raw.read(MAX_SOURCE_BYTES+1)
    if len(content)>MAX_SOURCE_BYTES:raise ValueError('SOURCE_TOO_LARGE')
    return content

def selected_rows(path, expected_hash, selections):
    content=source_bytes(path)
    if hashlib.sha256(content).hexdigest()!=expected_hash:raise ValueError('SOURCE_HASH_CHANGED')
    wanted={str(x['sourceCsvRecordOrdinal']):x for x in selections}
    if len(wanted)!=len(selections) or not 1<=len(wanted)<=100:raise ValueError('SOURCE_SELECTION_INVALID')
    result={}
    csv.field_size_limit(16*1024*1024)
    with io.TextIOWrapper(io.BytesIO(content),encoding='utf-8-sig',newline='') as stream:
        reader=csv.reader(stream,strict=True);header=next(reader)
        names=['ID','Воронка','Этап сделки','Дата создания сделки','Дата редактирования',
            'Полное имя контакта','ID клиента, Yclients','ID компании YC1','Филиал','Бюджет']
        # amoCRM labels the informational budget with a currency suffix.
        budget=[x for x in header if x.startswith('Бюджет')]
        if len(budget)!=1:raise ValueError('SOURCE_HEADER_INVALID')
        names[-1]=budget[0]
        if len(header)!=233 or any(header.count(x)!=1 for x in names):raise ValueError('SOURCE_HEADER_INVALID')
        ix={x:header.index(x) for x in names}
        phone_ix=[i for i,x in enumerate(header) if x in ['Рабочий телефон','Рабочий прямой телефон','Мобильный телефон','Домашний телефон','Другой телефон']]
        for ordinal,row in enumerate(reader,2):
            if len(row)!=len(header):raise ValueError('SOURCE_ROW_INVALID')
            item=wanted.get(str(ordinal))
            if item is None:continue
            row_hash=hashlib.sha256(canonical(row)).hexdigest()
            if row[ix['ID']]!=item['sourceRecordId'] or row_hash!=item['sourceRowSha256']:raise ValueError('SOURCE_ROW_CHANGED')
            pipeline=row[ix['Воронка']];stage=row[ix['Этап сделки']]
            if pipeline not in PIPELINES or stage not in PIPELINES[pipeline][1]:raise ValueError('SOURCE_STAGE_UNMAPPED')
            budget_minor=None
            raw=row[ix[budget[0]]].replace('\u00a0','').replace(' ','').replace(',','.')
            if raw:
                try:
                    value=Decimal(raw)*100
                    if not value.is_finite() or value<0 or value!=value.to_integral_value():raise ValueError('SOURCE_BUDGET_INVALID')
                    budget_minor=str(int(value))
                except InvalidOperation:raise ValueError('SOURCE_BUDGET_INVALID') from None
            result[str(ordinal)]={'sourceRecordId':item['sourceRecordId'],'sourceFileSha256':expected_hash,
                'sourceCsvRecordOrdinal':str(ordinal),'sourceRowSha256':row_hash,
                'pipelineId':PIPELINES[pipeline][0],'statusId':PIPELINES[pipeline][1][stage],
                'pipelineName':pipeline,'stageName':stage,'fullName':row[ix['Полное имя контакта']],
                'clientYclientsId':row[ix['ID клиента, Yclients']],'branchYclientsId':row[ix['ID компании YC1']],
                'branchName':row[ix['Филиал']],'phones':[row[i] for i in phone_ix if row[i]],
                'createdAtLocal':local_time(row[ix['Дата создания сделки']]),
                'updatedAtLocal':local_time(row[ix['Дата редактирования']]),'budgetMinor':budget_minor}
    if set(result)!=set(wanted):raise ValueError('SOURCE_ROW_MISSING')
    return [result[str(x['sourceCsvRecordOrdinal'])] for x in selections]

if __name__=='__main__':
    try:
        request=json.load(sys.stdin)
        result=selected_rows(Path(sys.argv[1]),request['sourceFileSha256'],request['rows'])
        print(json.dumps({'ok':True,'rows':result},ensure_ascii=False,separators=(',',':')))
    except Exception:
        print(json.dumps({'ok':False,'code':'SOURCE_VERIFICATION_FAILED'}));sys.exit(1)
