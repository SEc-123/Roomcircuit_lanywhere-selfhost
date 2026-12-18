'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createRequire}=require('node:module');
const {Native,router,delay,hash,payload}=require('./lanplay_multi_test.cjs');
const relayDir=path.resolve(__dirname,'../../../server/relay');
const relayRequire=createRequire(path.join(relayDir,'test-lanplay-upstream.js'));
const {ConsolePeer}=relayRequire('./test-public-e2e');
const source=fs.readFileSync(path.join(relayDir,'test-lanplay-upstream.js'),'utf8').split("test('isolated LAN Play realm")[0].replace('assert.deepEqual(manager.snapshot(),[]);','assert.equal(manager.snapshot().length,0);');
const context={require:relayRequire,process,Buffer,__dirname:relayDir,console,setTimeout,clearTimeout};
vm.createContext(context);vm.runInContext(source+'\nthis.fixture={setup};',context);
async function run(driver,flavor) {
 const relay=await router(),cleanup=[],all=[];
 const t={after(fn){cleanup.push(fn);}};
 const game=0x0100559011740000n,gameText='0x0100559011740000';
 let consolePeer;
 async function make(){const n=new Native(relay.port,all.length,driver);all.push(n);await n.ready();return n;}
 try {
  const host=await make(),guest=await make(),outside=await make();
  host.cmd(`HOST ${gameText} 4`);await host.wait(()=>host.last('host'),'host');
  guest.cmd(`JOIN ${gameText} ${host.ip} ${flavor==='fork'?2:1}`);await guest.wait(()=>guest.last('join'),'join');assert(guest.last('join').ok);
  await host.wait(()=>host.last('members')?.count===2,'native members');
  outside.cmd('HOST 0x0100000000000001 2');await outside.wait(()=>outside.last('host'),'outside');
  const gateway=await context.fixture.setup(t,{host:'127.0.0.1',port:relay.port});
  consolePeer=new ConsolePeer('Console',gateway.port);await consolePeer.open();consolePeer.send(0x20,Buffer.from('lanplay-test'));await consolePeer.frame(0xa0);
  let group;
  for(let i=0;i<30&&!group;i++){group=(await consolePeer.find(game)).find(g=>g.info.readUInt32LE(0x68)===host.ip);if(!group)await delay(80);}
  assert(group);await consolePeer.join(group.code,{game});
  const node=Buffer.alloc(64);node.writeUInt32LE(consolePeer.ip);node[11]=1;node.write('Console',12);node.writeUInt16LE(1,46);
  consolePeer.relay(0,3,node);await consolePeer.ldn({index:0},4);
  await host.wait(()=>host.last('members')?.count===3,'console admitted');
  const features=Buffer.alloc(4);features.writeUInt32LE(12 | relayRequire('./udp-fragments').DELIVERY_KIND);await consolePeer.sendUdp(4,features);
  await consolePeer.receive(consolePeer.datagrams,b=>b[4]===0x84,'registration');
  for (const n of [host,guest]) {n.cmd('LISTENERS');await n.wait(()=>n.last('listeners'),'listeners');}
  let id=820;
  for(const destination of [0x0a0dffff,consolePeer.ip|255,host.ip|255])for(const size of [64,229,486,743,1253,1472]){
   const body=Buffer.alloc(8+size);body.writeUInt32LE(destination);body.writeUInt16LE(46000+id,4);body.writeUInt16LE(45000,6);payload(consolePeer.ip,id,size).copy(body,8);
   if(size<=1100)await consolePeer.sendUdp(2,body);
   else for(const off of [0,1100]) {const h=Buffer.alloc(16);body.copy(h,0,0,8);h.writeUInt32LE(id,8);h.writeUInt16LE(size,12);h.writeUInt16LE(off,14);await consolePeer.sendUdp(5,Buffer.concat([h,body.subarray(8+off,8+Math.min(size,off+1100))]));}
   for(const n of [host,guest]) {await n.wait(()=>n.events.filter(e=>e.event==='udp'&&e.peer===consolePeer.ip&&e.id===id).length>=2,'gateway fanout');const events=n.events.filter(e=>e.event==='udp'&&e.peer===consolePeer.ip&&e.id===id);assert.equal(events.length,2);assert(events.every(e=>e.size===size&&e.hash===hash(payload(consolePeer.ip,id,size))));}
   assert(!outside.events.some(e=>e.event==='udp'));id++;
  }
  // Reverse direction. A native broadcast may have *both* inner IP
  // fragments and outer LAN Play parts routed to one console.
  for (const size of [64,1173,1245,1472]) {
   host.cmd(`UDP 4294967295 ${id} ${size}`);
   const received=[];
   for(let part=0;part<Math.ceil(size/1100);++part) {
    const packet=await consolePeer.receive(consolePeer.datagrams,
     b=>b[4]===(size<=1100?0x87:0x88)&&b.readUInt32LE(5)===host.ip&&b.readUInt16LE(9)===46000+id,
     'direct broadcast through gateway');
    assert.equal(packet.readUInt16LE(11),45000);
    if(size>1100)assert.equal(packet.readUInt16LE(17),size);
    received.push(packet);
   }
   if(size>1100)received.sort((a,b)=>a.readUInt16LE(19)-b.readUInt16LE(19));
   assert.deepEqual(Buffer.concat(received.map(b=>b.subarray(size>1100?21:13))),payload(host.ip,id,size));
   assert(!outside.events.some(e=>e.event==='udp'));id++;
  }
  console.log('PASS console gateway to '+flavor+' native peers: two local listeners, standard and /24 broadcast, other room empty');
 } finally {
  consolePeer?.close();
  await Promise.all(all.map(n=>n.stop().catch(()=>n.p.kill())));
  for(const fn of cleanup.reverse())await fn();
  relay.sock.close();
 }
}
(async()=>{for(const flavor of ['standard','fork'])await run(process.argv[2],flavor);})().catch(e=>{console.error(e);process.exitCode=1;});
