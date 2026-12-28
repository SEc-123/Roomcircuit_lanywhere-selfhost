import {gameArt} from './game-art.js';
import {icons} from './icons.js';
import * as chats from './chat.js';
import * as plans from './plans.js';
import * as settings from './settings.js';
import * as home from './home.js';

const $=id=>document.getElementById(id);
const read=(key,def)=>{try{return localStorage.getItem('rc.'+key)||def;}catch{return def;}};
function save(key,value){try{localStorage.setItem('rc.'+key,value);}catch{}}
const language=read('language','auto');
const locale=mode=>mode==='auto'?(/^zh\b/i.test(navigator.language)?'zh':'en'):mode;
const state={language,lang:locale(language),autoTranslate:read('translate','1')==='1',online:false,me:null,
    rooms:[],events:[],games:[],waiting:[],wants:[],follows:[],devices:[],push:{},social:{conversations:[],incoming:[]}};
const t=(zh,en)=>state.lang==='zh'?zh:en;
const esc=value=>String(value??'').replace(/[&<>"']/g,s=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]));
const icon=(name,size=20)=>`<svg width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true">${icons[name]||icons.circle}</svg>`;
const known=g=>state.games.find(x=>g?.app&&x.app===g.app)||state.games.find(x=>x.game===g?.game);
function gameName(obj){
    const g=obj||{},k=known(g)||{};
    const name=state.lang==='zh'?(g.zh||k.zh||g.en||k.en):(g.en||k.en||g.zh||k.zh);
    return name||g.name||t('游戏名未提供','Unlisted game');
}
const normalize=text=>String(text).normalize('NFKD').toLowerCase().replace(/[\p{Mark}\p{P}\p{S}\s]/gu,'');
function matchGames(term=''){
    const parts=String(term).trim().split(/\s+/).map(normalize).filter(Boolean);
    return state.games.filter(g=>{
        const entry=normalize([g.zh,g.en,g.game,g.app].join(' '));
        const aliases=[['pokemon','宝可梦 精灵宝可梦 口袋妖怪 pm'],['animalcrossing','动森 acnh'],['mariokart','马车 马里奥赛车 马车8 mk8'],['worldwideclassics','世界51 51大全'],['dyinglight','消失的光芒 消光']].filter(([k])=>entry.includes(k)).map(([,v])=>v);
        return parts.every(p=>(entry+normalize(aliases.join(' '))).includes(p));
    });
}
function art(obj){
    const name=normalize(gameName(obj)+' '+(known(obj)?.en||''));
    return gameArt(name,obj?.app||obj?.game);
}
function date(seconds) {
    const v=new Date(seconds*1000), today=new Date(), tomorrow=new Date();
    tomorrow.setDate(tomorrow.getDate()+1);
    const d=v.toDateString()===today.toDateString()?t('今天','Today'):v.toDateString()===tomorrow.toDateString()?t('明天','Tomorrow'):v.toLocaleDateString(t('zh-CN','en'),{month:'short',day:'numeric'});
    return d+' '+v.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
}
let timer;
function toast(msg){
    const node=$('toast');node.hidden=false;node.textContent=msg;
    clearTimeout(timer);timer=setTimeout(()=>{node.hidden=true;},3100);
}
function choose(title,items){
    const dialog=$('sheet');
    if(dialog.open)dialog.close();
    return new Promise(resolve=>{
        dialog.innerHTML=`<h2>${esc(title)}</h2><form method="dialog">${items.map((v,i)=>`<button value="${i}" class="action ${v.strong?'accent':''}">${esc(v.name)}</button>`).join('')}<button value="cancel" class="action subtle">${t('取消','Cancel')}</button></form>`;
        dialog.returnValue='cancel';
        dialog.onclose=()=>{dialog.onclose=null;resolve(items[dialog.returnValue]?.id??null);};
        dialog.showModal();
    });
}
const confirm=msg=>choose(msg,[{id:'ok',name:t('确认','Confirm'),strong:true}]).then(x=>x==='ok');
const listeners=new Set();
let page=null,path='',onlineWS=false,ws,wsTimer,retry=1000,sequence=0,ctx;
let queued=null,activeRefresh=null,reconnectTimer,mutation=false;
function signal(data){
    chromeUI();
    page?.update?.(data);
    for(const fn of listeners)fn(data);
}
function langUpdate(){
    document.documentElement.lang=t('zh-CN','en');
    document.title=t('RoomCircuit · 联机大厅','RoomCircuit · Play together');
}
function errorText(err){
    const en={expired:'Identity changed. Reload and try again.',offline:'Lobby unavailable. Please retry.',
        RATE_LIMITED:'Too many requests. Please wait.',ROOM_UNAVAILABLE:'Room no longer available.',
        DEVICE_NOT_FOUND:'Console no longer linked.',rate_limited:'Slow down and retry.',server_error:'Service unavailable.'};
    return t(err.message||'操作失败，请重试。',en[err.code]||'Unable to process your request. Please retry.');
}
async function request(data,signal) {
    const headers={'X-RoomCircuit':'1','X-RC-Lang':state.lang};
    const init={headers,credentials:'same-origin',cache:'no-store',signal};
    if(data){
        headers['Content-Type']='application/json';
        headers['X-RC-User']=state.me?.id||'';
        init.method='POST';init.body=JSON.stringify(data);
    }
    const res=await fetch(data?'/api/community':'/api/community/bootstrap',init);
    let obj;
    try{obj=await res.json();}catch{obj={error:'server_error'};}
    if(!res.ok || obj.error) throw Object.assign(new Error(obj.message||t('无法连接服务器','Server unavailable')),{status:res.status,code:obj.error});
    return obj;
}
async function subscription(){
    try {return await (await navigator.serviceWorker?.getRegistration())?.pushManager.getSubscription();}catch{return null;}
}
async function api(action,payload={}) {
    const auth=action.startsWith('auth.');
    if(mutation)throw new Error(t('账号正在切换','Switching accounts'));
    const owner=state.me?.id;
    if(auth){ mutation=true;sequence++; }
    try{
        const sub=auth?await subscription():null;
        const data=await request({action,payload,endpoint:sub?.endpoint});
        if(auth){
            resetPrivateState();
            if(sub&&(data.user?.id!==owner||action==='auth.logoutAll'||action==='auth.changePassword'))
                await sub.unsubscribe().catch(()=>{});
            mutation=false;
            bus?.postMessage('identity');
            await boot();
        } else if(state.me?.id!==owner)throw new Error(t('账号已切换','Account changed'));
        return data;
    } catch(e){
        if(e.status===401&&e.code==='expired')queueSync(10);
        throw e;
    } finally{if(auth)mutation=false;}
}
function resetPrivateState(){
    // Invalidate any snapshot still in flight before another profile can render.
    sequence++;
    disconnect();
    page?.destroy?.();page=null;ctx=null;
    state.me=null;
    $('view').innerHTML=`<div class="splash"><progress aria-label="${t('正在连接','Connecting')}"></progress></div>`;
    $('nav').hidden=$('mast').hidden=true;
    if($('sheet').open)$('sheet').close();
    state.social={friends:[],conversations:[],incoming:[]};state.push={};
    state.devices=[];state.events=[];state.wants=[];state.follows=[];
}
async function refresh(){
    const mine=++sequence;
    const result=await request();
    if(mine!==sequence || mutation)return state;
    const switched=Boolean(state.me&&state.me.id!==result.me.id);
    if(switched)resetPrivateState();
    Object.assign(state,result,{loadedAt:Date.now()});
    langUpdate();
    if(!page||switched)renderPage();else signal({type:'sync'});
    clearTimeout(reconnectTimer);
    socket();
    return state;
}
async function refreshSocial(type='social'){
    if(activeRefresh)return activeRefresh;
    const me=state.me?.id;
    activeRefresh=(async()=>{
        const [social,push]=await Promise.all([api('social.list'),api('push.get')]);
        if(me&&me===state.me?.id){ Object.assign(state,{social,push});signal({type}); }
    })().finally(()=>{activeRefresh=null;});
    return activeRefresh;
}
function queueSync(delay=200){
    if(queued)return;
    queued=setTimeout(async()=>{
        queued=null;
        if(mutation)return;
        if(!page)return boot();
        try{await refresh();}
        catch{state.online=false;state.rooms=[];signal({type:'lobby'});}
    },delay);
}
let socialDelay,pushPending=false;
function disconnect(){
    const old=ws;ws=null;clearTimeout(wsTimer);onlineWS=false;old?.close();
    clearTimeout(socialDelay);socialDelay=null;pushPending=false;
}
function socket(){
    if(!state.me||ws||mutation)return;
    clearTimeout(wsTimer);
    const client=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/socket');ws=client;
    client.onmessage=({data})=>{
        if(client!==ws)return;
        let event;try{event=JSON.parse(data);}catch{return;}
        if(event.type==='connected'){
            retry=1000;onlineWS=true;chromeUI();return;
        }
        if(['chat','social','push'].includes(event.type)){
            if(event.type==='chat')signal(event);
            if(event.type==='push')pushPending=true;
            if(!socialDelay)socialDelay=setTimeout(async()=>{
                // A notice that arrived mid-request needs a newer snapshot.
                if(activeRefresh)await activeRefresh.catch(()=>{});
                if(client!==ws)return;
                const type=pushPending?'push':'social';
                socialDelay=null;pushPending=false;
                refreshSocial(type).catch(()=>queueSync());
            },120);
        }else queueSync();
    };
    client.onclose=e=>{
        if(client!==ws)return;
        disconnect();chromeUI();
        if(e.code===4001){resetPrivateState();queueSync(1);return;}
        wsTimer=setTimeout(socket,retry);
        retry=Math.min(30000,retry*1.8);
    };
}
async function sendRoom(room){
    const list=(await api('device.list')).devices;
    if(!list.length){go('devices');return;}
    const id=await choose(t('发送到 Switch','Send to Switch'),list.map(d=>({name:d.name,id:d.id,strong:true})));
    if(!id)return;
    try{
        await api('device.send',{deviceId:id,roomId:room.id});
        toast(t('已发送，请在 Switch 的「手机」中确认','Sent. Confirm in Phone on Switch.'));
    }catch(err){toast(errorText(err));queueSync();}
}
function route(){
    try{return decodeURIComponent(location.hash.slice(1))||'hall';}catch{return 'hall';}
}
function go(p){
    if(!p||p===path)return;
    if(!/^(hall|plan|chat|messages|friends|alerts|account|room|event|settings|devices|games)(\/[A-Za-z0-9_:/-]+)?$/.test(p))return;
    history.pushState({rc:true},'', '/#'+p);navigate();
}
function back(fallback='hall'){
    if(history.state?.rc)history.back();
    else{history.replaceState(null,'','/#'+fallback);navigate();}
}
let previousBrand='',previousTabs='';
function chromeUI(){
    if(!state.me||!page)return;
    const nav=$('nav'),mast=$('mast');
    const top=['hall','plan','messages','settings'].includes(path);
    nav.hidden=mast.hidden=!top;
    const count=Number(state.push?.unread||0);
    const badge=n=>n>0?`<b class="badge">${n>99?'99+':n}</b>`:'';
    const can=state.online&&onlineWS;
    const total=(state.social?.incoming?.length||0)+(state.social?.conversations||[]).reduce((n,c)=>n+(c.muted||c.channel==='hall'?0:c.unread||0),0);
    const hallUnread=state.social?.conversations?.find(c=>c.channel==='hall'&&!c.muted)?.unread||0;
    const focused=document.activeElement;
    const active=focused?.closest('#nav, #mast');
    const brand=`<div class="brand"><img src="/logo.svg" width="27" height="27" alt="">RoomCircuit<i class="live-dot ${can?'up':''}" aria-label="${can?t('已连接','Connected'):t('正在连接','Connecting')}"></i></div>
    <button data-go="devices" aria-label="${t('我的主机','My consoles')}" class="iconbtn">${icon('gamepad-2',22)}${state.devices?.length?'<i class="linked"></i>':''}</button>
    <button data-go="alerts" aria-label="${t('通知','Notifications')}" class="iconbtn">${icon('bell',21)}${badge(count)}</button>`;
    const tabs=[['hall','panels-top-left',t('房间','Rooms')],['plan','calendar-days',t('约局','Plans')],['chat','messages-square',t('大厅','Chat'),hallUnread],['messages','inbox',t('消息','Inbox'),total],['settings','settings',t('设置','Settings')]].map(([k,i,n,b])=>`<button data-go="${k}" ${k===path?'aria-current="page"':''}><span>${icon(i,21)}${badge(b)}</span>${n}</button>`).join('');
    // A heartbeat must not steal focus or cancel a tap on the navigation.
    if(brand!==previousBrand){mast.innerHTML=brand;previousBrand=brand;}
    if(tabs!==previousTabs){nav.innerHTML=tabs;previousTabs=tabs;}
    if(active && !focused.isConnected && !active.hidden)
        active.querySelector('[data-go="'+focused.dataset.go+'"]')?.focus({preventScroll:true});
}
function renderPage(){
    if(!state.me)return;
    page?.destroy?.();
    if($('sheet').open)$('sheet').close();
    const el=document.createElement('section');
    path=route();
    let owner=home;
    const thread=path==='chat'||path.startsWith('chat/');
    if(thread||['messages','friends'].includes(path))owner=chats;
    else if(path==='plan'||path.startsWith('plan/')||path.startsWith('event/'))owner=plans;
    else if(['settings','alerts','account','devices'].includes(path)||path.startsWith('pair='))owner=settings;
    else if(path!=='hall'&&path!=='games'&&!/^room\/[a-f0-9]{32}$/.test(path))path='hall';
    const top=['hall','plan','messages','settings'].includes(path);
    el.className=thread?'thread-frame':top?'frame page':'frame detail';
    $('view').replaceChildren(el);
    const current=ctx={el,path,state,t,esc,icon,art,gameName,matchGames,date,api,go,back,refresh,refreshSocial,sendRoom,toast,confirm,errorText,
        invite:card=>chats.inviteFriend(current,card),openUser:user=>chats.openUser(current,user),
        gather:name=>{
            go('chat');
            const input=$('view').querySelector('textarea[name=text]');
            if(input&&!input.value){
                input.value=t('现在有人一起玩'+name+'吗？','Anyone up for '+name+' now?');
                input.dispatchEvent(new Event('input',{bubbles:true}));
                input.focus();
            }
        },
        onChange:cb=>{listeners.add(cb);return ()=>listeners.delete(cb);},
        setLanguage:lang=>{if(!['auto','zh','en'].includes(lang))return;save('language',lang);state.language=lang;state.lang=locale(lang);langUpdate();renderPage();queueSync();},
        setAutoTranslate:v=>{state.autoTranslate=Boolean(v);save('translate',v?'1':'0');}
    };
    const mounted=owner.mount(current);
    page=typeof mounted==='function'?{destroy:mounted}:mounted||{};
    chromeUI();
}
function navigate(){
    if(!state.me)return;
    renderPage();window.scrollTo(0,0);
}
for(const element of [$('nav'),$('mast')])element.onclick=e=>{const n=e.target.closest('[data-go]');if(n)go(n.dataset.go);};
window.addEventListener('hashchange',()=>{if(route()!==path)navigate();});
window.addEventListener('popstate',()=>{if(route()!==path)navigate();});
const bus=globalThis.BroadcastChannel?new BroadcastChannel('rc-identity'):null;
if(bus)bus.onmessage=()=>{resetPrivateState();queueSync(10);};
window.addEventListener('online',()=>{socket();queueSync(10);});
window.addEventListener('pageshow',e=>{if(e.persisted){resetPrivateState();queueSync(5);}});
document.addEventListener('visibilitychange',()=>{if(!document.hidden){socket();queueSync(30);}});
setInterval(()=>{if(!document.hidden)queueSync(30);},15000);
if('serviceWorker' in navigator){
    navigator.serviceWorker.register('/sw.js').catch(()=>{});
    navigator.serviceWorker.addEventListener('message',e=>{
        if(e.data?.kind!=='notification'||typeof e.data.path!=='string'||!e.data.path.startsWith('/#'))return;
        try{ go(decodeURIComponent(e.data.path.slice(2))); }
        catch{ go('alerts'); }
        queueSync();
    });
}
async function boot(){
    if(page||mutation)return;
    clearTimeout(reconnectTimer);
    langUpdate();
    try{
        if(navigator.locks)await navigator.locks.request('rc-guest-start',()=>{if(!page&&!mutation)return refresh();});
        else await refresh();
    }catch{
        if(page||mutation)return;
        $('view').innerHTML=`<div class="splash"><img src="/logo.svg" width="62" height="62" alt=""><strong>${t('暂时连不上大厅','Lobby unavailable')}</strong><button class="action" id="retry">${t('重新连接','Reconnect')}</button></div>`;
        $('retry').onclick=boot;
        clearTimeout(reconnectTimer);
        reconnectTimer=setTimeout(boot,7000);
    }
}
boot();
