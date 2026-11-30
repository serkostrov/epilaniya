import test from 'node:test';
import assert from 'node:assert/strict';
import {requireWorkflowExecution} from '../../modules/domain/workflow-response.mjs';

test('a native permission denial is a known rejection, independent of HTTP status and translation', () => {
  for (const status of [200, 403, 500]) {
    assert.throws(() => requireWorkflowExecution({error: {
      message: 'not allowed to execute this workflow',
      meta: {resource: 'automation:workflow', type: 'notAllowedToExecute'},
    }}, {ok: status === 200, status}), {code: 'WORKFLOW_FORBIDDEN', status: 403});
  }
  assert.throws(() => requireWorkflowExecution({error: {
    message: 'Локализованный отказ',
    meta: {resource: 'automation:workflow', type: 'notAllowedToExecute'},
  }}, {ok: true, status: 200}), {code: 'WORKFLOW_FORBIDDEN', status: 403});
});

test('step failures, message-only denials and other resources keep an uncertain outcome', () => {
  for (const error of [
    {message: 'not allowed to execute this workflow'},
    {message: 'failed to execute workflow', meta: {resource: 'automation:workflow', type: 'failedToExecute'}},
    {message: 'denied', meta: {resource: 'automation:workflow', type: 'notAllowedToExecuteCorredorStep'}},
    {message: 'denied', meta: {resource: 'system:script', type: 'notAllowedToExecute'}},
  ]) {
    assert.throws(() => requireWorkflowExecution({error}, {ok: true, status: 200}),
      {code: 'WORKFLOW_EXECUTION_FAILED', status: 422});
  }
  assert.throws(() => requireWorkflowExecution({}, {ok: false, status: 502}),
    {code: 'WORKFLOW_EXECUTION_FAILED', status: 502});
  assert.doesNotThrow(() => requireWorkflowExecution({response: {results: {}}}, {ok: true, status: 200}));
});
