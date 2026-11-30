import {requireThat} from './errors.mjs';

export function requireWorkflowReceiptHash(receipt, requestHash) {
  requireThat(receipt.request_hash === requestHash, 'IDEMPOTENCY_CONFLICT', 'Ключ уже использован для другого запроса', 409);
}

export function requireWorkflowExecution(result, response) {
  // Corteza 2024.9 checks this permission before starting the workflow session.
  // Use structured metadata: a translated message or an execution failure does
  // not establish that the domain command never ran.
  const meta = result.error?.meta;
  requireThat(!(meta?.resource === 'automation:workflow' && meta?.type === 'notAllowedToExecute'),
    'WORKFLOW_FORBIDDEN', 'Нет прав на запуск этого действия в Corteza.', 403);
  requireThat(response.ok && !result.error, 'WORKFLOW_EXECUTION_FAILED',
    result.error?.message ?? 'Corteza отклонила запуск', response.ok ? 422 : response.status);
}
