export type RecordData = {
  recordID: string;
  module: string;
  revision: number;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
};
export type FieldDefinition = {
  name: string;
  label: string;
  logical_type: string;
  required?: boolean;
  read_only?: boolean;
  reference?: string;
  multi?: boolean;
  options?: Record<string, string>;
  enum?: string;
};
export type ModuleDefinition = {
  handle: string;
  label: string;
  writeMode: string;
  fields: FieldDefinition[];
};
export type JsonSchema = {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  required?: string[];
  enum?: (string | number)[];
  const?: unknown;
  format?: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  [key: string]: unknown;
};
export type WorkflowDefinition = {
  code: string;
  title: string;
  inputSchema: JsonSchema;
};
export type Actor = {
  id: string;
  networkId: string;
  roles: string[];
  roleIds?: string[];
  employeeId?: string;
  branches: string[];
  superuser: boolean;
};
export type Schema = {
  modules: ModuleDefinition[];
  workflows: WorkflowDefinition[];
  actor: Actor;
  permissions: {
    actions: string[];
    editableModules: string[];
    readableModules?: string[];
    operations?: string[];
    payrollYclientsReport?: boolean;
  };
};
export type Identity = {
  userId: string;
  name?: string;
  networks: string[];
  networkOptions?: { recordID: string; name: string }[];
};
export type RecordPage = {
  records: RecordData[];
  total: number;
  offset: number;
  limit: number;
};
export type CursorRecordPage = {
  records: RecordData[];
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
};
export type ActionOutcome = {
  ok: boolean;
  operationId?: string;
  result?: Record<string, unknown>;
  workflow?: string;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
