import test from 'node:test';
import assert from 'node:assert/strict';
import { verificationSettings, publicVerificationSettings } from '../../modules/public-booking/verification-settings.mjs';
import { consumePhoneVerification } from '../../modules/public-booking/verification.mjs';

test('current default is direct booking without providers, secrets or verification tables', async () => {
  const settings=verificationSettings({});
  const policy=publicVerificationSettings(settings);
  assert.deepEqual(policy,{required:false,methods:[]});
  const tx=new Proxy({}, {get(){assert.fail('direct booking must not access phone verification storage');}});
  await consumePhoneVerification(tx,{phoneVerification:policy},{customer:{phone:'+79990000000'}});
});

test('explicit verification requirement fails closed even before a provider is connected', async () => {
  const policy=publicVerificationSettings(verificationSettings({PUBLIC_PHONE_VERIFICATION_REQUIRED:'true'}));
  assert.deepEqual(policy,{required:true,methods:[]});
  await assert.rejects(consumePhoneVerification({}, {phoneVerification:policy}, {customer:{phone:'+79990000000'}}),
    {code:'PHONE_VERIFICATION_REQUIRED',status:403});
  assert.throws(()=>verificationSettings({PUBLIC_PHONE_VERIFICATION_REQUIRED:'yes'}),
    {code:'PHONE_VERIFICATION_CONFIGURATION'});
});
