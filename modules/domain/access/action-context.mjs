import {requireThat} from '../errors.mjs';
// This expectation is an envelope guard, not a grant or business input. The
// authenticated bearer still supplies the actor for native workflow execution.
export function requireExpectedActor(actorId,expectedActorId){
 if(expectedActorId===undefined)return;
 requireThat(typeof expectedActorId==='string'&&/^[1-9][0-9]*$/.test(expectedActorId),'INVALID_EXPECTED_ACTOR','Некорректный пользователь исходной операции',422);
 requireThat(String(actorId)===expectedActorId,'ACTOR_CHANGED','Учётная запись изменилась. Повторите сохранённую операцию под исходным пользователем',409);
}
