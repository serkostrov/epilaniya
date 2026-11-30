import { requireThat } from '../domain/errors.mjs';

export class VerificationStore {
  constructor(tx) { this.tx = tx; }
  async create(row) {
    const fields = ['id','network_id','widget_id','config_version','session_hash','browser_hash','phone',
      'method','state_hash','status','provider_data','code_hash','proof_hash','created_at','expires_at'];
    const values = fields.map(field => field === 'provider_data' ? JSON.stringify(row[field]) : row[field]);
    return (await this.tx.query(`INSERT INTO epilaniya_public_phone_challenges (${fields.join(',')})
      VALUES (${fields.map((_,index)=>'$'+(index+1)).join(',')}) RETURNING *`, values)).rows[0];
  }
  async get(id, { lock = false } = {}) {
    return (await this.tx.query(`SELECT * FROM epilaniya_public_phone_challenges WHERE id=$1 ${lock?'FOR UPDATE':''}`, [id])).rows[0];
  }
  async byState(stateHash, { lock = false } = {}) {
    return (await this.tx.query(`SELECT * FROM epilaniya_public_phone_challenges WHERE state_hash=$1 ${lock?'FOR UPDATE':''}`, [stateHash])).rows[0];
  }
  async update(id, patch) {
    const allowed = new Set(['status','provider_subject','provider_data','attempts','expires_at','verified_at','consumed_by']);
    const keys = Object.keys(patch);
    requireThat(keys.length && keys.every(key=>allowed.has(key)), 'PHONE_VERIFICATION_INTERNAL', 'Ошибка проверки телефона', 500);
    const values = keys.map(key=>key==='provider_data'?JSON.stringify(patch[key]):patch[key]);
    values.push(id);
    return (await this.tx.query(`UPDATE epilaniya_public_phone_challenges SET ${keys.map((key,index)=>`${key}=$${index+1}`).join(',')}
      WHERE id=$${values.length} RETURNING *`, values)).rows[0];
  }
  async claimTelegram(row, subject) {
    await this.tx.lock(`public-phone:telegram:${subject}`);
    await this.tx.query(`UPDATE epilaniya_public_phone_challenges SET status='failed',provider_data='{}'::jsonb
      WHERE method='telegram' AND provider_subject=$1 AND status='pending' AND id<>$2`, [subject,row.id]);
    return this.update(row.id, { provider_subject: subject });
  }
  async pendingTelegram(subject) {
    await this.tx.lock(`public-phone:telegram:${subject}`);
    const rows = (await this.tx.query(`SELECT * FROM epilaniya_public_phone_challenges
      WHERE method='telegram' AND provider_subject=$1 AND status='pending' ORDER BY created_at DESC LIMIT 2 FOR UPDATE`, [subject])).rows;
    return rows.length===1 ? rows[0] : null;
  }
  async budget(scopeHash, windowStart, max, expiresAt) {
    const result = await this.tx.query(`INSERT INTO epilaniya_public_phone_budgets(scope_hash,window_start,attempts,expires_at)
      VALUES($1,$2,1,$4) ON CONFLICT(scope_hash) DO UPDATE SET
        attempts=CASE WHEN epilaniya_public_phone_budgets.window_start=$2 THEN epilaniya_public_phone_budgets.attempts+1 ELSE 1 END,
        window_start=$2,expires_at=$4
      WHERE epilaniya_public_phone_budgets.window_start<>$2 OR epilaniya_public_phone_budgets.attempts<$3 RETURNING attempts`,
      [scopeHash,windowStart,max,expiresAt]);
    return result.rows.length === 1;
  }
  async event(provider, eventId) {
    await this.tx.lock(`public-phone:event:${provider}:${eventId}`);
    return (await this.tx.query('SELECT * FROM epilaniya_public_phone_events WHERE provider=$1 AND event_id=$2',[provider,eventId])).rows[0];
  }
  async saveEvent(provider,eventId,eventHash,response) {
    await this.tx.query(`INSERT INTO epilaniya_public_phone_events(provider,event_id,event_hash,response)
      VALUES($1,$2,$3,$4::jsonb)`, [provider,eventId,eventHash,JSON.stringify(response)]);
  }
  async prune(time,limit=500) {
    requireThat(Number.isInteger(limit) && limit>0 && limit<=5000,'PHONE_VERIFICATION_INTERNAL','Ошибка очистки',500);
    const challenges=await this.tx.query(`DELETE FROM epilaniya_public_phone_challenges WHERE id IN
      (SELECT id FROM epilaniya_public_phone_challenges WHERE expires_at<$1 ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED)`,
      [new Date(time-3600000).toISOString(),limit]);
    const budgets=await this.tx.query(`DELETE FROM epilaniya_public_phone_budgets WHERE scope_hash IN
      (SELECT scope_hash FROM epilaniya_public_phone_budgets WHERE expires_at<$1 ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED)`,
      [new Date(time).toISOString(),limit]);
    const events=await this.tx.query(`DELETE FROM epilaniya_public_phone_events WHERE (provider,event_id) IN
      (SELECT provider,event_id FROM epilaniya_public_phone_events WHERE created_at<$1 ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED)`,
      [new Date(time-7*86400000).toISOString(),limit]);
    return {challenges:challenges.rowCount,budgets:budgets.rowCount,events:events.rowCount};
  }
}
