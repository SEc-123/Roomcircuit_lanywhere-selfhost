'use strict';

// The first form in each column is also the displayed translation. Match
// complete utterances so "don't start" cannot be translated as "start".
const phrases = new Map();
const questions = new Map();
function key(value) {
    return value.normalize('NFC').toLowerCase().replace(/[’‘]/g, "'")
        .replace(/\s+/gu, ' ').replace(/^[¿¡]|[?？]$/gu, '').trim();
}

function phrase(zh, en, other = {}) {
    const pair = { zh: zh.split('|')[0], en: en.split('|')[0] };
    for (const [source, forms] of Object.entries({ zh, en, ...other })) {
        for (const [i, form] of forms.split('|').entries()) {
            const id = key(form);
            if (/[?？]$/u.test(form)) {
                questions.set(id, { ...pair, source });
                if (i > 0) continue;
            }
            if (!phrases.has(id)) phrases.set(id, []);
            phrases.get(id).push({ ...pair, source });
        }
    }
}

phrase('你好|您好|嗨|哈喽|哈囉', 'Hello|hi|hey|hello there', {
    ja: 'こんにちは|やあ', ko: '안녕하세요|안녕', es: 'hola', pt: 'olá|oi', fr: 'bonjour|salut',
    de: 'hallo', ru: 'привет|здравствуйте', it: 'ciao', id: 'halo', vi: 'xin chào', ar: 'مرحبا', th: 'สวัสดี',
});
phrase('大家好|大家好啊|各位好', 'Hello everyone|hi all|hey everyone|hello all|hi everyone|hey guys', {
    ja: '皆さんこんにちは|みなさんこんにちは', ko: '다들 안녕하세요', es: 'hola a todos', pt: 'olá pessoal',
    fr: 'bonjour tout le monde', de: 'hallo zusammen', ru: 'всем привет',
});
phrase('你好世界', 'Hello world');
phrase('你好吗？|你好嗎|你怎么样', 'How are you?|how are you doing', { ja: 'お元気ですか', ko: '잘 지내세요', es: 'cómo estás', fr: 'ça va' });
phrase('早上好|早安|早', 'Good morning|morning', { ja: 'おはよう|おはようございます', es: 'buenos días', pt: 'bom dia', de: 'guten morgen' });
phrase('晚上好', 'Good evening', { ja: 'こんばんは', fr: 'bonsoir', de: 'guten abend', ru: 'добрый вечер' });
phrase('晚安', 'Good night|goodnight|gn', { ja: 'おやすみ|おやすみなさい', es: 'buenas noches', pt: 'boa noite', fr: 'bonne nuit', de: 'gute nacht' });
phrase('谢谢|谢谢你|多谢|謝謝|感谢|感謝', 'Thanks|thank you|thank you very much|thanks a lot|thx|ty|tysm', {
    ja: 'ありがとう|ありがとうございます|どうもありがとう', ko: '감사합니다|고마워요|고마워', es: 'gracias|muchas gracias',
    pt: 'obrigado|obrigada|valeu', fr: 'merci|merci beaucoup', de: 'danke|danke schön', ru: 'спасибо',
    it: 'grazie', id: 'terima kasih', vi: 'cảm ơn', ar: 'شكرا', th: 'ขอบคุณ',
});
phrase('不客气|不用谢|不客氣|別客氣', "You're welcome|you are welcome|no worries", {
    ja: 'どういたしまして', ko: '천만에요', es: 'de nada', pt: 'de nada', fr: 'de rien', ru: 'не за что',
});
phrase('抱歉|对不起|不好意思|對不起', "Sorry|i'm sorry|i am sorry|sry|my bad", {
    ja: 'ごめんなさい|ごめん|すみません', ko: '죄송합니다|미안해요', es: 'lo siento|perdón', pt: 'desculpa',
    fr: 'désolé|désolée', de: 'entschuldigung', ru: 'извини|простите',
});
phrase('没关系|没事|沒關係', "It's okay|it's ok|that's okay|that's ok");
phrase('没问题|沒問題', 'No problem|np');
phrase('再见|拜拜|再見|下次见', 'See you|bye|goodbye|see you later|bye bye', {
    ja: 'またね|さようなら', ko: '안녕히 가세요', es: 'adiós|hasta luego', pt: 'tchau', fr: 'au revoir',
    de: 'tschüss', ru: 'пока', it: 'arrivederci',
});
phrase('好的|好|行|可以|好啊|好呀', 'OK|okay|sure|alright|sounds good', {
    ja: '了解|了解です|わかりました', ko: '알겠습니다', es: 'vale|de acuerdo', fr: "d'accord", ru: 'хорошо',
});
phrase('是的|是|对', 'Yes|yeah|yep', { ja: 'はい', ko: '네', es: 'sí', pt: 'sim', fr: 'oui', de: 'ja', ru: 'да' });
phrase('不|不行|不是', 'No|nope', { ja: 'いいえ', ko: '아니요', es: 'no', pt: 'não', fr: 'non', de: 'nein', ru: 'нет' });
phrase('请多关照|請多關照', 'Looking forward to playing with you', {
    ja: 'よろしく|よろしくお願いします|よろしくおねがいします', ko: '잘 부탁드립니다|잘 부탁해요',
});
phrase('辛苦了|大家辛苦了', 'Thanks for your hard work', {
    ja: 'お疲れ様|お疲れ様です|お疲れさまでした|お疲れ様でした', ko: '수고하셨습니다|수고했어요',
});
phrase('有人吗？|有人在吗|有人嗎|有人在嗎|还有人吗', 'Anyone here?|anyone there|is anyone here|anybody here', {
    ja: '誰かいますか|誰かいる', ko: '누구 계세요', es: 'hay alguien', pt: 'tem alguém', fr: "il y a quelqu'un",
    de: 'ist jemand da', ru: 'тут кто-нибудь есть',
});
phrase('有人一起玩吗？|有人玩吗|现在有人玩吗|有人想一起玩吗|有人一起玩嗎|有人联机吗|有人联机嘛|有人组队吗|有人开黑吗|有人来吗',
    'Anyone want to play?|anyone wanna play|does anyone want to play|anyone want to play together|anyone up for a game|anyone playing', {
        ja: '誰か一緒に遊びませんか|誰か一緒にやりませんか', ko: '같이 하실 분', es: 'alguien quiere jugar',
        pt: 'alguém quer jogar', fr: "quelqu'un veut jouer", de: 'will jemand spielen', ru: 'кто хочет играть',
    });
phrase('一起玩吗？|要一起玩吗|一起玩不|一起玩嗎|要不要一起玩|一起联机吗|组队吗|开黑吗',
    'Want to play together?|wanna play|want to play|wanna play together|do you want to play together|shall we play together|team up', {
        ja: '一緒に遊びませんか|一緒にやりませんか', ko: '같이 할까요', es: 'jugamos|quieres jugar', pt: 'vamos jogar',
        fr: 'on joue ensemble', de: 'wollen wir zusammen spielen', ru: 'сыграем вместе',
    });
phrase('一起玩吧|来一起玩|一起玩|一起联机吧|组队吧', "Let's play together|let's play|lets play|let's team up|lets play together", {
    ja: '一緒に遊ぼう|一緒にやろう', ko: '같이 해요', es: 'juguemos juntos', pt: 'vamos jogar juntos',
});
phrase('我可以加入吗？|能加入吗|我能加入吗|可以加入吗|我可以进吗|能带我一个吗|能加我一个吗|可以一起玩吗|我可以加入嗎',
    'Can I join?|can i join you|may i join|can i play too|can i join the room|can i join your room|can i join your game|can i play with you', {
        ja: '参加できますか|参加してもいいですか|入ってもいいですか', ko: '참가해도 될까요|같이 해도 될까요',
        es: 'puedo unirme|puedo entrar', pt: 'posso entrar|posso participar', fr: 'je peux rejoindre|je peux jouer',
        de: 'kann ich mitspielen', ru: 'можно присоединиться', it: 'posso unirmi', id: 'boleh ikut',
    });
phrase('算我一个|带我一个|我加入|加我一个', "Count me in|i'm in|i am in");
phrase('还有位置吗？|还有空位吗|还有位吗|还缺人吗|还有位置么|還有位置嗎', 'Any spots left?|any room|any slots left|is there room|is there a spot left', {
    ja: '空きありますか|まだ空いてますか', ko: '자리 있나요', es: 'hay sitio', pt: 'tem vaga', fr: 'il reste de la place',
});
phrase('房间满了|房间已满|满了|人满了|房間滿了|房間已滿', 'The room is full|room full|room is full|lobby full|lobby is full|the lobby is full|full', {
    ja: '満員です|部屋がいっぱいです', ko: '방이 꽉 찼어요', es: 'la sala está llena', pt: 'a sala está cheia',
    fr: 'la salle est pleine', de: 'der raum ist voll', ru: 'комната заполнена',
});
phrase('还差一个人|差一人|缺一个|缺一人|还差一人|还缺一个人', 'We need one more player|need one more|one more player|need one more player|one spot left');
phrase('邀请我|请邀请我|拉我|拉我一下|邀請我', 'Invite me|please invite me|invite me please|inv me', {
    ja: '招待してください', ko: '초대해 주세요', es: 'invítame', pt: 'me convida', fr: 'invite-moi', ru: 'пригласи меня',
});
phrase('加我好友|加个好友|加我|加個好友', 'Add me as a friend|add me|send me a friend request');
phrase('你的好友码是多少？|你的好友代码是多少|好友码呢', "What's your friend code?|what is your friend code|friend code");
phrase('你用的哪个版本？|你是什么版本|你是哪个版本|你的游戏版本是多少', 'Which version are you using?|what version are you on|what version do you have');
phrase('版本不一样|版本不同|版本不匹配|我的游戏版本和你的不同|我们的版本不一样', 'Our versions are different|different versions|version mismatch');
phrase('你在哪个节点？|你在哪个服务器|哪个节点|哪个服务器', 'Which server are you on?|which server|which node|which node are you on');
phrase('你能看到我的房间吗？|能看到房间吗|能搜到我的房间吗', 'Can you see my room?|can you see the room|can you find my room');
phrase('进来了|我进来了|我进房间了', "I've joined the room|i joined the room|i got in|i'm in the room");
phrase('已经开始了|游戏已经开始了', 'The game has already started|already started|the game has started');
phrase('等下一局吧|等下一把吧', 'Wait for the next round|wait for the next game');
phrase('今晚一起玩吗？|今晚有人玩吗|晚上一起玩吗', 'Want to play tonight?|anyone playing tonight|anyone want to play tonight');
phrase('明天再玩吧|明天再玩', "Let's play tomorrow|let's play again tomorrow");
phrase('想交换吗？|交换吗|要交换吗|可以交换吗|想交換嗎', 'Want to trade?|do you want to trade|can we trade|trade', {
    ja: '交換しませんか|交換できますか', ko: '교환할까요', es: 'quieres intercambiar', pt: 'quer trocar', fr: 'on échange',
});
phrase('有人想交换吗？|有人交换吗', 'Anyone want to trade?');
phrase('有人想交换宝可梦吗？|有人交换宝可梦吗|有人换宝可梦吗', 'Anyone want to trade Pokémon?|anyone want to trade pokemon', {
    ja: '誰かポケモンを交換しませんか', es: 'alguien quiere intercambiar pokémon',
});
phrase('我想交换宝可梦|我想换宝可梦', 'I want to trade Pokémon|i want to trade pokemon');
phrase('能交换回来吗？|可以换回来吗|能换回来吗', 'Can we trade back?|can you trade it back|trade back');
phrase('来对战吗？|对战吗|要对战吗|来一场对战吗', 'Want to battle?|do you want to battle|wanna battle', {
    ja: '対戦しませんか', ko: '대전할까요', es: 'quieres combatir',
});
phrase('有人打团体战吗？|有人打太晶团体战吗|有人一起打团吗|有人打坑吗', 'Anyone want to do a raid?|anyone want to raid|anyone up for a raid');
phrase('连接密码是多少？|连接密码是什么|连接码是多少|联机码是多少|交换码是多少', "What's the link code?|what is the link code|link code|trade code");
phrase('我在搜索|搜索中|正在搜索|我在搜', "I'm searching|i am searching|searching|searching now");
phrase('加入我的房间|来我的房间|进我房间|加入我的房間', 'Join my room|join my lobby|come to my room');
phrase('我来开房|我建房|我来建房|我开房|我开房间', "I'll host|i will host|let me host|i'll create a room");
phrase('房间开好了|房间建好了|开好房了|房间已创建|房間開好了', 'The room is open|room is open|room created|the room is ready');
phrase('房间号是多少？|房间码是多少|房间号多少|房间号呢|房間號是多少|房间号|房间码|房间码是什么', "What's the room code?|what is the room code|room code|room id|what's the room id|what is the room id|room code please|code please", {
    ja: '部屋番号は|部屋番号は何ですか', ko: '방 번호가 뭐예요', es: 'cuál es el código de la sala', pt: 'qual o código da sala',
});
phrase('密码是多少？|密码是什么|密码多少|密码呢|密码|房间密码是多少|房间密码是什么|密碼是多少', "What's the password?|what is the password|password|passcode|what's the room password|password please|what is the room password", {
    ja: 'パスワードは|パスワードは何ですか', ko: '비밀번호가 뭐예요', es: 'cuál es la contraseña',
    pt: 'qual é a senha', fr: 'quel est le mot de passe', de: 'wie lautet das passwort', ru: 'какой пароль',
});
phrase('没有密码|无密码|没密码|沒有密碼', "No password|there's no password|there is no password");
phrase('密码不对|密码错误|密码错了|密碼錯誤', 'Wrong password|incorrect password|password wrong|password is wrong|the password is wrong|password incorrect|password is incorrect', {
    ja: 'パスワードが違います', ko: '비밀번호가 틀렸어요', es: 'contraseña incorrecta', fr: 'mot de passe incorrect',
});
phrase('房间码不对|房间号不对|房间号错了', 'Wrong room code|incorrect room code|room code is wrong|room code is incorrect|wrong code');
phrase('准备好了吗？|准备好没|准备好了？|好了吗|准备好了没|都准备好了吗|大家准备好了吗|準備好了嗎',
    'Are you ready?|ready?|ready yet|is everyone ready|everyone ready|you ready|all ready', {
        ja: '準備できましたか|準備はいいですか', ko: '준비됐어요|준비됐나요', es: 'estás listo|están listos',
        pt: 'estão prontos', fr: 'tu es prêt|vous êtes prêts', de: 'seid ihr bereit', ru: 'готовы',
    });
phrase('我准备好了|准备好了|好了|已准备|我好了|我已准备好|我準備好了|準備好了', "I'm ready|i am ready|im ready|ready|rdy|all set", {
    ja: '準備できました|準備完了', ko: '준비됐습니다|준비 완료', es: 'listo|lista|estoy listo|estoy lista',
    pt: 'estou pronto|pronto', fr: 'je suis prêt|je suis prête', de: 'ich bin bereit|bereit', ru: 'готов|я готов|готова',
});
phrase('还没准备好|我还没准备好|還沒準備好|还没好', "I'm not ready yet|not ready|i'm not ready|i am not ready|not ready yet", {
    ja: 'まだ準備できていません', ko: '아직 준비 안 됐어요', es: 'no estoy listo', pt: 'não estou pronto', fr: 'je ne suis pas prêt',
});
phrase('等一下|稍等|等等|稍等一下|请稍等|等一会儿|等会|等下|等一等|等一下下|請稍等', 'Wait a moment|wait|wait a second|one moment|one sec|hold on|please wait|wait a bit|just a second|just a minute', {
    ja: 'ちょっと待って|少々お待ちください|待ってください|待って', ko: '잠시만요|잠깐만요', es: 'espera|un momento',
    pt: 'espera aí|um momento', fr: 'attends|un instant', de: 'warte kurz', ru: 'подожди|секунду', it: 'aspetta', id: 'tunggu sebentar',
});
phrase('等我一下|等我|等等我|等下我|等我一会|等我一会儿|等我一下吧|等我下', 'Wait for me|please wait for me|wait for me please', {
    ja: '私を待って', ko: '기다려 주세요', es: 'espérame', pt: 'me espera', fr: 'attends-moi', de: 'warte auf mich', ru: 'подожди меня',
});
phrase('我马上来|马上来|马上到|快到了|我馬上來', "I'll be there soon|on my way|omw|i'm coming|i am coming|i'm on my way");
phrase('我马上回来|马上回来|我去去就回', "I'll be right back|brb|be right back|i'll be back soon");
phrase('我回来了|回来了|我回來了', "I'm back|back|i am back");
phrase('我暂时离开一下|我先离开一下|暂离', "I'm away for a moment|afk");
phrase('等人齐了再开始|人齐再开|等人齐|等人满', "Let's wait for everyone|wait for everyone|wait until everyone is here");
phrase('先别开始|先别开|别开|不要开始|先别开始游戏', "Don't start yet|do not start yet|don't start|dont start|dont start yet");
phrase('可以开始了吗？|可以开始吗|可以开了吗|能开始了吗|能开了吗|可以開始了嗎', 'Can we start?|can we start now|shall we start|start?');
phrase('什么时候开始？|几点开始|几点开|什么时候开|什麼時候開始', 'When do we start?|what time do we start|when are we starting|when does it start');
phrase('开始吧|开吧|开始|开了|可以开始了|开始游戏|开游戏吧|可以开了|开打吧|開始吧', "Let's start|start|start now|lets start|start game|start the game|let's start the game", {
    ja: '始めましょう|始めよう|スタート', ko: '시작하자|시작해요', es: 'empecemos|vamos a empezar',
    pt: 'vamos começar', fr: 'on commence', de: 'fangen wir an', ru: 'начинаем',
});
phrase('走吧|出发|出发吧|冲啊', "Let's go|lets go|go|go go go", {
    ja: '行こう|行きましょう', ko: '가자', es: 'vamos', pt: 'bora', fr: "c'est parti", ru: 'поехали',
});
phrase('找不到房间|我找不到房间|看不到房间|搜不到房间|找不到房間', "I can't find the room|can't find the room|cannot find room|i cannot find the room|i can't see the room", {
    ja: '部屋が見つかりません', ko: '방을 찾을 수 없어요', es: 'no encuentro la sala', pt: 'não encontro a sala',
});
phrase('我进不去|进不去|进不去房间|我进不去房间|无法加入房间|進不去', "I can't join|can't join|i cannot join|i can't join the room|i can't get in|cant join", {
    ja: '入れません|参加できません', ko: '들어갈 수 없어요', es: 'no puedo entrar|no puedo unirme', pt: 'não consigo entrar',
    fr: 'je ne peux pas rejoindre', de: 'ich kann nicht beitreten', ru: 'не могу войти',
});
phrase('连接失败|连不上|我连不上|无法连接|連不上', "I can't connect|connection failed|can't connect|cannot connect|i cannot connect");
phrase('我掉线了|掉线了|掉了|断线了|我掉線了', 'I got disconnected|disconnected|i disconnected|i got kicked offline|dc', {
    ja: '切断されました|落ちました', ko: '연결이 끊겼어요', es: 'me desconecté', pt: 'caí', fr: 'je suis déconnecté',
});
phrase('我重新连接一下|我重连一下|我重进一下|我重连|重新连接中|重连中', "I'm reconnecting|reconnecting|i'll reconnect|let me reconnect");
phrase('重新进房间|重进一下|重新加入|重新连接', 'Please rejoin|rejoin|reconnect|join again');
phrase('太卡了|好卡|卡死了|延迟很高|延迟太高了|网络很卡|网络不好|太卡了吧', "It's lagging|lag|lagging|too much lag|high ping|i'm lagging|so laggy|it's laggy", {
    ja: 'ラグい|重いです', ko: '렉이 심해요', es: 'mucho lag', pt: 'muito lag', fr: 'ça lag', ru: 'лагает',
});
phrase('换个节点吧|换节点|换个服务器吧', "Let's switch servers|change server|switch servers");
phrase('再试一次|再试试|再试一下', 'Try again|please try again');
phrase('跟我来|跟着我|跟我走|跟我來', 'Follow me|come with me', {
    ja: 'ついてきて', ko: '따라와', es: 'sígueme', pt: 'me siga', fr: 'suis-moi', de: 'folge mir', ru: 'за мной',
});
phrase('救我|帮帮我|救命|帮我一下', 'Help me|help|please help|help me please', {
    ja: '助けて|助けてください', ko: '도와주세요', es: 'ayuda|ayúdame', pt: 'socorro|me ajuda', fr: 'aide-moi', ru: 'помоги',
});
phrase('小心|当心|注意安全', 'Watch out|be careful|careful', { ja: '気をつけて', ko: '조심해', es: 'cuidado', fr: 'attention', ru: 'осторожно' });
phrase('干得好|漂亮|厉害|打得好|好样的|牛啊|干得漂亮|好厉害', 'Well played|nice|nice one|good job|great job|wp', {
    ja: 'ナイス|すごい', ko: '잘했어요|나이스', es: 'bien jugado', pt: 'mandou bem', fr: 'bien joué', de: 'gut gespielt', ru: 'молодец',
});
phrase('打得不错|打得很棒|这局打得不错|这局打得真好', 'Good game|gg|ggwp|gg wp|good game well played', {
    ja: 'いい試合でした', ko: '좋은 게임이었어요', es: 'buena partida', pt: 'bom jogo', fr: 'bonne partie', de: 'gutes spiel', ru: 'хорошая игра',
});
phrase('祝你好运|祝好运', 'Good luck|gl');
phrase('祝大家玩得开心|玩得开心', 'Have fun|hf');
phrase('祝好运，玩得开心|祝大家好运玩得开心', 'Good luck and have fun|glhf|gl hf');
phrase('我们赢了|赢了', 'We won|we win');
phrase('我们输了|输了', 'We lost');
phrase('再来一局吗？|再来一把吗|还玩吗|再来吗|再来一局嗎|还来吗|再来一局？|再来一把？', 'Another round?|one more game|one more round|play again|rematch|another game', {
    ja: 'もう一回|もう一戦どうですか', ko: '한 판 더|한 판 더 할까요', es: 'otra partida|otra ronda',
    pt: 'mais uma|outra partida', fr: 'on rejoue|encore une partie', de: 'noch eine runde', ru: 'ещё раз|еще раз',
});
phrase('再来一局|再来一把|再来|再打一局|再来一局吧|再來一局', "Let's play again|let's play another round|let's play one more game");
phrase('最后一局|最后一把|最後一局', 'Last game|last round|one last game');
phrase('我先下了|我下了|我要走了|我先走了|下了|我得走了', "I have to go|gotta go|gtg|i'm leaving|i have to leave");
phrase('谢谢大家|感谢大家|謝謝大家', 'Thanks everyone|thank you all|thanks all');
phrase('谢谢你一起玩|谢谢陪我玩|感谢一起玩', 'Thanks for playing|thank you for playing', {
    ja: '遊んでくれてありがとう', es: 'gracias por jugar', pt: 'obrigado por jogar', fr: "merci d'avoir joué", ru: 'спасибо за игру',
});

const labels = new Map();
function identifier(zh, en, aliases) {
    for (const name of [zh, en, ...aliases]) {
        labels.set(key(name), { zh, en, source: /\p{Script=Han}/u.test(name) ? 'zh' : 'en' });
    }
}
identifier('房间码', 'Room code', ['房间号', '房間號', '房間碼', 'room id', 'code', 'the room code']);
identifier('密码', 'Password', ['房间密码', '密碼', 'room password', 'passcode']);
identifier('连接密码', 'Link code', ['连接码', '联机码', '交换码', 'trade code']);
identifier('好友码', 'Friend code', ['好友代码', '我的好友码', '我的好友代码', 'my friend code']);

// Keep identifiers as typed, including leading zeroes and mixed case.
function readCode(value, source) {
    const code = /^(.{1,20}?)(\s*(?:[：:#=是]|\bis\b)\s*|\s+|(?=\d))([a-z0-9][a-z0-9_-]{0,31})$/iu.exec(value);
    if (!code) return;
    const [, name, separator, token] = code;
    const label = labels.get(key(name));
    if (!label || (source !== 'auto' && source !== label.source)) return;
    // Bare words in "code review" or "password expired" are not identifiers.
    if (!/[：:#=是]/u.test(separator) && !/[\d_-]/u.test(token)) return;
    return { source: label.source, zh: label.zh + '：' + token, en: label.en + ': ' + token };
}

function lookup(value, source, question) {
    const id = key(value);
    const ask = question && questions.get(id);
    if (ask && (source === 'auto' || ask.source === source)) return ask;
    const entry = phrases.get(id)?.find(row => source === 'auto' || row.source === source);
    if (entry) return entry;
    const code = readCode(value, source);
    if (code) return code;
    const codes = value.split(/\s+(?=房间密码|密码|密碼|(?:room )?password|passcode)/iu);
    if (codes.length === 2) {
        const room = readCode(codes[0], source);
        const password = readCode(codes[1], source);
        if (room && password && room.source === password.source) {
            return { source: room.source, zh: room.zh + '，' + password.zh,
                en: room.en + ', ' + password.en[0].toLowerCase() + password.en.slice(1) };
        }
    }
    const lang = /\p{Script=Han}/u.test(value) ? 'zh' : 'en';
    if (source !== 'auto' && source !== lang) return;
    const players = /^(?:(?:还|還)?[差缺]\s*(\d{1,2})\s*[个個]?人?|(?:we )?need (\d{1,2}) more(?: players?)?)$/iu.exec(value);
    if (players) {
        const n = players[1] || players[2];
        return { source: lang, zh: '还差' + n + '人', en: 'We need ' + n + ' more player' + (n === '1' ? '' : 's') };
    }
    const wait = /^(?:等我?\s*(\d{1,3})\s*分[钟鐘]|(?:please )?wait (?:for )?(\d{1,3}) min(?:ute)?s?)$/iu.exec(value);
    const start = /^(?:(\d{1,3})\s*分[钟鐘][后後](?:开|開)始|(?:we )?start in (\d{1,3}) min(?:ute)?s?)$/iu.exec(value);
    const time = wait || start;
    if (time) {
        const n = time[1] || time[2];
        const minutes = n + ' minute' + (n === '1' ? '' : 's');
        return start ? { source: lang, zh: n + '分钟后开始', en: 'We start in ' + minutes }
            : { source: lang, zh: '等' + n + '分钟', en: (value.startsWith('等我') ? 'Give me ' : 'Wait ') + minutes };
    }
}

const punctuation = { '！': '!', '？': '?', '。': '.', '，': ',', '、': ',', '；': ';' };
const localized = { '!': '！', '?': '？', '.': '。', ',': '，', ';': '；' };
function local(text, target, source) {
    // Do not localize separators inside IP addresses, versions or quantities.
    const parts = text.split(/((?:[!?;！？。，、；…\r\n]|(?<!\d)[.,]|[.,](?!\d))+)/u);
    const languages = new Set();
    let result = '';
    for (let i = 0; i < parts.length; i += 2) {
        const part = parts[i].trim();
        const stop = parts[i + 1] || '';
        let output = part;
        if (/\p{L}/u.test(part)) {
            // Preserve mentions and emoji around a known phrase.
            const prefix = part.match(/^(?:@[\p{L}\p{N}_-]+\s+)?[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\s]*/u)[0];
            const core = part.slice(prefix.length).replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\s]+$/u, '');
            const match = lookup(core, source, /[?？]/u.test(stop));
            if (!match) return null;
            languages.add(match.source);
            if (match.source !== target) {
                let translated = /[!?.,;！？。，、；…]/u.test(stop) ? match[target].replace(/[?？]$/u, '') : match[target];
                if (target === 'en' && result.endsWith(',') && !/^I\b|^OK\b/u.test(translated)) {
                    translated = translated[0].toLowerCase() + translated.slice(1);
                }
                output = prefix + translated + part.slice(prefix.length + core.length);
            }
        }
        if (target === 'en' && output && result && !/[\r\n]$/u.test(result)) result += ' ';
        const marks = target === 'zh' ? localized : punctuation;
        result += output + stop.replace(/./gu, mark => marks[mark] || mark);
    }
    if (!languages.size) return null;
    const detected = languages.size === 1 ? languages.values().next().value : 'auto';
    return { text: result, source: detected };
}

function language(value) {
    if (typeof value !== 'string' || !/^[a-z]{2,3}(?:-[a-zA-Z]{2,4}){0,2}$/i.test(value)) return null;
    return value.split('-')[0].toLowerCase();
}

function validText(text, limit) {
    return typeof text === 'string' && text.length <= limit && text.isWellFormed() && text.trim() !== '' &&
        !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text);
}

function content(text) {
    return key(text).replace(/[\p{P}\p{Z}\s]/gu, '');
}

function serviceUrl(endpoint) {
    if (typeof endpoint !== 'string' || !endpoint || endpoint.length > 2048) return null;
    const url = URL.parse(endpoint);
    if (!url || url.username || url.password || url.search || url.hash) return null;
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return null;
    if (url.pathname === '/') url.pathname = '/translate';
    return url;
}

// Bound the decoded body even for chunked or compressed responses.
async function request(url, body, timeoutMs) {
    const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body,
    });
    if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 400 || response.status === 422) return null;
        throw new Error('Translation unavailable');
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
        length += chunk.length;
        if (length > 32768) throw new Error('Translation response too large');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createTranslator({
    env = process.env,
    endpoint = env.ROOMCIRCUIT_TRANSLATE_URL,
    apiKey = env.ROOMCIRCUIT_TRANSLATE_API_KEY,
    timeoutMs = 6000,
} = {}) {
    const url = serviceUrl(endpoint);
    const timeout = Number.isInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 15000) : 6000;
    const pending = new Map();
    async function translate(text, target, source = 'auto') {
        const original = typeof text === 'string' ? text : '';
        source = source === 'auto' ? source : language(source);
        const unchanged = (reason, detected = source) => ({
            text: original, source: detected || 'auto', target, translated: false, provider: 'none', reason,
        });
        if (!source || !['zh', 'en'].includes(target) || !validText(original, 2048)) {
            return unchanged('invalid');
        }
        if (source === target) return unchanged('same_language');
        if (!/\p{L}/u.test(original)) return unchanged('unsupported');
        const known = local(original, target, source);
        if (known) {
            if (known.source === target) return unchanged('same_language', target);
            return { ...known, target, translated: true, provider: 'local' };
        }
        if (!url) return unchanged(endpoint ? 'unavailable' : 'unsupported');

        // Requests share a short-lived promise when multiple participants
        // translate the same message. No history or completed cache is kept.
        const body = JSON.stringify({ q: original, source, target, format: 'text', api_key: apiKey || undefined });
        let job = pending.get(body);
        if (!job) {
            if (pending.size >= 4) return unchanged('unavailable');
            job = request(url, body, timeout).finally(() => pending.delete(body));
            pending.set(body, job);
        }
        try {
            const data = await job;
            if (data === null) return unchanged('unsupported');
            const detected = source === 'auto' ? language(data.detectedLanguage?.language) || source : source;
            if (detected === target) return unchanged('same_language', detected);
            if (data.error || !validText(data.translatedText, 8192)) return unchanged('unavailable');
            const result = data.translatedText.trim();
            if (content(result) === content(original) || !(target === 'zh' ? /\p{Script=Han}/u : /[a-z]/i).test(result)) {
                return unchanged('unsupported', detected);
            }
            return { text: result, source: detected, target, translated: true, provider: 'libretranslate' };
        } catch {
            // Neither messages, provider diagnostics nor credentials belong in logs.
            return unchanged('unavailable');
        }
    }
    return { translate };
}

module.exports = { createTranslator };
