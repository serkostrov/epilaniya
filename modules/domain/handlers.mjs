import {publicGiftWheel,giftWheelStatus} from '../gift-wheel/command.mjs';
import {saveGiftSettings} from '../gift-wheel/settings.mjs';
import {relinkLeadClient} from './crm/client-phone-match.mjs';
import {clientHandlers} from './crm/clients.mjs';
import {bookingHandlers} from './visits/booking.mjs';
import {financeHandlers} from './finance/finance.mjs';
import {operationHandlers} from './operations/operations.mjs';
import {integrationHandlers} from '../integrations/workflows.mjs';
// Reporting is imported once its module has completed provisioning.
export async function loadHandlers(){const {reportingHandlers}=await import('./reporting/reporting.mjs');const {configurePayroll}=await import('./payroll/payroll-configuration.mjs');return{...clientHandlers,...bookingHandlers,...financeHandlers,...operationHandlers,...integrationHandlers,...reportingHandlers,'WF-41':configurePayroll,'WF-02':(tx,actor,r,ctx)=>r.mode==='public_gift_wheel'?publicGiftWheel(tx,actor,r,ctx):clientHandlers['WF-02'](tx,actor,r,ctx),'WF-24':(tx,actor,r,ctx)=>r.mode==='gift_wheel_settings'?saveGiftSettings(tx,actor,r):operationHandlers['WF-24'](tx,actor,r,ctx),'WF-03':(tx,actor,request,ctx)=>request.mode==='gift_wheel_status'?giftWheelStatus(tx,actor,request):request.mode==='relink_client'?relinkLeadClient(tx,actor,request,ctx):clientHandlers['WF-03'](tx,actor,request,ctx)};}
