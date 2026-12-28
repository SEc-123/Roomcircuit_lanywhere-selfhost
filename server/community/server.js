'use strict';
// SPDX-License-Identifier: GPL-2.0-only
// The game process owns network state. Only this loopback sidecar serves browsers.
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { WebSocketServer, WebSocket } = require('ws');
const { createIdentity } = require('./identity');
const { createDevices } = require('./devices');
const { createPush } = require('./push');
const { createSocial } = require('./social');
const { createTranslator } = require('./translate');
const { createPlans } = require('./plans');
const { createActivity } = require('./activity');

const mime = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8',
    '.css':'text/css; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png',
    '.webmanifest':'application/manifest+json', '.txt':'text/plain; charset=utf-8' };
const fail = (status,code,message) => { throw Object.assign(new Error(message), {status,code}); };
const record = obj => obj && typeof obj === 'object' && !Array.isArray(obj);
const security = {
    'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'self'",
    'X-Content-Type-Options':'nosniff', 'X-Frame-Options':'DENY', 'Referrer-Policy':'no-referrer',
    'Permissions-Policy':'camera=(), microphone=(), geolocation=()', 'Cache-Control':'no-store'
};
function answer(res, status, type, data, headerOnly=false) {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {...security,'Content-Type':type, 'Content-Length':Buffer.byteLength(data)});
    res.end(headerOnly ? undefined : data);
}
function consoleReply(res, status, body) {
    const lines = Object.entries(body).map(([k,v]) => k+'='+v);
    if (lines.some(v=>/[\x00-\x1f\x7f]/.test(v))) throw Error('invalid console frame');
    const data = lines.join('\n')+'\n';
    if (Buffer.byteLength(data)>1023) throw Error('oversized console frame');
    answer(res,status,mime['.txt'],data);
}
const json = (res,data,status=200) => answer(res,status,'application/json; charset=utf-8',JSON.stringify(data));
async function bodyOf(req) {
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')
        fail(415,'format','请使用 JSON。');
    if (req.headers['content-encoding']) fail(415,'format','不支持压缩请求。');
    const chunks=[];
    let count=0;
    for await (const chunk of req) {
        count+=chunk.length;
        if (count>16384) fail(413,'too_large','请求过长。');
        chunks.push(chunk);
    }
    try {
        const obj=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
        if (record(obj)) return obj;
    } catch {}
    fail(400,'invalid','请求格式有误。');
}
function budgets(now) {
    const buckets=new Map();
    return function allow(key,limit,period=60000) {
        const time=now();
        if (!buckets.has(key) && buckets.size>=12000) {
            for(const [k,b] of buckets) if(b.until<=time) buckets.delete(k);
            if (buckets.size>=12000) return false;
        }
        const b=buckets.get(key);
        if(!b || b.until<=time) { buckets.set(key,{until:time+period,count:1});return true; }
        return ++b.count<=limit;
    };
}
function createCommunity({env=process.env,now=Date.now,send,plansFactory=createPlans,
    translator=createTranslator({env}),logger=console,background=true}={}) {
    const port=Number(env.PORT || 11465);
    const base=new URL(env.ROOMCIRCUIT_ORIGIN || 'http://127.0.0.1:'+port);
    const secure=base.protocol==='https:';
    const relayKey=env.ROOMCIRCUIT_COMMUNITY_KEY;
    if ((!secure && !['127.0.0.1','localhost'].includes(base.hostname)) || !/^https?:$/.test(base.protocol)
        || base.username || base.password || base.pathname!=='/' || base.search || base.hash ||
        !Number.isSafeInteger(port) || port<1 || port>65535 || !/^[a-zA-Z0-9_-]{32,128}$/.test(relayKey||''))
        throw Error('Invalid community configuration');
    const file=env.ROOMCIRCUIT_DB || path.join(__dirname,'state','community.sqlite');
    if (file!==':memory:') fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    const db=new DatabaseSync(file);
    if(file!==':memory:') fs.chmodSync(file,0o600);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL');
    const allow=budgets(now);
    const ws=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:512});
    const sockets=new Map();
    const timers=[];
    let closing=false;
    let devices,activity;
    const identity=createIdentity(db,{secureCookies:secure,now,onRevokeAll(id){devices.revokeAll(id);push.logout(id);}});
    const {getUser,findUser}=identity;
    db.exec(`CREATE TABLE IF NOT EXISTS community_prefs(
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, lang TEXT NOT NULL CHECK(lang IN ('en','zh')));`);
    const language=db.prepare('SELECT lang FROM community_prefs WHERE user_id=?');
    const setLanguage=db.prepare('INSERT INTO community_prefs VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET lang=excluded.lang WHERE lang<>excluded.lang');
    const local=(id,zh,en)=>language.get(id)?.lang==='zh'?zh:en;
    function deliver(socket,packet) {
        if(socket.readyState!==WebSocket.OPEN) return;
        const meta=sockets.get(socket);
        if(!meta||identity.current(meta.req)?.id!==meta.id) return socket.close(4001,'Session changed');
        if(socket.bufferedAmount>65536) return socket.terminate();
        socket.send(JSON.stringify(packet));
    }
    function emit(packet,id=null) {
        for(const [sock,meta] of sockets) if(!id || meta.id===id) deliver(sock,packet);
    }
    function changed() {
        if (closing) return;
        emit({type:'plans'});
    }
    const plans=plansFactory({db,getUser,relayUrl:env.ROOMCIRCUIT_RELAY_URL||'http://127.0.0.1:11464',
        relayKey,relayOrigin:env.ROOMCIRCUIT_WEB_ORIGIN,now,onChange:changed});
    const push=createPush({db,now,env,send});
    devices=createDevices({db,getUser,getRoom:id=>plans.getRoom(id),now});
    const view=(kind,id)=>kind==='room'?plans.getRoom(id):kind==='event'?plans.getEvent(id):null;
    const accessible=(_user,kind,id)=>Boolean(view(kind,id));
    const social=createSocial({db,getUser,findUser,canChat:accessible,canShare:accessible,now});
    function notify(id,notice) {
        if(closing) return;
        const pending=push.notify(id,notice).then(out=>{
            if(out?.failed)logger.warn('web push: delivery unavailable');
            return out;
        }).catch(()=>logger.warn('web push: delivery error'));
        emit({type:'push'},id);
        return pending;
    }
    activity=createActivity({db,plans,emit,notify,now});
    function snapshot(me) {
        const feed=plans.snapshot(me.id);
        return {...feed, ...activity.snapshot(me.id,feed), me,
            social:social.execute(me.id,'social.list',{}), push:push.execute(me.id,'push.get',{}),
            devices:devices.execute(me.id,'device.list',{}).devices};
    }
    function chatUpdate(id,result,recalled) {
        if(result.duplicate) return;
        const {message:m,recipientId}=result;
        const channel=m.channel;
        const targets=new Set([id,...Array.from(sockets.values(),x=>x.id)]);
        if(recipientId) targets.add(recipientId);
        const members=new Set();
        if(!recipientId && channel!=='hall') {
            for(const row of db.prepare('SELECT user_id FROM social_state WHERE channel=? AND updated_at>? ORDER BY updated_at DESC LIMIT 500')
                .all(channel,now()-7*86400000)) { targets.add(row.user_id);members.add(row.user_id); }
        }
        for(const target of targets) {
            const state=social.delivery(target,id,channel);
            if(!state) continue;
            emit({type:'chat',channel:state.channel},target);
            if(target===id||state.muted||recalled||channel==='hall'||(!recipientId&&!members.has(target))) continue;
            const invited=Boolean(m.card);
            const [scope,subject]=channel.split(':');
            const game=m.card?view(m.card.kind,m.card.id):view(scope,subject);
            const heading=invited?local(target,'收到游戏邀请','Game invitation'):
                recipientId?local(target,'收到私信','New message'):local(target,'群聊新消息','Group message');
            notify(target,{type:invited?'invite':'message', title:heading,
                body:local(target,m.author.name+' 发来'+(invited?'邀请':'消息'),m.author.name+(invited?' invited you':' sent a message')),
                url:'/#chat/'+encodeURIComponent(state.channel),gameId:game?.game||null,
                tag:'chat-'+state.channel,dedupeKey:'chat-'+m.id});
        }
    }
    function expireSessions() {
        for(const [sock,m] of sockets) if(identity.current(m.req)?.id!==m.id) sock.close(4001,'Session changed');
    }
    async function handle(req,res,actor,action,payload,endpoint) {
        const id=actor.id;
        if(action.startsWith('auth.')) {
            let user;
            if(action==='auth.register') user=await identity.register(req,res,payload);
            else if(action==='auth.login') user=await identity.login(req,res,payload);
            else if(action==='auth.changePassword') user=await identity.changePassword(req,res,payload);
            else if(action==='auth.logout'||action==='auth.logoutAll') {
                identity.logout(req,res,action==='auth.logoutAll');
                user=identity.ensure(req,res);
            } else fail(404,'unknown_action','操作不存在。');
            if(user.id!==id && endpoint) {
                try { push.logout(id,endpoint); } catch {}
            }
            expireSessions();
            emit({type:'account'},id);
            return {user};
        }
        if(action==='social.list'||action==='social.find') return social.execute(id,action,payload);
        if(action==='chat.translate'){
            const {messageId,channel,target}=payload;
            const m=social.getMessage(id,channel,messageId);
            if(!m.text || m.recalledAt) fail(404,'no_message','无法翻译这条消息。');
            const tr=await translator.translate(m.text,target);
            if(identity.current(req)?.id!==id||social.getMessage(id,channel,messageId).text!==m.text)
                fail(409,'changed','内容已改变。');
            return tr;
        }
        if(/^(friend|user|chat)\./.test(action)) {
            const result=social.execute(id,action,payload);
            if(action==='chat.send'||action==='chat.recall') {
                try { chatUpdate(id,result,action==='chat.recall'); }
                catch(e) { logger.warn('chat notice',e.code||'delivery_error'); }
            }
            else if(!['chat.list','chat.report'].includes(action)) {
                emit({type:'social'},id);
                if(payload.userId && /^(friend|user)\./.test(action)) {
                    const target=payload.userId;
                    emit({type:'social'},target);
                    if(action.startsWith('user.')) {emit({type:'sync'},id);emit({type:'sync'},target);}
                    if(result.changed!==false&&['friend.request','friend.accept'].includes(action)) {
                        const ask=action==='friend.request';
                        notify(target,{type:'friend',title:local(target,'好友通知','Friends'),
                            body:local(target,actor.name+(ask?' 想加你为好友':' 已接受好友申请'),actor.name+(ask?' sent a friend request':' accepted your request')),
                            url:'/#friends',tag:'friend-'+id,dedupeKey:action+'-'+id,ttl:3600});
                    }
                }
            }
            return result;
        }
        if(action.startsWith('device.')){
            if(action==='device.send'&&!await plans.refresh(true)) fail(503,'offline','大厅暂时离线。');
            const data=devices.execute(id,action,payload);
            if(action==='device.unlink') emit({type:'devices'},id);
            return data;
        }
        if(action.startsWith('plan.')) {
            return plans.execute(id,action,payload,sourceIP(req));
        }
        if(action.startsWith('push.')){
            if (action==='push.test' && (!allow('push-test:'+id,2)||!allow('push-test-ip:'+sourceIP(req),12)))
                fail(429,'rate_limited','请稍后再试。');
            const out=await push.execute(id,action,payload);
            if(!['push.get','push.inbox'].includes(action)) emit({type:'push'},id);
            return out;
        }
        if(action==='room.recruit'&&!await plans.refresh(true)) fail(503,'offline','大厅暂时离线。');
        if(action.startsWith('game.') || action==='room.recruit') return activity.execute(id,action,payload);
        fail(404,'unknown_action','操作不存在。');
    }

    const assets=new Map();
    const dir=path.join(__dirname,'web');
    for(const fileName of fs.readdirSync(dir)){
        const ext=path.extname(fileName);
        if(!mime[ext] || !/^[a-z0-9._-]+$/.test(fileName)) continue;
        const data=fs.readFileSync(path.join(dir,fileName));
        assets.set('/'+fileName,{type:mime[ext],data});
    }
    const server=http.createServer({requestTimeout:12000,headersTimeout:6000,keepAliveTimeout:5000,maxHeaderSize:12288},async(req,res)=>{
        const url=req.url.split('?')[0],consoleApi=url.startsWith('/api/switch/');
        try{
            if(req.method==='GET'&&url==='/healthz'){
                const state=plans.snapshot(null);
                return json(res,{ok:true,relay:state.online,available:state.available,total:state.total});
            }
            if(req.headers.host?.toLowerCase()!==base.host)fail(421,'bad_host','站点地址不正确。');
            if(['GET','HEAD'].includes(req.method)){
                const asset=assets.get(url==='/'?'/index.html':url);
                if(asset)return answer(res,200,asset.type,asset.data,req.method==='HEAD');
            }
            const ip=sourceIP(req);
            const tooMany=()=>fail(429,'rate_limited','操作频繁，请稍后再试。');
            if(!allow('global:'+ip,800))tooMany();
            if(req.method==='GET'&&url==='/api/community/bootstrap'){
                if(req.headers['x-roomcircuit']!=='1'||(req.headers.origin&&req.headers.origin!==base.origin))
                    fail(403,'origin','请从本站进入。');
                if(!identity.current(req)&&!allow('guest:'+ip,48))tooMany();
                const me=identity.ensure(req,res);
                setLanguage.run(me.id,req.headers['x-rc-lang']==='zh'?'zh':'en');
                await plans.refresh();
                return json(res,snapshot(me));
            }
            if(req.method!=='POST') fail(404,'not_found','未找到。');
            if(consoleApi){
                const op=url.slice('/api/switch/'.length);
                if(!allow('console:'+ip,op==='pair/start'?200:300))tooMany();
                if(op==='pair/start'&&!allow('pair:'+ip,10)) tooMany();
                const input=await bodyOf(req);
                const bearer=/^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization||'')?.[1]||'';
                if(op==='accept'||op==='inbox'){
                    if(!bearer) fail(401,'AUTH_REQUIRED','需要主机凭据。');
                    if(!await plans.refresh(true)) fail(503,'offline','大厅暂时离线。');
                }
                const output=devices.console(op,bearer,input);
                if(['pair/confirm','unlink'].includes(op)) emit({type:'devices'});
                return consoleReply(res,200,output);
            }
            if(url!=='/api/community')fail(404,'not_found','未找到。');
            if(req.headers.origin!==base.origin||req.headers['x-roomcircuit']!=='1')
                fail(403,'origin','请从本站进入。');
            const {action,payload={},endpoint}=await bodyOf(req);
            if(typeof action!=='string'||action.length>48||!record(payload))fail(400,'invalid','格式错误。');
            const actor=identity.current(req);
            if(!actor || req.headers['x-rc-user']!==actor.id) fail(401,'expired','身份已变更，请刷新。');
            if(/^auth\.(login|register|changePassword)$/.test(action)&&!allow('login:'+ip,16))tooMany();
            if(action==='chat.send'&&(!allow('chat:'+actor.id,35)||!allow('burst:'+actor.id,5,3500)))tooMany();
            if((action==='chat.translate'||action==='social.find')&&!allow(action+':'+ip,80))tooMany();
            if((action==='device.claim'||action==='device.send')&&!allow('claim:'+ip,20))tooMany();
            const data=await handle(req,res,actor,action,payload,endpoint);
            json(res,data??{ok:true});
        }catch(err){
            const known=Number.isInteger(err.status)&&err.status>=400&&err.status<600;
            const status=known?err.status:500;
            if(!known)logger.error('community handler:',err.name,err.code||'unexpected');
            if(consoleApi) consoleReply(res,status,{error:known?err.code||'failed':'internal'});
            else json(res,{error:known?err.code||'failed':'internal',message:known?err.message:'服务暂时不可用。'},status);
        }
    });
    function sourceIP(req){
        const peer=req.socket.remoteAddress;
        return secure && peer==='127.0.0.1' && net.isIP(req.headers['x-real-ip']||'') ? req.headers['x-real-ip'] : peer;
    }
    server.maxConnections=1500;
    server.on('upgrade',(req,socket,head)=>{
        const no=()=>socket.destroy();
        if(req.url!=='/socket'||req.headers.origin!==base.origin||req.headers.host!==base.host||
           !allow('ws:'+sourceIP(req),60)||sockets.size>=600) return no();
        const me=identity.current(req);
        if(!me) return no();
        ws.handleUpgrade(req,socket,head,conn=>{
            sockets.set(conn,{id:me.id,req,alive:true});
            conn.on('close',()=>sockets.delete(conn));
            conn.on('error',()=>conn.terminate());
            conn.on('message',()=>conn.close(1008));
            conn.on('pong',()=>{if(sockets.has(conn))sockets.get(conn).alive=true;});
            deliver(conn,{type:'connected'});
        });
    });
    async function poll(){
        try{
            await plans.refresh();
            if(!closing)await activity.tick();
        }catch(e){if(!closing)logger.warn('poll:', e.name,e.code||'unexpected');}
    }
    if(background){
        timers.push(setInterval(poll,4000),setInterval(()=>{
            expireSessions();
            for(const [conn,m] of sockets){
                if(!m.alive)conn.terminate();
                else { m.alive=false;conn.ping(); }
            }
        },27000),setInterval(()=>{
            social.prune();push.prune();activity.prune();
        },3600000));
        for(const t of timers)t.unref();
    }
    async function listen() {
        await new Promise((yes,no)=>server.once('error',no).listen(port,'127.0.0.1',yes));
        if(background)void poll();
    }
    async function close(){
        if(closing)return;
        closing=true;
        timers.forEach(clearInterval);
        for(const sock of sockets.keys())sock.terminate();
        ws.close();
        if(server.listening)await new Promise(ok=>server.close(ok));
        db.close();
    }
    return {listen,close,server,db,identity,devices,plans,activity,social,push,poll};
}
module.exports={createCommunity};
if(require.main===module){
    process.umask(0o077);
    const service=createCommunity();
    service.listen().then(()=>console.log('RoomCircuit community ready')).catch(e=>{console.error(e.code);process.exit(1);});
    for (const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>service.close().then(()=>process.exit(0)));
}
