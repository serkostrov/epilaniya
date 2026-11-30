"use client";
import {useEffect} from "react";
import useSWR from "swr";
import {api} from "@/lib/api";
import type {RecordData} from "@/lib/types";
import {useWorkspace} from "@/features/workspace/workspace-provider";
import {ErrorState,LoadingState} from "@/components/shared/async-state";
import {StaffFields,type StaffPositionRole} from "./staff-fields";
import type {Draft} from "./schema-model";
type StaffContext={positions:RecordData[];roles:StaffPositionRole[]};
export function StaffCommandFields({value,onChange,disabled}:{value:Draft;onChange:(next:Draft)=>void;disabled?:boolean}){
 const {identity,networkId,branches,schema}=useWorkspace();
 const scope=JSON.stringify([identity.userId,networkId,branches.map(row=>row.recordID),schema.actor,schema.permissions]);
 const result=useSWR(["staff-command-context",scope],async()=>{
  const loaded=await api<StaffContext>(`/v1/staff-context?networkId=${encodeURIComponent(networkId)}`);
  if(!Array.isArray(loaded.positions)||loaded.positions.some(row=>row.module!=="positions"||row.network_id!==networkId)||!Array.isArray(loaded.roles)||loaded.roles.some(role=>!/^\d+$/.test(role.roleID)||typeof role.name!=="string"||role.protected))throw new Error("Не удалось подтвердить должности");
  return{scope,...loaded};
 },{keepPreviousData:false,revalidateOnFocus:true});
 const current=result.data?.scope===scope?result.data:undefined;
 const employee=(value.employee as Draft|undefined)??{};
 useEffect(()=>{
  if(disabled||value.accessRoleId||!employee.position_id||!current)return;
  const match=current.roles.find(role=>role.positionId===employee.position_id);
  if(match)onChange({...value,accessRoleId:match.roleID});
 },[disabled,value,employee.position_id,current,onChange]);
 if(result.error)return <ErrorState error={result.error.message} onRetry={()=>void result.mutate()}/>;
 if(!current)return <LoadingState/>;
 return <StaffFields value={value} onChange={onChange} disabled={disabled||result.isValidating} positions={current.positions} roles={current.roles} branches={branches}/>;
}
