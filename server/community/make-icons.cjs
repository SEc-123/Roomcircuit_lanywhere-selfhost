'use strict';
// Build only the Lucide icons referenced by the client. No third party requests on phones.
const fs=require('node:fs'),path=require('node:path');
const folder=path.join(__dirname,'web');
const names=new Set(['circle','user-round','user-round-minus','messages-square','arrow-left','shield','megaphone','star','eye','eye-off','bell-ring','bell-off','bell','settings-2','message-circle','mail','user-plus','qr-code','gamepad-2','arrow-down','ellipsis','languages','x','send','plus','reply','at-sign','flag','ban','undo-2','check','search','chevron-right','copy']);
for(const file of fs.readdirSync(folder).filter(n=>/\.js$/.test(n)&&n!=='icons.js')){
    const text=fs.readFileSync(path.join(folder,file),'utf8');
    for(const [,name] of text.matchAll(/['"]([a-z][a-z0-9-]{0,40})['"]/g)) names.add(name);
}
const lucide=path.join(__dirname,'node_modules','lucide-static'),icons={};
for(const name of [...names].sort()){
    const file=path.join(lucide,'icons',name+'.svg');
    if(fs.existsSync(file)) icons[name]=fs.readFileSync(file,'utf8').split(/<svg[^>]*>/)[1].split('</svg>')[0].replace(/\s+/g,' ').trim();
}
fs.writeFileSync(path.join(folder,'icons.js'),'// Lucide icons. See /licences.txt\nexport const icons='+JSON.stringify(icons)+';\n');
fs.writeFileSync(path.join(folder,'licences.txt'),fs.readFileSync(path.join(lucide,'LICENSE')));
console.log(Object.keys(icons).length,'icons');
