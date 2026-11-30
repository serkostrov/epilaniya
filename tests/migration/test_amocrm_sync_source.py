import csv,gzip,hashlib,importlib.util,io,json,tempfile,unittest
from pathlib import Path
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[2]
spec=importlib.util.spec_from_file_location('amo_source',ROOT/'scripts/migration/verify_amocrm_sync_source.py')
source=importlib.util.module_from_spec(spec);spec.loader.exec_module(source)

class SourceEvidenceTest(unittest.TestCase):
 def fixture(self):
  header=['ID','Воронка','Этап сделки','Дата создания сделки','Дата редактирования','Полное имя контакта','ID клиента, Yclients','ID компании YC1','Филиал','Бюджет ₽','Мобильный телефон']
  header += ['unused_'+str(i) for i in range(233-len(header))]
  row=['100','База клиентов','Купил абонемент','01.10.2026 12:00','01.11.2026 12:00','Тестовая Синхронизация','222','705004','Кировский','900','+79991234568']+['']*(233-11)
  stream=io.StringIO(newline='');writer=csv.writer(stream);writer.writerows([header,row]);data=stream.getvalue().encode('utf-8-sig')
  selection=[{'sourceRecordId':'100','sourceCsvRecordOrdinal':'2','sourceRowSha256':hashlib.sha256(source.canonical(row)).hexdigest()}]
  return data,selection
 def test_plain_and_gzip_preserve_original_file_and_row_proof(self):
  data,selection=self.fixture();expected=hashlib.sha256(data).hexdigest()
  with tempfile.TemporaryDirectory() as temp:
   plain=Path(temp)/'source.csv';archive=Path(temp)/'source.csv.gz';plain.write_bytes(data);archive.write_bytes(gzip.compress(data,mtime=0))
   actual=source.selected_rows(plain,expected,selection)
   self.assertEqual(actual,source.selected_rows(archive,expected,selection))
   self.assertEqual(actual[0]['sourceFileSha256'],expected);self.assertEqual(actual[0]['sourceCsvRecordOrdinal'],'2')
 def test_compressed_payload_cannot_substitute_a_different_csv(self):
  data,selection=self.fixture()
  with tempfile.TemporaryDirectory() as temp:
   path=Path(temp)/'source.csv.gz';path.write_bytes(gzip.compress(data.replace(b'900',b'901'),mtime=0))
   with self.assertRaisesRegex(ValueError,'SOURCE_HASH_CHANGED'):source.selected_rows(path,hashlib.sha256(data).hexdigest(),selection)
 def test_decompressed_size_is_bounded(self):
  with tempfile.TemporaryDirectory() as temp:
   path=Path(temp)/'bomb.csv.gz';path.write_bytes(gzip.compress(b'x'*4097,mtime=0))
   with patch.object(source,'MAX_SOURCE_BYTES',4096),self.assertRaisesRegex(ValueError,'SOURCE_TOO_LARGE'):source.source_bytes(path)
 def test_archive_hash_is_not_accepted_as_original_csv_hash(self):
  data,selection=self.fixture();compressed=gzip.compress(data,mtime=0)
  with tempfile.TemporaryDirectory() as temp:
   path=Path(temp)/'source.csv.gz';path.write_bytes(compressed)
   with self.assertRaisesRegex(ValueError,'SOURCE_HASH_CHANGED'):source.selected_rows(path,hashlib.sha256(compressed).hexdigest(),selection)

if __name__=='__main__':unittest.main()
