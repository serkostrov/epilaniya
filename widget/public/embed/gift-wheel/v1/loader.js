(() => {
  'use strict';
  const script = document.currentScript;
  if (!script || document.querySelector('[data-epilaniya-gift-wheel]')) return;
  const widgetId = script.dataset.widget, source = new URL(script.src), base = source.origin;
  let api;
  try { const parsed = new URL(script.dataset.api || base); if (!['http:', 'https:'].includes(parsed.protocol) || parsed.href.replace(/\/$/, '') !== parsed.origin) return; api = parsed.origin; } catch { return; }
  if (!/^[\w-]{1,80}$/.test(widgetId || '')) return;
  const path = source.pathname.replace(/\/embed\/gift-wheel\/v1\/loader\.js$/, '').replace(/\/$/, '');
  const attribution = {};
  const params = new URLSearchParams(location.search);
  for (const [query, field] of Object.entries({utm_source:'utmSource',utm_medium:'utmMedium',utm_campaign:'utmCampaign',utm_content:'utmContent',utm_term:'utmTerm'})) {
    const value = params.get(query); if (value && /^[\p{L}\p{N} ._~+%-]{1,120}$/u.test(value)) attribution[field] = value;
  }
  try { const ref = new URL(document.referrer); if (['http:', 'https:'].includes(ref.protocol)) attribution.rawSource = (ref.origin + ref.pathname).slice(0,200); } catch {}
  const host = document.createElement('div'); host.dataset.epilaniyaGiftWheel = ''; document.body.append(host);
  const root = host.attachShadow({mode:'open'});
  root.innerHTML = `<style>:host{all:initial}button{font:600 14px system-ui;cursor:pointer}.launch{position:fixed;right:24px;bottom:24px;z-index:2147483000;border:0;border-radius:30px;padding:15px 22px;color:white;background:#85504a;box-shadow:0 8px 28px #432b2440}.launch:focus-visible,.close:focus-visible{outline:3px solid #176d99;outline-offset:3px}dialog{position:fixed;inset:0;margin:auto;padding:0;width:min(1000px,100vw);max-width:100vw;height:min(760px,100dvh);max-height:100dvh;border:0;border-radius:14px;background:#fbf8f4;overflow:hidden}dialog::backdrop{background:#241b1c99}iframe{width:100%;height:100%;border:0}.close{position:absolute;right:16px;top:14px;width:40px;height:40px;border-radius:50%;border:1px solid #d8cbc5;background:white;font-size:26px;z-index:1}.loading{padding:40px;font:16px system-ui}@media(max-width:700px){dialog{width:100vw;height:100dvh;border-radius:0}.launch{right:16px;bottom:16px}}</style><button hidden class="launch" aria-haspopup="dialog">Получить подарок ✦</button><dialog aria-label="Колесо подарков"><p class="loading" role="status">Загружаем колесо подарков…</p><button class="close" aria-label="Закрыть колесо подарков">×</button></dialog>`;
  const launch = root.querySelector('.launch'), dialog = root.querySelector('dialog'), close = root.querySelector('.close'), loading = root.querySelector('.loading');
  let config, session, frame, ready = false, active = 0;
  const storageKey = `epilaniya-gift-wheel-dismissed:${api}:${widgetId}`;
  function dismissed() { try { return Number(localStorage.getItem(storageKey) || 0); } catch { return 0; } }
  function hide() { if (!dialog.open) return; dialog.close(); try {localStorage.setItem(storageKey, String(Date.now()));} catch {} launch.focus(); }
  close.addEventListener('click',hide);
  dialog.addEventListener('cancel', e => { e.preventDefault(); hide(); });
  dialog.addEventListener('click', e => { if (e.target === dialog) {const r=dialog.getBoundingClientRect(); if (e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) hide();} });
  function init() { if (!ready || !config || !session || !dialog.open) return; frame.contentWindow.postMessage({type:'epilaniya:gift-wheel:init',widgetId,api,config,session,attribution},base); frame.hidden=false; loading.hidden=true; close.hidden=true; frame.focus(); }
  window.addEventListener('message', e => { if (!frame || e.origin !== base || e.source !== frame.contentWindow || e.data?.widgetId !== widgetId) return; if (e.data.type === 'epilaniya:gift-wheel:ready') {ready=true; init();} if (e.data.type === 'epilaniya:gift-wheel:close') hide(); });
  async function bootstrap() { const controller = new AbortController(), timer = setTimeout(()=>controller.abort(),15000); try { const r=await fetch(`${api}/public/gift-wheel/v1/${encodeURIComponent(widgetId)}/bootstrap`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',credentials:'omit',cache:'no-store',signal:controller.signal}); const d=await r.json(); if (!r.ok || !d.config || typeof d.session !== 'string') throw Error(); config=d.config; session=d.session; return true; } catch { return false; } finally {clearTimeout(timer);} }
  launch.addEventListener('click', async () => { const turn=++active; if (!dialog.open) dialog.showModal(); loading.hidden=false; close.hidden=false; loading.textContent='Загружаем колесо подарков…'; if (frame) frame.hidden=true; if (!await bootstrap()) {if(turn===active && dialog.open) loading.textContent='Не удалось загрузить колесо. Закройте окно и попробуйте снова.'; return;} if(turn!==active || !dialog.open) return; if (!frame) {frame=document.createElement('iframe'); frame.title='Колесо подарков'; frame.hidden=true; frame.sandbox='allow-scripts allow-same-origin allow-forms allow-popups'; frame.src=`${base}${path}/gift-wheel?widget=${encodeURIComponent(widgetId)}&api=${encodeURIComponent(api)}#${encodeURIComponent(location.origin)}`; dialog.insertBefore(frame,close);} init(); });
  void bootstrap().then(ok => { if (!ok || config.enabled !== true) return; if (/^#[0-9a-f]{6}$/i.test(config.accentColor || '')) { launch.style.background = config.accentColor; const rgb=[1,3,5].map(i=>parseInt(config.accentColor.slice(i,i+2),16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4); launch.style.color=rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722>.179?'#000':'#fff'; } if (typeof config.buttonText === 'string' && config.buttonText.trim()) launch.textContent = config.buttonText; const pages=Array.isArray(config.pages)?config.pages:[]; if (pages.length && !pages.some(p => typeof p === 'string' && p.startsWith('/') && location.pathname.startsWith(p.replace(/\*$/, '')))) return; const delay=Math.max(0,Number(config.delaySeconds)||0)*1000; const remaining=Math.max(0,dismissed()+Math.max(0,Number(config.redisplayHours)||0)*3600000-Date.now()); setTimeout(()=>{launch.hidden=false;},Math.max(delay,remaining)); });
})();
