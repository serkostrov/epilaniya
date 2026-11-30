import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadSipOutRecording, MAX_RECORDING_BYTES } from '../../modules/integrations/sipout-recording.mjs';
import { recordingRange } from '../../modules/domain/crm/call-recording-read.mjs';
import { syntheticWav } from '../fixtures/synthetic-wav.mjs';

test('recording downloader uses only the fixed SipOut endpoint without auth or redirects', async () => {
  const wav = syntheticWav();
  assert.deepEqual(await downloadSipOutRecording('abc-123@example.invalid', {
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://lk.sipout.net/rec_file/abc-123%40example.invalid/');
      assert.deepEqual(options, { method: 'GET', redirect: 'error', credentials: 'omit', signal: undefined });
      return new Response(wav, { headers: { 'content-type': 'audio/x-wav' } });
    },
  }), wav);
  for (const id of ['../secret', 'https://other.invalid/1', 'abc%2fxyz', 'abc\n', 'abc?redirect=1']) {
    await assert.rejects(downloadSipOutRecording(id, { fetchImpl: () => assert.fail('invalid ID made a request') }), { code: 'SIPOUT_RECORDING_ID_INVALID' });
  }
});

test('recording downloader retries transient failures and rejects partial, malformed and oversized audio', async () => {
  const get = (body, headers, status = 200) => downloadSipOutRecording('abc-123', { fetchImpl: async () => new Response(body, { headers, status }) });
  for (const status of [404, 429, 503]) await assert.rejects(get(null, {}, status), { code: 'SIPOUT_RECORDING_NOT_READY', retryable: true });
  await assert.rejects(downloadSipOutRecording('abc-123', { fetchImpl: async () => { throw new Error('private source details'); } }), { code: 'SIPOUT_RECORDING_FETCH_FAILED', retryable: true });
  const headers = { 'content-type': 'audio/x-wav' };
  const wav = syntheticWav();
  await assert.rejects(get(wav, headers, 206), { code: 'SIPOUT_RECORDING_RESPONSE_INVALID' });
  await assert.rejects(get('<html>Pending</html>', { 'content-type': 'text/html' }), { code: 'SIPOUT_RECORDING_FORMAT_INVALID', retryable: true });
  await assert.rejects(get('not a wav', headers), { code: 'SIPOUT_RECORDING_FORMAT_INVALID', retryable: true });
  await assert.rejects(get(wav.subarray(0, -2), headers), { code: 'SIPOUT_RECORDING_FORMAT_INVALID' });
  await assert.rejects(get(wav, { ...headers, 'content-length': String(MAX_RECORDING_BYTES + 1) }), { code: 'SIPOUT_RECORDING_TOO_LARGE' });
  const chunk = new Uint8Array(1024 * 1024);
  const oversized = new ReadableStream({ pull(controller) { controller.enqueue(chunk); } });
  await assert.rejects(get(oversized, headers), { code: 'SIPOUT_RECORDING_TOO_LARGE' });
});

test('range selection handles seek, open end, suffix and unsatisfiable requests', () => {
  assert.deepEqual(recordingRange(undefined, 100), { status: 200, start: 0, end: 99 });
  assert.deepEqual(recordingRange('bytes=10-999', 100), { status: 206, start: 10, end: 99 });
  assert.deepEqual(recordingRange('bytes=15-', 100), { status: 206, start: 15, end: 99 });
  assert.deepEqual(recordingRange('bytes=-5', 100), { status: 206, start: 95, end: 99 });
  for (const value of ['bytes=100-', 'bytes=-0', 'bytes=20-10', 'bytes=1-3,5-8', 'bytes=-', 'items=1-5']) {
    assert.equal(recordingRange(value, 100), null);
  }
});
