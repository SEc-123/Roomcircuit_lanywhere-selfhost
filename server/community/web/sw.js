// Offline shell only. Real rooms, messages and account replies are never cached.
const CACHE = 'roomcircuit-shell-5';
const assets = ['/', '/index.html', '/app.js', '/icons.js', '/home.js','/game-art.js','/waiting.svg', '/plans.js','/version.js','/chat.js','/settings.js',
    '/base.css','/plans.css','/chat.css','/settings.css','/logo.svg','/logo-192.png','/logo-512.png','/app.webmanifest'];
self.addEventListener('install', e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(assets)).then(()=>self.skipWaiting())));
self.addEventListener('activate', e=>e.waitUntil((async()=>{
    for(const k of await caches.keys())if(k.startsWith('roomcircuit-shell-')&&k!==CACHE)await caches.delete(k);
    await self.clients.claim();
})()));
self.addEventListener('fetch',e=>{
    const u=new URL(e.request.url);
    if(e.request.method!=='GET'||u.origin!==location.origin||!assets.includes(u.pathname))return;
    e.respondWith(fetch(e.request).then(async r=>{
        if(r.ok)await (await caches.open(CACHE)).put(u.pathname,r.clone()).catch(()=>{});
        return r;
    }).catch(async ()=>await caches.match(u.pathname)||Response.error()));
});
function target(path) {
    if(typeof path!=='string'||!/^\/#(?:hall|chat|event|messages|plan|friends|room|alerts|devices|settings)(?:\/[a-zA-Z0-9_:%.-]+)?$/.test(path))return '/#alerts';
    return path;
}
self.addEventListener('push',e=>{
    let data={};
    try { data=e.data.json(); } catch {}
    const url=target(data.url);
    e.waitUntil(self.registration.showNotification(data.title||'RoomCircuit',{
        icon:'/logo-192.png',badge:'/logo-192.png',body:data.body||'RoomCircuit',
        tag:data.tag||undefined, data:{url}
    }));
});
self.addEventListener('notificationclick',e=>{
    e.notification.close();
    const path=target(e.notification.data?.url);
    e.waitUntil((async ()=>{
        const clients=await self.clients.matchAll({type:'window',includeUncontrolled:true});
        for(const c of clients){
            if(new URL(c.url).origin!==location.origin)continue;
            await c.focus();c.postMessage({path,kind:'notification'});return;
        }
        await self.clients.openWindow(path);
    })());
});
