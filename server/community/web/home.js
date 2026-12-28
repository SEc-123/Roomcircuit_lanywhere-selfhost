import {incompatible,canonical} from './version.js';
const usable=g=>g&&!/^(0{16}|f{16})$/.test(g);
export function mount(ctx){
    const {el,state:s,esc:html,go,t,icon,gameName,art,date,api,refresh,toast,back}=ctx;
    const path=ctx.path;
    const detail=path.startsWith('room/');
    const games=path==='games';
    const loc=r=>{
        const region=({asia:t('亚洲','Asia'),europe:t('欧洲','Europe'),americas:t('美洲','Americas'),africa:t('非洲','Africa'),oceania:t('大洋洲','Oceania'),China:t('中国','China')})[r.region];
        const countries={CN:t('中国','China'),JP:t('日本','Japan'),US:t('美国','United States'),NL:t('荷兰','Netherlands'),BR:t('巴西','Brazil'),FR:t('法国','France'),DE:t('德国','Germany'),ID:t('印尼','Indonesia'),GB:t('英国','UK')};
        return countries[r.country]||r.regionLabel||region||t('其他地区','Other');
    };
    const node=r=>r.nodeId===0?t('主服务器','Main server'):t(r.nodeZh||r.nodeEn,r.nodeEn||r.nodeZh)||t('其他节点','Other node');
    const title=r=>html(gameName(r));
    const btn=(a,text,i='',style='',label='')=>`<button type="button" class="action ${style}" data-act="${a}" data-id="${html(i)}" ${label?'aria-label="'+html(label)+'"':''}>${text}</button>`;
    const side=(title,extra='')=>`<div class="split"><h2>${title}</h2>${extra}</div>`;
    const control=(label,act,yes,id,outline=false)=>btn(act,(yes?icon('check',16):icon(act==='follow'?'bell':'plus',16))+html(label),id,yes?'selected':outline?'':'accent');
    const seat=r=>`<span class="rc-seats"><strong>${r.players}<span> / ${r.max}</span></strong><span class="seatbar">${Array.from({length:r.max},(_,i)=>'<b class="'+(i<r.players?'taken':'')+'"></b>').join('')}</span></span>`;
    const roomRow=r=>`<button type="button" data-act="room" data-id="${r.id}" class="room-row">
        ${art(r)}<span class="room-name"><strong>${title(r)}</strong>
        <span class="micro">${html([node(r),loc(r),r.version&&'v'+String(r.version).replace(/^v/i,'')].filter(Boolean).join(' · '))}</span></span>
        ${seat(r)}${icon('chevron-right',16)}</button>`;
    const interested=id=>s.waiting.find(w=>w.game===id)?.count||0;
    function gameActions(g){
        const want=s.wants.some(w=>w.game===g.game), follow=s.follows.includes(g.game);
        return `<div class="rc-actions">${control(want?t('正在等人','Waiting'):t('现在想玩','Play now'),'want',want,g.game)}${control(follow?t('已关注','Following'):t('关注开房','Follow rooms'),'follow',follow,g.game,true)}</div>`;
    }
    const navTitle=text=>`<div class="local-bar">${btn('back',icon('arrow-left',23),'','bare',t('返回','Back'))}<h1>${text}</h1></div>`;
    const empty=(content,button)=>`<div class="rc-empty"><div class="signal-art"><span>${icon('radio',29)}</span></div><strong>${content}</strong>${button||''}</div>`;
    let selected='all', query='',working=false, signature='';
    const roomPanel=detail?el.appendChild(document.createElement('div')):null;
    function details(){
        const room=s.rooms.find(r=>r.id===path.slice(5));
        if(!room)return navTitle(t('房间','Room'))+empty(s.online?t('房间已关闭或不再公开','This room is no longer public'):t('无法查看房间','Room unavailable'),btn('hall',t('返回房间列表','Browse rooms'),'','accent'));
        const known=usable(room.game);
        const plans=s.events.filter(e=>e.roomIds.includes(room.id));
        const event=plans.find(e=>e.going&&e.myVersion)||plans.find(e=>e.going)||plans[0];
        const local=event?.myVersion;
        const mismatch=incompatible(room.app==='0000000000000000'?event?.app:room.app,room.version,local);
        return `${navTitle(t('房间','Room'))}<div class="room-focus">
            <div class="room-focus-header">${art(room)}<div><h2>${title(room)}</h2><span class="micro">${html(node(room))} · ${html(loc(room))}</span></div></div>
            <div class="detail-stat"><div><span class="micro">${t('房间人数','Players')}</span>${seat(room)}</div>
                <div><span class="micro">${t('游戏版本','Game version')}</span><strong>${html(room.version||'—')}</strong></div></div>
            ${mismatch?`<p class="rc-alert-version">${t('与约局中填写的版本不兼容','Incompatible with your planned version')} · v${html(local)}</p>`:''}
            ${room.host?`<div class="rc-host">${icon('user-round',16)} ${t('房主','Host')} · ${html(room.host)}</div>`:''}
            <div class="rc-actions">${room.joinable?btn('send',icon('gamepad-2')+t('发送到 Switch','Send to Switch'),room.id,'accent'):btn('refresh',icon('refresh-cw',16)+(room.players>=room.max?t('已满员','Full'):t('暂不可加入','Not joinable')))}
            ${btn('chat',icon('message-circle',17)+t('房间聊天','Room chat'),'room:'+room.id)}</div>
            ${room.joinable?btn('invite',icon('user-plus',18)+t('邀请好友','Invite a friend'),room.id,'wide'):''}
            ${s.recruiting.includes(room.id)?btn('recruit',icon('megaphone',17)+t('缺 1 人 · 通知想玩的好友','1 seat left · Notify interested friends'),room.id,'wide notice'):''}
        </div>
        ${known?`<div class="game-box">${gameActions(room)}</div>`:''}
        ${event?btn('event',icon('calendar-days',18)+html(date(event.starts)),event.id,'wide'):''}
        <div class="rc-steps"><strong>${t('怎么加入','How to join')}</strong><p>${t('在 Switch 的 RoomCircuit 0.9.26 或更高版本大厅按下右摇杆，确认房间。然后回到游戏，用「本地无线」加入。','In RoomCircuit 0.9.26 or later, press the right stick in the lobby and confirm the room. Return to the game and join via Local Wireless.')}</p></div>`;
    }
    function catalog(){
        const grouped=new Map();
        for(const r of ctx.matchGames(query)){
            const list=grouped.get(r.game)||[];list.push(r);grouped.set(r.game,list);
        }
        for(const r of s.rooms){
            if(!usable(r.game)||grouped.has(r.game)||!gameName(r).toLowerCase().includes(query.toLowerCase()))continue;
            if(r.zh||r.en)grouped.set(r.game,[r]);
        }
        for(const code of [...s.follows,...s.wants.map(w=>w.game)])if(!query&&!grouped.has(code))grouped.set(code,[{game:code,en:code,zh:code}]);
        const rank=([k])=>Number(s.wants.some(x=>x.game===k))*1000+Number(s.follows.includes(k))*100+interested(k);
        return Array.from(grouped).sort((a,b)=>rank(b)-rank(a)).map(([id,list])=>{
            const g=list[0], wait=s.wants.find(x=>x.game===id),n=interested(id);
            const mins=wait?Math.max(1,Math.ceil((wait.expiresAt-Date.now())/60000)):0;
            const titleText=[...new Set(list.map(gameName))].join(' / ');
            return `<div class="game-box"><div class="rc-game-line">${art(g)}<div class="game-desc"><strong>${html(titleText)}</strong>
              <span class="micro">${html([t(n+' 人想玩',n+' interested'),wait?t('还剩 '+mins+' 分钟',mins+' min left'):''].filter(Boolean).join(' · '))}</span></div>
              ${s.games.some(x=>x.game===id)?btn('new',icon('calendar-plus',21),id,'bare',t('发起约局','Create plan')):''}</div>
              ${gameActions(g)}${n?btn('gather',icon('messages-square',16)+t('去大厅约人','Ask in public chat'),id,'wide'):''}</div>`;
        }).join('')||empty(t('未找到匹配游戏','No matching games'));
    }
    function planCard(e){
        const active=e.starts<=s.now;
        const version=canonical(e.myVersion)||(e.versions?.length===1?canonical(e.versions[0].version):'');
        return `<div class="rc-plan"><button class="plan-lead" data-act="event" data-id="${e.id}"><span class="rc-time">${html(active?t('进行中','Now'):date(e.starts))}</span><span class="micro">${e.goingCount} ${t('人想玩','interested')} · ${e.interested} ${t('已就绪','ready')}</span></button>
            <button class="plan-game" data-act="event" data-id="${e.id}"><span>${title(e)}${version?' · v'+html(version):''}</span>${icon('chevron-right',18)}</button>
            <div class="rc-actions">${control(e.going?t('已约','Going'):t('我也来','Join plan'),'going',e.going,e.id)}${btn('remind',icon(e.remind?'bell-ring':'bell',16)+t(e.remind?'已开提醒':'开房提醒',e.remind?'Alerts on':'Remind me'),e.id,e.remind?'selected':'') }${btn('chat',icon('message-circle',16)+t('群聊','Chat'),'event:'+e.id)}</div></div>`;
    }
    function list(){
        const terms=ctx.matchGames(query);
        const results=s.rooms.filter(r=>(selected==='all'||(selected==='open'&&r.joinable)||(selected==='mine'&&s.follows.includes(r.game))||selected==='node:'+r.nodeId)
           &&(!query||[r.zh,r.en,r.host,loc(r),node(r),r.version].join(' ').toLowerCase().includes(query.toLowerCase())||terms.some(g=>g.game===r.game)));
        let visible=results.slice(0,limit);
        const n=results.reduce((t,r)=>t+r.players,0);
        const recent=s.events.filter(e=>e.going||e.starts>=s.now-1800).slice(0,2);
        const crowd=s.waiting.filter(w=>w.count>0).slice(0,4);
        return `<div class="rc-section">${side(t('公开房间','Public rooms'),`<span class="micro">${s.online?t(results.length+' 个房间 · '+n+' 人在房',results.length+' rooms · '+n+' in rooms'):t('同步中断','Disconnected')}</span>`)}
         ${visible.length?'<div class="rc-list">'+visible.map(roomRow).join('')+'</div>':empty(!s.online?t('暂时连不上大厅','Lobby unavailable'):s.rooms.length?t('没有匹配的房间','No matches'):t('暂时没有公开房间','No public rooms yet'),!s.online?btn('refresh',t('重试','Retry')):s.rooms.length?btn('clear',t('清除筛选','Clear filters')):btn('games',icon('bell',16)+t('有房时提醒我','Get room alerts'),'','accent'))}
         ${results.length>limit?btn('more',t('显示更多','Show more'),'','wide'):''}</div>
         ${crowd.length?`<div class="rc-section">${side(t('现在想玩','Ready to play'),btn('games',t('查看全部','See all'),'','link'))}
          <div class="rc-list">${crowd.map(w=>{const g=s.games.find(g=>g.game===w.game)||s.rooms.find(r=>r.game===w.game)||{game:w.game,en:w.game};return `<button class="room-row" data-act="gather" data-id="${w.game}">${art(g)}<span class="room-name"><strong>${title(g)}</strong><span class="micro">${t(w.count+' 人在等',w.count+' waiting')}</span></span>${icon('chevron-right',18)}</button>`;}).join('')}</div></div>`:''}
         <div class="rc-section">${side(t('近期约局','Upcoming plans'),btn('plan',t('查看全部','See all')+icon('chevron-right',15),'','link'))}
          ${s.plansAvailable?recent.length?recent.map(planCard).join(''):btn('new',icon('calendar-plus',18)+t('发起第一个约局','Create a plan'),'','wide lined'):btn('refresh',t('重新获取约局','Reload plans'),'','wide')}</div>`;
    }
    let limit=35;
    function draw(){
        if(detail){const next=details();if(signature!==next){roomPanel.innerHTML=next;signature=next;}return;}
        const search=el.querySelector('.rc-search input');
        const heading=games?navTitle(t('想玩的游戏','Games')):`<div class="split"><h1>${t('房间','Rooms')}</h1>${btn('games',icon('sparkles',16)+t('现在想玩','Play now'),'','accent')}</div>`;
        if(!search)el.innerHTML=heading+`<div class="find-bar"><label class="rc-search">${icon('search',18)}<input type="search" autocomplete="off" placeholder="${games?t('搜索中英文游戏名','Search games'):t('游戏、地区或节点','Game, region or node')}" aria-label="${t('搜索','Search')}"></label>
         ${games?'':`<label class="rc-filter">${icon('sliders-horizontal',18)}<select aria-label="${t('筛选房间','Filter rooms')}"></select></label>`}</div>
         <div class="results"></div>`;
        const sel=el.querySelector('select');
        if(sel){
            const choices=[['all',t('全部','All')],['open',t('有空位','Open')],['mine',t('已关注','Following')]];
            const seen=new Set();
            s.rooms.forEach(r=>{if(!seen.has(r.nodeId)){seen.add(r.nodeId);choices.push(['node:'+r.nodeId,node(r)])}});
            if(!choices.some(c=>c[0]===selected))selected='all';
            sel.innerHTML=choices.map(([v,n])=>`<option value="${v}">${html(n)}</option>`).join('');
            sel.value=selected;
        }
        const next=games?catalog():list();
        if(next!==signature){el.querySelector('.results').innerHTML=next;signature=next;}
    }
    el.addEventListener('input',ev=>{if(ev.target.matches('input')){query=ev.target.value.trim();limit=35;draw();}});
    el.addEventListener('change',ev=>{if(ev.target.matches('select')){selected=ev.target.value;limit=35;draw();}});
    el.addEventListener('click',async ev=>{
        const b=ev.target.closest('button[data-act]');
        if(!b||working)return;
        const {act:a,id}=b.dataset,r=s.rooms.find(v=>v.id===id),e=s.events.find(v=>v.id===id);
        if(a==='back')return back();
        if(['hall','games','plan'].includes(a))return go(a);
        if(a==='chat')return go('chat/'+id);
        if(a==='gather') {
            const group=s.games.filter(v=>v.game===id),room=s.rooms.find(v=>v.game===id);
            const name=group.length?[...new Set(group.map(gameName))].join(' / '):room?gameName(room):id;
            ctx.gather(name);
            return;
        }
        if(a==='room'||a==='event')return go(a+'/'+id);
        if(a==='new')return go('plan/new'+(id?'/'+id:''));
        if(a==='invite')return ctx.invite({kind:'room',id});
        if(a==='more'){limit+=35;draw();return;}
        if(a==='clear'){el.querySelector('input').value='';query='';selected='all';draw();return;}
        working=true;b.disabled=true;
        try{
            if(a==='send')return await ctx.sendRoom(r);
            if(a==='want'||a==='follow'){
                const on=a==='want'?!s.wants.some(w=>w.game===id):!s.follows.includes(id);
                await api('game.'+a,{game:id,[a]:on});
                if(on)toast(a==='want'?t('你已加入候场，30 分钟后自动结束','Waiting for 30 minutes'):t('已关注，开房时会提醒你','Following. You’ll get room alerts.'));
            }
            if(a==='going')await api('plan.going',{id,going:!e.going});
            if(a==='remind')await api('plan.remind',{id,remind:!e.remind});
            if(a==='recruit'){
                const result=await api('room.recruit',{roomId:id});
                toast(result.count?t('已提醒 '+result.count+' 位好友',result.count+' friends notified'):t('暂无符合条件的好友','No eligible friends right now'));
            }
            await refresh();
        }catch(err){toast(ctx.errorText(err));}
        finally{working=false;b.disabled=false;}
    });
    draw();
    return {update:change=>{if(!['chat','social','push'].includes(change.type))draw();}};
}
