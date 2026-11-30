'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

type Config = { parentOrigins:string[]; enabled:boolean; version: string | number; title: string; text: string; buttonText: string; prizes: {id:string; label:string}[]; validityDays: number; maxAttempts: number; attemptPeriod: string; attemptWindowDays: number; redisplayHours:number; delaySeconds:number; pages:string[]; afterWinText:string; policyUrl?:string; consents:{id:string; text:string; url?:string; required:boolean}[]; accentColor:string };
type Gift = {code:string; prizeId:string; label:string; expiresAt:string; state:string; afterWinText:string};
type Pending = {key:string; body:string};
type Attribution = Record<string,string>;

function safeLink(value?: string) { try { const u = new URL(value || '', window.location.href); return ['http:', 'https:'].includes(u.protocol) ? u.href : undefined; } catch { return undefined; } }
function origin(value: string) { try { const u = new URL(value || window.location.origin); return ['http:', 'https:'].includes(u.protocol) && u.origin === u.href.replace(/\/$/, '') ? u.origin : ''; } catch { return ''; } }
function accessibleTheme(value?:string) {
  const accent=/^#[0-9a-f]{6}$/i.test(value || '') ? value! : '#85504a';
  const rgb=[1,3,5].map(i=>parseInt(accent.slice(i,i+2),16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
  const light=rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;
  return {'--gw-accent':accent,'--gw-on-accent':light>.179?'#000000':'#ffffff','--gw-accent-text':light<.16?accent:'#302b29'} as React.CSSProperties;
}
function storageGet(key:string) { try { return sessionStorage.getItem(key); } catch { return null; } }
function storageSet(key:string, value:string) { try { sessionStorage.setItem(key,value); return true; } catch { return false; } }
function storageRemove(key:string) { try { sessionStorage.removeItem(key); } catch {} }

export function GiftWheel({widget, api}: {widget:string; api:string}) {
  const [config,setConfig] = useState<Config|null>(null), [session,setSession] = useState('');
  const [firstName,setName] = useState(''), [phone,setPhone] = useState(''), [website,setWebsite] = useState(''), [consents,setConsents] = useState<Record<string,boolean>>({});
  const [attribution,setAttribution] = useState<Attribution>({}), [pending,setPending] = useState<Pending|null>(null), [gift,setGift] = useState<Gift|null>(null);
  const [message,setMessage] = useState(''), [busy,setBusy] = useState(false), [rotation,setRotation] = useState(0), [storageOk,setStorageOk] = useState(true), [copied,setCopied] = useState(false), [animating,setAnimating] = useState(false), [mounted,setMounted] = useState(false);
  const alive = useRef(true), controller = useRef<AbortController|null>(null), pendingRef = useRef<Pending|null>(null), busyRef = useRef(false), rotationRef = useRef(0);
  const apiOrigin = typeof window === 'undefined' ? '' : origin(api);
  const key = `epilaniya-gift-wheel:${apiOrigin}:${widget}`;
  const endpoint = `${apiOrigin}/public/gift-wheel/v1/${encodeURIComponent(widget)}`;
  const embedded = typeof window !== 'undefined' && window.parent !== window;
  let parentOrigin = '';
  if (typeof window !== 'undefined' && embedded) { try { parentOrigin = origin(decodeURIComponent(window.location.hash.slice(1))); } catch {} }
  const bootstrap = useCallback(async () => {
    const c = new AbortController(); controller.current = c;
    const timer = setTimeout(() => c.abort(), 15000);
    try {
      const response = await fetch(`${endpoint}/bootstrap`, {method:'POST', headers:{'Content-Type':'application/json'}, body:'{}', credentials:'omit', cache:'no-store', signal:c.signal});
      const data = await response.json();
      if (!response.ok || !data.config || typeof data.session !== 'string') throw Error(data.error?.message || 'Не удалось загрузить колесо.');
      if (embedded && (!parentOrigin || !Array.isArray(data.config.parentOrigins) || !data.config.parentOrigins.includes(parentOrigin))) throw Error('Этот сайт не может использовать форму.');
      if (alive.current) {setConfig(data.config); setSession(data.session);}
      return data.session as string;
    } finally { clearTimeout(timer); if (controller.current === c) controller.current = null; }
  }, [endpoint, embedded, parentOrigin]);
  useEffect(() => {
    alive.current = true; setMounted(true);
    if (!/^[\w-]{1,80}$/.test(widget) || !apiOrigin) {setMessage('Не указан корректный адрес виджета.'); return () => {alive.current=false;};}
    try { const saved = storageGet(key); if (saved) { const data = JSON.parse(saved); if (data.pending?.key && data.pending?.body) {pendingRef.current=data.pending; setPending(data.pending);} if (data.gift?.code) setGift(data.gift); } } catch { storageRemove(key); }
    const onMessage = (event:MessageEvent) => {
      if (!parentOrigin || event.origin !== parentOrigin || event.source !== window.parent || event.data?.type !== 'epilaniya:gift-wheel:init' || event.data.widgetId !== widget || event.data.api !== apiOrigin) return;
      const input = event.data.attribution; if (input && typeof input === 'object') { const clean:Attribution = {}; for (const name of ['utmSource','utmMedium','utmCampaign','utmContent','utmTerm','rawSource']) if (typeof input[name] === 'string' && input[name].length <= 200) clean[name]=input[name]; setAttribution(clean); }
    };
    const onKey = (event:KeyboardEvent) => { if (event.key === 'Escape' && embedded && parentOrigin) { event.preventDefault(); window.parent.postMessage({type:'epilaniya:gift-wheel:close',widgetId:widget},parentOrigin); } };
    window.addEventListener('message',onMessage); window.addEventListener('keydown',onKey);
    if (embedded && parentOrigin) window.parent.postMessage({type:'epilaniya:gift-wheel:ready',widgetId:widget}, parentOrigin);
    bootstrap().catch(() => {if (alive.current) setMessage('Не удалось загрузить колесо. Обновите страницу и попробуйте снова.');});
    return () => {alive.current=false; controller.current?.abort(); window.removeEventListener('message',onMessage); window.removeEventListener('keydown',onKey);};
  }, [widget, apiOrigin, key, bootstrap, embedded, parentOrigin]);
  const persist = (p:Pending|null, g:Gift|null) => { setStorageOk(storageSet(key, JSON.stringify({pending:p,gift:g}))); };
  async function submitSpin(p:Pending) {
    if (busyRef.current) return;
    busyRef.current=true; setBusy(true); setMessage('');
    try {
      // Renewal on every retry keeps the body and idempotency key unchanged.
      const currentSession = pendingRef.current === p && session ? session : await bootstrap();
      const c = new AbortController(); controller.current = c; const timer=setTimeout(()=>c.abort(),15000);
      let response:Response;
      try {response = await fetch(`${endpoint}/spin`, {method:'POST',headers:{'Content-Type':'application/json','X-Widget-Session':currentSession,'Idempotency-Key':p.key},body:p.body,credentials:'omit',cache:'no-store',signal:c.signal});} finally {clearTimeout(timer); if (controller.current===c) controller.current=null;}
      const data = await response.json();
      if (!alive.current) return;
      if (data.ok === true && data.gift?.code && data.gift?.prizeId) {
        const won:Gift=data.gift; const index=config?.prizes.findIndex(x=>x.id===won.prizeId) ?? -1;
        persist(null,won); pendingRef.current=null; setPending(null);
        if (index < 0 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) setGift(won);
        else { const count=config!.prizes.length; const next=rotationRef.current + 1800 + ((360 - ((rotationRef.current + 1800 + (index + .5)*360/count) % 360)) % 360); rotationRef.current=next; setRotation(next); setAnimating(true); window.setTimeout(()=>{if(alive.current) {setGift(won); setAnimating(false);}}, 3000); }
      } else if (data.ok === false && ((response.status >= 400 && response.status < 500 && ['GIFT_CONFIG_CHANGED','GIFT_ATTEMPTS_EXCEEDED','INVALID_PUBLIC_FIELDS','CONSENT_REQUIRED','INVALID_PHONE','GIFT_REJECTED'].includes(data.error?.code)) || (response.status === 503 && data.error?.code === 'GIFT_DISABLED'))) {
        pendingRef.current=null; setPending(null); persist(null,null); setMessage(data.error.message || 'Не удалось получить подарок. Проверьте данные.');
        if (data.error.code === 'GIFT_CONFIG_CHANGED' || data.error.code === 'GIFT_DISABLED') {
          setConfig(null); setSession('');
          try { await bootstrap(); } catch { if (alive.current) setMessage('Не удалось обновить настройки. Обновите страницу и попробуйте снова.'); }
        }
      } else {setSession(''); throw Error('unknown');}
    } catch { if (alive.current) {setSession(''); setMessage('Ответ не получен. Возможно, подарок уже выдан. Повторите запрос: данные и ключ сохранятся.');} }
    finally {busyRef.current=false; if (alive.current) setBusy(false);}
  }
  function onSubmit(e:React.FormEvent<HTMLFormElement>) {
    e.preventDefault(); if (!config || !config.enabled || pendingRef.current || busyRef.current || animating) return;
    const body=JSON.stringify({configVersion:config.version,customer:{firstName:firstName.trim(),phone:phone.trim()},consents,attribution,website});
    const p={key:crypto.randomUUID(),body}; pendingRef.current=p; setPending(p); persist(p,null); void submitSpin(p);
  }
  const close = () => {if (embedded && parentOrigin) window.parent.postMessage({type:'epilaniya:gift-wheel:close',widgetId:widget},parentOrigin);};
  const colors=['#f7d8c5','#e6ecdd','#f7e9b6','#d9e5e9','#ecd8de','#e5ddf0'];
  const gradient=config?.prizes?.length ? `conic-gradient(${config.prizes.map((_,i)=>`${colors[i%colors.length]} ${i*100/config.prizes.length}% ${(i+1)*100/config.prizes.length}%`).join(',')})` : '#f7e9b6';
  return <main className="gw" style={accessibleTheme(config?.accentColor)}>
    {mounted && embedded && <button className="gw-close" onClick={close} aria-label="Закрыть колесо подарков">×</button>}
    {!config ? <div className="gw-loading" role={message?'alert':'status'}>{message || 'Загружаем колесо подарков…'}</div> : <div className="gw-layout">
      <section className="gw-visual" aria-label="Колесо подарков"><span className="gw-eyebrow">ПОДАРОК ДЛЯ ВАС</span><div className="gw-wheel-wrap"><div className="gw-pointer"/><div className="gw-wheel" style={{background:gradient,transform:`rotate(${rotation}deg)`}} aria-hidden="true">{config.prizes.map((p,i)=><span key={p.id} style={{transform:`rotate(${(i+.5)*360/config.prizes.length}deg)`}}><b>{p.label}</b></span>)}<div className="gw-hub">✦</div></div></div><p className="gw-caption">Пусть удача будет на вашей стороне</p></section>
      <section className="gw-content"><span className="gw-overline">КОЛЕСО ПОДАРКОВ</span>{gift ? <><h1>Ваш подарок!</h1><p className="gw-prize" role="status" aria-live="polite">{gift.label}</p><p>{gift.afterWinText || config.afterWinText}</p><div className="gw-code"><span>Ваш промокод</span><strong>{gift.code}</strong><button type="button" onClick={async()=>{try {await navigator.clipboard.writeText(gift.code); setCopied(true);} catch {setMessage('Не удалось скопировать. Выделите код и скопируйте его вручную.');}}}>{copied?'Скопировано':'Скопировать'}</button></div><p>Действует до {new Date(gift.expiresAt).toLocaleString('ru-RU')}</p></> : <><h1>{config.title}</h1><p className="gw-intro">{config.text}</p>{!config.enabled && !pending ? <p role="status">Акция временно недоступна.</p> : <form onSubmit={onSubmit}><fieldset disabled={busy || animating || !!pending}><div className="gw-honeypot" aria-hidden="true"><label>Сайт<input name="website" tabIndex={-1} autoComplete="off" value={website} onChange={e=>setWebsite(e.target.value)} /></label></div><label>Ваше имя<input name="firstName" autoComplete="given-name" required maxLength={80} value={firstName} onChange={e=>setName(e.target.value)} /></label><label>Телефон<input name="phone" type="tel" autoComplete="tel" required maxLength={30} value={phone} onChange={e=>setPhone(e.target.value)} /></label>{(config.consents || []).map(c=><label className="gw-consent" key={c.id}><input type="checkbox" required={c.required} checked={!!consents[c.id]} onChange={e=>setConsents({...consents,[c.id]:e.target.checked})}/><span>{c.text} {safeLink(c.url) && <a href={safeLink(c.url)} target="_blank" rel="noreferrer">Подробнее</a>}</span></label>)}</fieldset>{pending ? <button className="gw-primary" type="button" disabled={busy} onClick={()=>void submitSpin(pending)}>{busy?'Проверяем…':'Повторить запрос'}</button> : <button className="gw-primary" disabled={busy || animating} type="submit">{busy || animating?'Крутим…':config.buttonText}</button>}</form>}{safeLink(config.policyUrl) && <a className="gw-policy" href={safeLink(config.policyUrl)} target="_blank" rel="noreferrer">Политика конфиденциальности</a>}</>}
      {message && <p className="gw-message" role="alert">{message}</p>}{!storageOk && pending && <p role="status">Браузер не сохраняет данные сессии. Не закрывайте страницу до получения результата: после закрытия восстановить запрос здесь не получится.</p>}
      </section></div>}
  </main>;
}
