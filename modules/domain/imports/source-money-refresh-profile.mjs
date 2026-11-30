// Frozen owner-reviewed source package. No customer data or inferred identities.
export const MONEY_REFRESH_PROFILE='yclients-cash-source-refresh-v1';
export const MONEY_REFRESH_BATCH=Object.freeze({
 id:'cash-20261008-v1', networkId:'515236727552475137',
 manifestSha256:'efd634c9a205ca0979d221c00c6347d23c6a1f364f763e8645a04f3fe06e9bf3',
 candidateDigest:'8f748880c76885ab4a96f9b0a385cf8c42074333ad64c7ac7136f2ecff28f969',
 parentPlanDigest:'8e63ee143917d0677b5052d4a574e8a7d07436824b46e94405003cdaa24dfa7d',
 candidateCount:277, candidateSignedMinor:'69001850', heldCount:105, unresolvedNetMinor:'380000',
 sources:Object.freeze({
  '705004':Object.freeze({baselineSha:'69029ae53256e467c2d73a481019fb21df207059430657042ffc1ec3f9df78eb',freshSha:'35dfba5247f9bb0525e9d092ee038c7fe5bf4c33f1663ba7fcfda65259e2fb66',baselineRows:9384,freshRows:9464,baselineTotalMinor:'1969384812',baselineLastLocal:'2026-09-26 14:00:00',candidateCount:81,candidateSignedMinor:'18471600'}),
  '641454':Object.freeze({baselineSha:'76acbcb0432d7664b187214c182190e84095d6e85b55fec8212346f613cdd511',freshSha:'b8b4e852f89f14fcd22d47f5d7e5c5f818cd0b7340f78708922d5ed52e2116c9',baselineRows:14253,freshRows:14330,baselineTotalMinor:'2756455543',baselineLastLocal:'2026-09-26 14:00:00',candidateCount:76,candidateSignedMinor:'18093350'}),
  '710247':Object.freeze({baselineSha:'6c8b30815cea9fff54d0cba2f9323eeecd8d8db24b209b89224e65995f864386',freshSha:'b5cb7c6068e354dff5ad51298d1bfcd301c38dc7e58cc45b342c7f3a5de789d5',baselineRows:15054,freshRows:15136,baselineTotalMinor:'3444477826',baselineLastLocal:'2026-09-25 17:42:14',candidateCount:81,candidateSignedMinor:'23778500'}),
  '1039752':Object.freeze({baselineSha:'abb29596a20deadd661670fcf6e25eecf8c839e1426b2611a0ec3d77a811b8fe',freshSha:'fdad70398ea3ecfd8eea8a1240bf8c35c97a04e63a358568493b21096294cd05',baselineRows:2331,freshRows:2371,baselineTotalMinor:'527434418',baselineLastLocal:'2026-09-25 18:49:31',candidateCount:39,candidateSignedMinor:'8658400'}),
 }),
});
export const isMoneyRefresh=request=>request?.sourceProfile===MONEY_REFRESH_PROFILE;
