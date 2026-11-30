import test from 'node:test';
import assert from 'node:assert/strict';
import {initialLeadStage, leadPipelineGroups, requireSameLeadPipeline} from '../../modules/domain/crm/lead-pipeline-scope.mjs';

const stage = (recordID, pipeline_code, extra={}) => ({recordID, entity_kind:'lead', pipeline_code, ...extra});
test('legacy IDs remain in the default pipeline; each pipeline resolves its own initial stage', async () => {
  const old=stage('11',undefined), primary=stage('22','primary');
  const tx={list:async()=>[old,primary]};
  assert.equal((await initialLeadStage(tx)).recordID,'11');
  assert.equal((await initialLeadStage(tx,'primary')).recordID,'22');
  assert.equal(leadPipelineGroups([old])[0].code,'default');
});
test('duplicate, missing and unknown initial stages fail closed', async () => {
  for(const rows of [[],[stage('1','primary'),stage('2','primary')]])
    await assert.rejects(initialLeadStage({list:async()=>rows},'primary'),{code:'INITIAL_STATE_REQUIRED'});
  await assert.rejects(initialLeadStage({list:async()=>[]},'../other'),{code:'INVALID_PIPELINE_CODE'});
});
test('stage transitions cannot cross a pipeline, including identical provider status IDs', async () => {
  const tx={get:async()=>stage('11',undefined,{source_status_id:'142'})};
  await requireSameLeadPipeline(tx,{stage_id:'11'},stage('12',undefined));
  await assert.rejects(requireSameLeadPipeline(tx,{stage_id:'11'},stage('22','primary',{source_status_id:'142'})),{code:'LEAD_PIPELINE_MISMATCH'});
});
test('one pipeline code cannot have inconsistent names', () => {
  assert.throws(()=>leadPipelineGroups([stage('1','primary',{pipeline_name:'A'}),stage('2','primary',{pipeline_name:'B'})]),{code:'PIPELINE_NAME_CONFLICT'});
});
