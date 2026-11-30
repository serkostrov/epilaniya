import {validateCertificateSourceOpening,verifyCertificateOpeningUnit} from './certificate-source-opening.mjs';
import {findCertificateIdentity} from './certificate-private-storage.mjs';
import {hash} from './certificate-rules.mjs';
import {requireThat} from '../errors.mjs';
import {CertificatePrivateUnavailable} from './certificate-private-codec.mjs';

// Private DB-safe projection, never a browser-supplied opening or lookup proof.
export async function verifyStoredCertificateOpening(tx,product,unit,{now,targetAt,canonicalBuyer}={}){
 if(!product.certificate_source_snapshot_id)return null;
 const runtime=tx.certificateRuntime;if(!runtime)throw new CertificatePrivateUnavailable();
 const record=await tx.get('certificate_source_snapshots',product.certificate_source_snapshot_id,{lock:'share'}),packet=record.opening_proof_json;
 requireThat(record.readiness==='reviewed'&&record.network_id===product.network_id&&packet?.snapshot&&packet.references,'CERTIFICATE_OPENING_HELD','Исходное доказательство требует проверки',409);
 const validated=validateCertificateSourceOpening(packet.snapshot,{...packet.references,sourceProfile:packet.sourceProfile,now:packet.snapshot.current.asOf,targetAt:packet.snapshot.current.asOf});
 const identity=await findCertificateIdentity(tx,runtime.codec,{code:validated.snapshot.source.code,networkId:tx.networkId,lookupKeyVersion:runtime.lookupKeyVersion});
 requireThat(identity?.productId===product.recordID,'CERTIFICATE_OPENING_HELD','Исходное доказательство требует проверки',409);
 requireThat(Date.parse(packet.snapshot.current.asOf)<=Date.parse(now??new Date().toISOString()),'CERTIFICATE_OPENING_HELD','Исходное доказательство требует проверки',409);
 const canonicalBuyerId=canonicalBuyer?await canonicalBuyer(validated.snapshot.buyer.clientId):validated.snapshot.buyer.clientId;
 const privateIdentity={networkId:identity.networkId,productId:identity.productId,sourceTenant:validated.snapshot.source.tenant,sourceInstanceID:validated.snapshot.source.instanceId,sourceCodeSHA256:hash(validated.snapshot.source.code)};
 verifyCertificateOpeningUnit(validated,{product,unit,networkId:tx.networkId,privateIdentity,canonicalBuyerId,sourceSnapshot:{recordID:record.recordID,network_id:record.network_id,source_key:record.source_key,source_tenant:record.source_tenant,source_instance_id:record.source_instance_id,opening_digest:record.opening_digest}});
 return{sourceKey:validated.sourceKey,digest:validated.digest};
}
