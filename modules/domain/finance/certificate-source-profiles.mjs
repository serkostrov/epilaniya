import {check,exactKeys,hashValid,immutable,YCLIENTS_CONDITIONS_SHA256} from './certificate-rules.mjs';
// Internal, frozen source identities. No selector is accepted by the WF27 wire.
export const FRESH_CERTIFICATE_PROFILE='yclients-certificate-20261008-v1';
const COMMON_PROOFS=['registry','identity','conditions','instanceTypes','currentBalances','clientMappings','templateMappings'];
const LEGACY=immutable({id:'legacy-713',fresh:false,registrySHA256:'8077330bdd4826015ec346d70ce59f1088336488de7b8ddd8f1028279fc4ea7a',identitySHA256:'87e04f8699bedf1b032bef2807a44b6f9440987d7409594a43239bf790376862',conditionsSHA256:YCLIENTS_CONDITIONS_SHA256,proofKeys:COMMON_PROOFS});
const FRESH=immutable({id:FRESH_CERTIFICATE_PROFILE,fresh:true,registrySHA256:'c3f8958a8e8621a7790f44e9ca6fdd730d3276f0a7ea0c8255e7e4b29bd36176',identitySHA256:'42fffcf62467ce678193be91d04fb04dc43c2e47f1a2b3944caeb5ae991792b2',conditionsSHA256:YCLIENTS_CONDITIONS_SHA256,visibleTypeFormsSHA256:'3ce2f8d6a3b020658cdec5f01481475a30f263105fea15f668d745f642d4fc89',modeReuseSHA256:'0749e5bfadaa89cd90e6dd9dc09418ae97d747d5b61512b58b06c01940908b09',proofKeys:[...COMMON_PROOFS,'visibleTypeForms','modeReuse'],sourceIdentityRows:718,maxRowsPerPacket:25});
export function certificateSourceProfile(id){check(id===undefined||id===FRESH_CERTIFICATE_PROFILE,'CERTIFICATE_SOURCE_PROFILE_UNTRUSTED');return id===undefined?LEGACY:FRESH;}
export function certificateSourceProofs(id,proofs){
 const profile=certificateSourceProfile(id);exactKeys(proofs,profile.proofKeys);check(Object.values(proofs).every(hashValid),'CERTIFICATE_SOURCE_PROFILE_PROOFS_INVALID');
 check(proofs.registry===profile.registrySHA256&&proofs.identity===profile.identitySHA256&&proofs.conditions===profile.conditionsSHA256,'CERTIFICATE_SOURCE_PROFILE_PINS_INVALID');
 if(profile.fresh)check(proofs.visibleTypeForms===profile.visibleTypeFormsSHA256&&proofs.modeReuse===profile.modeReuseSHA256,'CERTIFICATE_SOURCE_PROFILE_PINS_INVALID');
 return profile;
}
