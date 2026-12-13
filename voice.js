'use strict';
/* ==========================================================================
   NEXUS Voice (v1.1)
   --------------------------------------------------------------------------
   Teknologi: Web Speech API bawaan Chrome (SpeechRecognition + speechSynthesis).
   - Tanpa API key, tanpa biaya, tanpa backend.
   - Di Chrome, audio mikrofon dikirim ke layanan pengenalan suara Google selama
     mikrofon aktif. Karena itu persetujuan eksplisit diminta sebelum aktif.
   - "Hey NEXUS" dideteksi dari TRANSKRIP (bukan engine wake word khusus):
     mikrofon harus mendengarkan terus selama mode siaga. Statusnya: EKSPERIMENTAL.
   - Pengaturan disimpan di key terpisah 'nexus.voice' (tidak menyentuh 'nexus.v1').
   - Mikrofon TIDAK PERNAH aktif saat Voice Mode mati atau halaman di latar belakang.
   ========================================================================== */
const Voice={
  K:'nexus.voice',
  SR:window.SpeechRecognition||window.webkitSpeechRecognition||null,
  synth:window.speechSynthesis||null,
  isAndroid:/Android/i.test(navigator.userAgent),
  S:null,voices:[],
  state:'off',on:false,active:false,starting:false,micLive:false,speaking:false,hiddenPaused:false,
  rec:null,cmdBase:0,transcript:'',interim:false,err:null,notice:'',level:0,
  quick:0,netFails:0,turn:0,sessionStart:0,lastEvt:0,ac:null,voiceTries:0,starts:[],lastActive:0,
  IDLE_MS:10*60*1000,MAX_STARTS_PER_MIN:20,
  T:{},viz:{cv:null,raf:0,last:0,t:0},

  /* ---------- settings ---------- */
  defaults(){return{consent:false,lang:'id-ID',wake:true,perUtt:this.isAndroid,speak:true,speakTyped:false,chime:true,textOnly:false,rate:.95,pitch:.85,voices:{id:'',en:''},voiceIds:[]};},
  loadSettings(){
    const d=this.defaults();
    try{
      const r=JSON.parse(localStorage.getItem(this.K)||'null');
      if(r&&typeof r==='object'){
        d.consent=r.consent===true;
        d.lang=r.lang==='en-US'?'en-US':'id-ID';
        ['wake','perUtt','speak','speakTyped','chime','textOnly'].forEach(k=>{if(typeof r[k]==='boolean')d[k]=r[k];});
        d.rate=clamp(+r.rate||d.rate,.6,1.4);d.pitch=clamp(+r.pitch||d.pitch,.5,1.3);
        if(Array.isArray(r.voiceIds))d.voiceIds=r.voiceIds.filter(x=>typeof x==='string').slice(-200);
        if(r.voices&&typeof r.voices==='object')d.voices={id:String(r.voices.id||'').slice(0,200),en:String(r.voices.en||'').slice(0,200)};
      }
    }catch(e){}
    this.S=d;
  },
  saveSettings(){try{localStorage.setItem(this.K,JSON.stringify(this.S));}catch(e){}},
  setSetting(k,v){
    if(!(k in this.S))return;
    if(k==='rate')v=clamp(+v,.6,1.4);
    if(k==='pitch')v=clamp(+v,.5,1.3);
    this.S[k]=v;this.saveSettings();
    if(k==='textOnly'&&v){this.disable('user');this.cancelSpeech();}
    if(['lang','wake','perUtt'].includes(k)&&this.on){this.stopRec();this.cancelTimers();this.state='standby';this.afterSettingChange();}
    if(k==='lang'||k==='wake'||k==='perUtt')this.renderSettings();
    this.ui();
  },
  setVoicePref(lang,uri){this.S.voices[lang]=uri;this.saveSettings();this.renderSettings();},
  afterSettingChange(){if(this.on&&this.S.wake)this.startSoon(300);},

  isVoice(id){return !!(this.S&&this.S.voiceIds.includes(id));},
  markVoice(id){if(!id)return;this.S.voiceIds.push(id);this.S.voiceIds=this.S.voiceIds.slice(-200);this.saveSettings();},

  /* ---------- capability ---------- */
  supported(){return !!this.SR;},
  secure(){return window.isSecureContext!==false;},
  ttsOk(){return !!(this.synth&&window.SpeechSynthesisUtterance);},
  wakeMode(){return this.S.wake;},
  perUtt(){return this.S.perUtt||!this.S.wake;},
  blockReason(){
    if(this.S.textOnly)return 'Mode teks saja aktif: mikrofon dan suara dimatikan sepenuhnya.';
    if(!this.supported())return 'Browser ini tidak mendukung pengenalan suara (Web Speech API). Gunakan Chrome di Android.';
    if(!this.secure())return 'Halaman ini bukan konteks aman (HTTPS/localhost), sehingga Chrome memblokir mikrofon.';
    return '';
  },

  /* ---------- helpers ---------- */
  setT(n,fn,ms){clearTimeout(this.T[n]);this.T[n]=setTimeout(fn,ms);},
  clrT(n){clearTimeout(this.T[n]);delete this.T[n];},
  cancelTimers(){Object.keys(this.T).forEach(n=>this.clrT(n));},
  findWake(txt){
    const m=/\b(?:hey|hei|hay|hai|hi|ok|okay)[\s,.!\-]*(?:nex|neks|nek|neck)[\s\-]*(?:us|is|es|sus|ss|as)\b/i.exec(txt||'');
    return m?{end:m.index+m[0].length}:null;
  },
  ensureAC(){
    if(this.ac)return;
    try{const C=window.AudioContext||window.webkitAudioContext;if(C)this.ac=new C();}catch(e){}
  },
  chime(kind){
    if(!this.S.chime||!this.ac)return;
    try{
      const ac=this.ac;if(ac.state==='suspended')ac.resume();
      const seq={on:[[660,0],[880,.11]],wake:[[740,0],[990,.1]],off:[[740,0],[494,.11]],err:[[240,0],[190,.13]]}[kind]||[];
      seq.forEach(([f,d])=>{
        const o=ac.createOscillator(),g=ac.createGain(),t0=ac.currentTime+d;
        o.type='sine';o.frequency.value=f;
        g.gain.setValueAtTime(.0001,t0);g.gain.exponentialRampToValueAtTime(.06,t0+.015);g.gain.exponentialRampToValueAtTime(.0001,t0+.16);
        o.connect(g);g.connect(ac.destination);o.start(t0);o.stop(t0+.18);
      });
    }catch(e){}
  },
  setErr(msg,acts=[],info=false){this.err=msg?{msg,acts,info}:null;},
  logSave(text){log(text,'system');save();},

  /* ---------- lifecycle ---------- */
  init(){
    this.loadSettings();
    if(this.synth){
      this.refreshVoices();
      try{this.synth.addEventListener('voiceschanged',()=>this.refreshVoices());}catch(e){}
    }
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden)this.pauseHidden();else this.resumeVisible();
    });
    window.addEventListener('pagehide',()=>{this.stopRec();this.cancelSpeech();});
    document.addEventListener('freeze',()=>this.pauseHidden());
    setInterval(()=>this.watchdog(),5000);
    this.ui();
  },
  refreshVoices(){
    try{this.voices=this.synth.getVoices()||[];}catch(e){this.voices=[];}
    if(!this.voices.length&&this.voiceTries<6){this.voiceTries++;setTimeout(()=>this.refreshVoices(),600);}
    this.renderSettings();
  },
  enable(){
    if(this.S.textOnly){toast('Mode teks saja aktif. Matikan di pengaturan Voice untuk memakai suara.','err');return;}
    const why=this.blockReason();
    if(why){this.setErr(why,[{a:'voice-help',l:'Bantuan'}]);this.state='error';this.ui();toast('Voice Mode tidak dapat diaktifkan','err');return;}
    this.ensureAC();
    if(!this.S.consent){this.consentModal();return;}
    this.doEnable();
  },
  consentModal(){
    openModal({
      title:'Aktifkan Voice Mode?',submitLabel:'Saya setuju, aktifkan',
      html:`<div class="vset"><ul class="consent-list">
        <li><b>Mikrofon baru aktif setelah Anda menyetujui ini</b> dan meminta izin dari Chrome. Anda bisa menghentikannya kapan saja dengan tombol STOP.</li>
        <li><b>Audio dikirim ke layanan Google.</b> Chrome memakai server pengenalan suara Google untuk mengubah ucapan menjadi teks. NEXUS sendiri tidak mengirim audio ke server mana pun dan tidak merekam atau menyimpan audio.</li>
        <li><b>Mode wake word</b> membuat mikrofon mendengarkan terus-menerus selama Voice Mode aktif (audio ikut dikirim ke Google selama itu). Matikan opsi di bawah bila ingin mikrofon hanya aktif saat Anda menekan tombol Bicara.</li>
        <li>Mikrofon otomatis berhenti saat halaman masuk ke latar belakang.</li>
        <li>Transkrip hanya diproses oleh simulasi lokal NEXUS dan tersimpan sebagai riwayat chat di perangkat ini.</li></ul>
        <label class="check-row"><input type="checkbox" name="wake" checked><span>Gunakan wake word "Hey NEXUS" (eksperimental, mikrofon mendengarkan terus)</span></label></div>`,
      onSubmit:d=>{this.S.consent=true;this.S.wake=!!d.wake;this.saveSettings();this.doEnable();}
    });
  },
  doEnable(){
    this.ensureAC();
    this.on=true;this.turn++;this.err=null;this.notice='';this.hiddenPaused=false;this.quick=0;this.netFails=0;this.starts=[];this.lastActive=Date.now();
    this.transcript='';this.state='standby';
    this.chime('on');
    this.logSave('Voice Mode diaktifkan');
    this.ui();
    if(this.S.wake)this.start();
  },
  disable(reason){
    const was=this.on;
    this.turn++;this.on=false;
    this.cancelTimers();this.stopRec();this.cancelSpeech();
    this.state='off';this.transcript='';this.hiddenPaused=false;
    if(was){this.chime('off');this.logSave('Voice Mode dimatikan');}
    if(reason!=='error')this.err=null;
    this.ui();
  },
  revoke(){
    this.disable('user');
    this.S.consent=false;this.saveSettings();this.renderSettings();
    toast('Persetujuan dicabut. Voice Mode meminta persetujuan lagi saat diaktifkan.');
  },
  retry(){this.err=null;this.starts=[];this.lastActive=Date.now();if(this.on){this.state='standby';this.quick=0;this.netFails=0;this.ui();if(this.S.wake)this.start();}else this.enable();},
  fatal(msg,acts){
    this.turn++;this.on=false;this.cancelTimers();this.stopRec();this.cancelSpeech();
    this.state='error';this.chime('err');this.setErr(msg,acts||[{a:'voice-retry',l:'Coba lagi'},{a:'voice-help',l:'Bantuan izin'}]);this.ui();
  },
  pauseHidden(){
    if(!this.on||this.hiddenPaused)return;
    this.hiddenPaused=true;this.cancelTimers();this.stopRec();this.cancelSpeech();
    this.state='paused';this.notice='Dijeda: halaman di latar belakang. Mikrofon mati.';this.ui();
  },
  resumeVisible(){
    if(!this.hiddenPaused)return;
    this.hiddenPaused=false;this.notice='';this.lastActive=Date.now();
    if(!this.on)return;
    this.state='standby';this.ui();
    if(this.S.wake)this.startSoon(300);
  },

  /* ---------- recognition ---------- */
  startSoon(ms){this.setT('start',()=>this.start(),ms);},
  start(){
    if(!this.on||this.starting||this.active||document.hidden||!this.SR)return;
    if(!this.S.wake&&this.state!=='listening')return;
    if(this.state==='processing'||this.state==='speaking')return;
    const now=Date.now();
    this.starts=this.starts.filter(t=>now-t<60000);
    if(this.starts.length>=this.MAX_STARTS_PER_MIN){
      this.cancelTimers();this.stopRec();this.state='paused';
      this.setErr('Pengenalan suara dimulai ulang terlalu sering ('+this.MAX_STARTS_PER_MIN+'x dalam 1 menit), jadi mikrofon dihentikan agar tidak berulang tanpa batas.',[{a:'voice-retry',l:'Coba lagi'},{a:'voice-stop',l:'Matikan Voice'}]);
      this.ui();return;
    }
    this.starts.push(now);
    let rec;
    try{rec=new this.SR();}catch(e){this.fatal('Tidak dapat membuat pengenalan suara: '+(e&&e.message||e));return;}
    rec.lang=this.S.lang;rec.continuous=!this.perUtt();rec.interimResults=true;rec.maxAlternatives=1;
    rec.onstart=()=>{if(rec!==this.rec)return;this.active=true;this.starting=false;this.micLive=true;this.sessionStart=Date.now();this.lastEvt=Date.now();this.clrT('startwd');this.ui();};
    rec.onaudiostart=()=>{if(rec!==this.rec)return;this.lastEvt=Date.now();this.micLive=true;this.ui();};
    rec.onspeechstart=()=>{if(rec!==this.rec)return;this.lastEvt=Date.now();this.level=Math.min(1,this.level+.5);};
    rec.onresult=e=>{if(rec!==this.rec)return;this.onResult(e);};
    rec.onerror=e=>{if(rec!==this.rec)return;this.onError(e&&e.error);};
    rec.onend=()=>{if(rec!==this.rec)return;this.onEnd();};
    this.rec=rec;this.starting=true;this.sessionStart=Date.now();
    try{rec.start();}catch(e){this.starting=false;this.rec=null;this.setT('start',()=>this.start(),800);return;}
    this.setT('startwd',()=>{if(this.starting&&this.rec===rec){this.stopRec();this.quick++;this.startSoon(400);}},6000);
  },
  stopRec(){
    const r=this.rec;this.rec=null;this.active=false;this.starting=false;this.micLive=false;
    this.clrT('startwd');this.clrT('start');
    if(r){try{r.onresult=r.onend=r.onerror=r.onstart=null;r.abort();}catch(e){}}
  },
  watchdog(){
    if(this.on&&!this.hiddenPaused&&Date.now()-this.lastActive>this.IDLE_MS){
      this.disable('idle');toast('Voice Mode dimatikan otomatis setelah '+Math.round(this.IDLE_MS/60000)+' menit tanpa aktivitas.');return;
    }
    if(!this.on||this.hiddenPaused||!this.active)return;
    if(Date.now()-this.lastEvt>60000){this.stopRec();this.startSoon(300);}
  },
  onResult(e){
    this.lastEvt=Date.now();this.lastActive=Date.now();this.quick=0;this.netFails=0;this.level=Math.min(1,this.level+.35);
    const res=e.results;if(!res||!res.length)return;
    if(this.state==='standby'&&this.S.wake){
      for(let i=e.resultIndex||0;i<res.length;i++){
        if(this.findWake(res[i][0].transcript)){this.cmdBase=i;this.enterListening(true);break;}
      }
    }
    if(this.state!=='listening')return;
    const parts=[];
    for(let i=this.cmdBase;i<res.length;i++){
      let t=res[i][0].transcript;
      if(i===this.cmdBase){const w=this.findWake(t);if(w)t=t.slice(w.end);}
      parts.push(t);
    }
    const cmd=parts.join(' ').replace(/^[\s,.!?\-]+/,'').trim();
    const final=res[res.length-1].isFinal;
    this.transcript=cmd;this.interim=!final;
    this.setT('listen',()=>this.listenTimeout(),final?9000:7000);
    this.ui();
    if(cmd&&final)this.submit(cmd);
  },
  enterListening(fromWake){
    this.state='listening';this.transcript='';this.interim=true;this.notice='';
    if(!fromWake)this.cmdBase=0;
    this.chime('wake');
    this.setT('listen',()=>this.listenTimeout(),9000);
    this.ui();
  },
  listenTimeout(){
    if(this.state!=='listening')return;
    this.transcript='';this.state='standby';this.notice='Tidak ada perintah terdengar.';
    this.chime('off');
    if(!this.S.wake)this.stopRec();
    this.ui();
  },
  ptt(){
    if(!this.on||this.hiddenPaused)return;
    if(this.state==='listening'){this.clrT('listen');this.transcript='';this.state='standby';this.stopRec();this.notice='';this.ui();if(this.S.wake)this.startSoon(300);return;}
    if(this.state!=='standby')return;
    this.lastActive=Date.now();
    this.stopRec();this.cmdBase=0;this.enterListening(false);this.start();
  },
  onError(code){
    this.lastEvt=Date.now();
    if(code==='no-speech'||code==='aborted')return;
    if(code==='not-allowed'||code==='service-not-allowed'){
      this.fatal(code==='not-allowed'
        ?'Izin mikrofon ditolak atau diblokir. Buka ikon gembok di address bar Chrome → Izin → Mikrofon → Izinkan, lalu tekan Coba lagi.'
        :'Layanan pengenalan suara diblokir (mungkin dinonaktifkan di pengaturan Android/Google atau dibatasi kebijakan). Cek Bantuan izin.');
      return;
    }
    if(code==='audio-capture'){this.fatal('Mikrofon tidak ditemukan atau sedang dipakai aplikasi lain. Tutup aplikasi yang memakai mikrofon, lalu coba lagi.');return;}
    if(code==='language-not-supported'){this.fatal('Bahasa pengenalan suara tidak didukung perangkat ini. Pilih bahasa lain di System Profile.');return;}
    if(code==='network'){
      this.netFails++;
      if(this.netFails>=3){this.stopRec();this.cancelTimers();this.state='paused';this.notice='';
        this.setErr('Pengenalan suara tidak dapat menjangkau layanan Google (koneksi internet bermasalah). Mikrofon dimatikan sementara.',[{a:'voice-retry',l:'Coba lagi'},{a:'voice-stop',l:'Matikan Voice'}]);this.ui();}
    }
  },
  onEnd(){
    const dur=Date.now()-this.sessionStart;
    this.rec=null;this.active=false;this.starting=false;this.micLive=false;
    if(!this.on||this.hiddenPaused){this.ui();return;}
    if(this.state==='processing'||this.state==='speaking'||this.state==='paused'||this.state==='error'){this.ui();return;}
    if(this.state==='listening'&&!this.S.wake){
      /* mode tekan-bicara: sesi berakhir tanpa hasil akhir */
      this.clrT('listen');this.state='standby';this.notice=this.transcript?'':'Tidak ada ucapan terdengar.';this.transcript='';this.ui();return;
    }
    if(dur<1500)this.quick++;else this.quick=0;
    if(this.quick>=6){
      this.cancelTimers();this.state='paused';
      this.setErr('Pengenalan suara terus berhenti sendiri di perangkat ini. Mikrofon dimatikan agar tidak berulang tanpa henti.',[{a:'voice-retry',l:'Coba lagi'},{a:'voice-stop',l:'Matikan Voice'}]);
      this.ui();return;
    }
    this.ui();
    if(this.S.wake||this.state==='listening')this.startSoon(Math.min(4000,250*Math.pow(2,this.quick)));
  },

  /* ---------- turn: command → reply → speech ---------- */
  async submit(text){
    if(this.state!=='listening')return;
    const turn=++this.turn;
    this.clrT('listen');this.stopRec();
    this.state='processing';this.transcript=text;this.interim=false;this.notice='';this.ui();
    const nav=this.parseNav(text);
    if(nav){
      this.notice='';location.hash='#/'+nav.id;
      if(this.S.speak&&this.ttsOk()&&!document.hidden){this.state='speaking';this.ui();await this.speak(nav.say,nav.lang);if(turn!==this.turn||!this.on)return;}
      this.afterTurn();return;
    }
    const r=await sendChat(text,{voice:true});
    if(r&&r.userId)this.markVoice(r.userId);
    if(turn!==this.turn||!this.on)return;
    if(!r){this.notice='NEXUS sedang memproses pesan lain. Coba lagi.';}
    else if(this.S.speak&&this.ttsOk()&&!document.hidden){
      this.state='speaking';this.ui();
      await this.speak(r.text,LocalSim.lang(text));
      if(turn!==this.turn||!this.on)return;
    }else if(r&&!(this.S.speak&&this.ttsOk())){
      this.notice='Suara balasan tidak aktif/tersedia — balasan ada di riwayat chat.';
    }
    this.afterTurn();
  },
  parseNav(text){
    const m=/^(?:buka|open|go to|pergi ke)\s+(?:halaman\s+|page\s+)?(.+?)[.!?]*$/i.exec(text.trim());
    if(!m)return null;
    const k=m[1].trim().toLowerCase();
    const P=[[/^(dashboard|home|beranda)$/,'dashboard','Dashboard'],[/^(command( center)?|chat|percakapan)$/,'command','Command Center'],
      [/^(proyek|project|projects)$/,'projects','Proyek'],[/^(tugas|task|tasks)$/,'tasks','Tugas'],
      [/^(knowledge|catatan|notes?|pengetahuan)( center)?$/,'knowledge','Knowledge Center'],[/^(profil|profile|sistem|system|system profile|pengaturan|settings)$/,'profile','System Profile']];
    const h=P.find(x=>x[0].test(k));if(!h)return null;
    const lang=LocalSim.lang(text);
    return{id:h[1],lang,say:lang==='en'?`Opening ${h[2]}.`:`Membuka ${h[2]}.`};
  },
  afterTurn(){
    this.state='standby';this.ui();
    this.setT('clearTrans',()=>{if(this.state==='standby'){this.transcript='';this.ui();}},6000);
    if(this.S.wake)this.startSoon(500);
  },
  onTypedReply(text,failed){
    if(this.S.textOnly||failed||!text||!this.S.speakTyped||!this.ttsOk()||document.hidden)return;
    if(this.on&&this.state!=='standby')return;
    const resume=this.on&&this.S.wake;
    if(resume)this.stopRec();
    this.speaking=true;this.ui();
    const lastUser=[...S.chat].reverse().find(m=>m.role==='user');
    this.speak(text,lastUser?LocalSim.lang(lastUser.text):undefined).then(()=>{if(resume&&this.on&&this.state==='standby')this.startSoon(500);});
  },

  /* ---------- TTS ---------- */
  langOf(v){return v.lang||'';},
  matchLang(v,l){return l==='id'?/^(id|in)([-_]|$)/i.test(this.langOf(v)):/^en([-_]|$)/i.test(this.langOf(v));},
  score(v){
    const n=v.name||'';let s=0;
    if(/\b(female|woman|wanita|perempuan|gadis)\b/i.test(n)||/\b(samantha|zira|susan|hazel|karen|moira|tessa|victoria|siti|heera)\b/i.test(n))s-=4;
    else if(/\b(male|pria|laki-laki)\b/i.test(n)||/\b(andika|ardi|david|guy|mark|george|james|daniel|fred|alex|ryan|thomas|oliver|rishi|arthur|gordon|aaron)\b/i.test(n))s+=4;
    if(v.localService)s+=1;if(v.default)s+=.5;
    return s;
  },
  pickVoice(l){
    const list=this.voices.filter(v=>this.matchLang(v,l));
    const pref=this.S.voices[l];
    if(pref){const f=list.find(v=>v.voiceURI===pref);if(f)return{v:f,score:this.score(f),manual:true};}
    if(!list.length)return{v:null,score:0,none:true};
    const best=list.map(v=>({v,s:this.score(v)})).sort((a,b)=>b.s-a.s)[0];
    return{v:best.v,score:best.s,manual:false};
  },
  speak(text,forceLang){
    return new Promise(resolve=>{
      if(this.S.textOnly||!this.ttsOk()){resolve(false);return;}
      const plain=String(text).replace(/\*\*/g,'').replace(/[•]/g,'').replace(/\n+/g,'. ').slice(0,700);
      const l=forceLang||LocalSim.lang(plain);
      const p=this.pickVoice(l);
      const u=new SpeechSynthesisUtterance(plain);
      u.lang=p.v?p.v.lang:(l==='en'?'en-US':'id-ID');
      if(p.v)u.voice=p.v;
      u.rate=this.S.rate;u.pitch=this.S.pitch;u.volume=1;
      let done=false;
      const fin=ok=>{if(done)return;done=true;this.clrT('ttsWd');this.speaking=false;this.ui();resolve(ok);};
      u.onend=()=>fin(true);u.onerror=()=>fin(false);
      this.speaking=true;this.ui();
      this.setT('ttsWd',()=>{try{this.synth.cancel();}catch(e){}fin(false);},5000+plain.length*110);
      try{if(this.synth.speaking||this.synth.pending)this.synth.cancel();this.synth.speak(u);}catch(e){fin(false);}
    });
  },
  cancelSpeech(){
    if(this.synth){try{this.synth.cancel();}catch(e){}}
    this.clrT('ttsWd');
    if(this.speaking){this.speaking=false;}
  },
  stopSpeaking(){
    try{this.synth&&this.synth.cancel();}catch(e){}
    /* onend/onerror akan menyelesaikan promise; jaga-jaga bila tidak terpanggil */
    setTimeout(()=>{if(this.speaking){this.speaking=false;this.ui();}},300);
    this.ui();
  },
  test(){
    if(this.S.textOnly){toast('Mode teks saja aktif.','err');return;}
    if(!this.ttsOk()){toast('Text-to-speech tidak tersedia di browser ini.','err');return;}
    const l=this.S.lang==='en-US'?'en':'id';
    this.speak(l==='en'?'Hello, I am NEXUS. This is a voice test.':'Halo, saya NEXUS. Ini adalah tes suara.',l);
  },

  /* ---------- status text ---------- */
  label(){return{off:'IDLE',standby:'STANDBY',listening:'LISTENING',processing:'PROCESSING',speaking:'SPEAKING',paused:'PAUSED',error:'ERROR'}[this.state]||'IDLE';},
  summary(){
    if(!this.supported())return{badge:'Tidak didukung',cls:'b-off',note:'Browser ini tidak mendukung pengenalan suara.'};
    if(this.on)return{badge:'Aktif',cls:'b-ok',note:this.S.wake?'Mode wake word (eksperimental).':'Mode tekan-bicara.'};
    return{badge:'Tersedia',cls:'b-plan',note:'Belum diaktifkan. Aktifkan lewat Command Center.'};
  },
  statusText(l){
    if(!this.supported())return l==='en'?'Voice: **not supported** by this browser':'Voice: **tidak didukung** browser ini';
    if(this.on)return l==='en'?`Voice: **active** (${this.label().toLowerCase()}), wake word experimental`:`Voice: **aktif** (${this.label().toLowerCase()}), wake word eksperimental`;
    return l==='en'?'Voice: **available**, not enabled':'Voice: **tersedia**, belum diaktifkan';
  },
  chipInner(){
    if(!this.supported())return'<span class="dot"></span>Voice · Tidak didukung';
    const d=this.micLive?'bad':this.on?'ok':'plan';
    return`<span class="dot ${d}"></span>Voice · ${this.on?this.label():'Tersedia'}`;
  },
  chip(){return`<button type="button" class="pill mic-pill" data-voice-chip data-act="goto" data-to="command" aria-label="Buka Command Center untuk Voice">${this.chipInner()}</button>`;},

  /* ---------- UI ---------- */
  dockHTML(){
    return`<section class="vdock" id="vdock" data-state="off" data-on="false" aria-label="Voice assistant">
      <div class="vorb" aria-hidden="true"><canvas id="vcanvas"></canvas></div>
      <div class="vinfo">
        <div class="vrow"><span class="vstatus" id="vStatus" role="status">IDLE</span>
          <span class="vmic" id="vMic" data-live="false"><span class="dot"></span><span id="vMicTxt">Mikrofon mati</span></span></div>
        <div class="vsub" id="vSub"></div>
        <div class="vtrans" id="vTrans" aria-live="polite"></div>
      </div>
      <div class="vctl">
        <button type="button" class="vswitch" id="vSwitch" role="switch" aria-checked="false" data-act="voice-toggle"><span class="trk" aria-hidden="true"></span><span>Voice Mode</span></button>
        <button type="button" class="btn only-on" id="vPtt" data-act="voice-ptt">${ic('mic','sm')}<span id="vPttTxt">Bicara</span></button>
        <button type="button" class="btn" id="vStopSpeak" data-act="voice-stop-speak" hidden>Stop bicara</button>
        <button type="button" class="btn btn-danger only-on" data-act="voice-stop" aria-label="Matikan Voice Mode dan mikrofon">OFF</button>
        <a class="link-more" href="#/profile" id="vSettingsLink">Pengaturan</a>
      </div>
      <div class="vnote" id="vNote" hidden>Transkripsi diproses oleh layanan pengenalan suara Google (melalui Chrome) selama mikrofon aktif.</div>
      <div class="verr" id="vErr" role="alert" hidden></div>
    </section>`;
  },
  mountUI(){this.attachViz();this.ui();},
  ui(){
    const st=this.state,on=this.on;
    const dock=$('#vdock');
    const live=this.micLive;
    /* topbar mic pill (selalu terlihat, semua halaman) */
    const pill=$('#micPill');
    if(pill){
      let ps='off',txt='Mic mati';
      if(st==='error'){ps='error';txt='Mic error';}
      else if(live){ps='live';txt='Mic aktif';}
      else if(on){ps='paused';txt='Mic jeda';}
      pill.dataset.state=ps;$('#micPillText').textContent=txt;
      pill.setAttribute('aria-label',on?`Status mikrofon: ${txt.toLowerCase()}. Ketuk untuk menghentikan Voice Mode.`:`Status mikrofon: ${txt.toLowerCase()}. Ketuk untuk membuka Voice.`);
      pill.title=on?'Ketuk untuk menghentikan Voice Mode':'Buka Voice di Command Center';
    }
    $$('[data-voice-chip]').forEach(el=>{el.innerHTML=this.chipInner();});
    if(!dock)return;
    dock.dataset.state=st;dock.dataset.on=String(on);
    $('#vStatus').textContent=this.label();
    const vm=$('#vMic');vm.dataset.live=String(live);
    $('#vMicTxt').textContent=live?'Mikrofon aktif':(on?'Mikrofon dijeda':'Mikrofon mati');
    let sub='';
    const why=this.blockReason();
    if(st==='listening')sub='NEXUS mendengarkan perintah…';
    else if(st==='processing')sub='Memproses perintah…';
    else if(st==='speaking')sub='NEXUS sedang berbicara.';
    else if(st==='paused')sub=this.notice||'Dijeda.';
    else if(st==='standby')sub=this.notice||(this.S.wake?'Katakan "Hey NEXUS" · wake word eksperimental':'Ketuk Bicara untuk memberi perintah. Mikrofon mati di antara perintah.');
    else if(st==='error')sub='Voice Mode berhenti.';
    else sub=why||'Voice Mode nonaktif. Mikrofon tidak digunakan.';
    $('#vSub').textContent=sub;
    const tr=$('#vTrans');tr.textContent=this.transcript?`"${this.transcript}"`:'';tr.classList.toggle('interim',this.interim);
    const sw=$('#vSwitch');sw.setAttribute('aria-checked',String(on));sw.disabled=!this.supported()||!this.secure();
    $('#vStopSpeak').hidden=!this.speaking;
    $('#vNote').hidden=!(on&&this.S.wake)&&!live;
    if(this.S.textOnly){sw.disabled=true;}
    const ptt=$('#vPtt');$('#vPttTxt').textContent=st==='listening'?'Batal':'Bicara';
    ptt.disabled=!(st==='standby'||st==='listening');
    const eb=$('#vErr');
    let e=this.err;
    if(!e&&this.S.textOnly)e={msg:why,acts:[{a:'voice-textonly',l:'Aktifkan fitur suara'}],info:true};
    if(!e&&!on&&why&&this.supported()&&!this.secure())e={msg:why,acts:[{a:'voice-help',l:'Bantuan'}],info:false};
    if(!e&&!this.supported()&&!this.S.textOnly)e={msg:why,acts:[],info:true};
    if(!e&&location.protocol==='file:'&&this.supported())e={msg:'NEXUS dibuka sebagai file lokal. Chrome Android dapat menolak atau terus menanyakan izin mikrofon untuk file lokal. Untuk hasil terbaik, buka lewat HTTPS atau localhost (lihat Bantuan).',acts:[{a:'voice-help',l:'Bantuan'}],info:true};
    if(e){
      eb.hidden=false;eb.classList.toggle('info',!!e.info);
      eb.innerHTML=`<span>${esc(e.msg)}</span><div class="acts">${e.acts.map(a=>`<button type="button" class="btn" data-act="${a.a}">${esc(a.l)}</button>`).join('')}</div>`;
    }else{eb.hidden=true;eb.innerHTML='';}
    if(!this.speaking&&!this.ttsOk()&&on){/* info TTS ditangani di sub */}
  },

  /* ---------- visualizer (Canvas 2D, dirender hanya saat dock terlihat) ---------- */
  attachViz(){
    this.detachViz();
    const cv=$('#vcanvas');if(!cv)return;
    this.viz.cv=cv;
    const loop=ts=>{
      this.viz.raf=requestAnimationFrame(loop);
      if(document.hidden)return;
      const reduce=matchMedia('(prefers-reduced-motion:reduce)').matches;
      const gap=reduce?100:(this.state==='off'?66:33);
      if(ts-this.viz.last<gap)return;
      const dt=Math.min(.1,(ts-this.viz.last)/1000);this.viz.last=ts;
      this.viz.t+=dt*(reduce?.2:1);
      this.draw();
    };
    this.viz.raf=requestAnimationFrame(loop);
  },
  detachViz(){if(this.viz.raf)cancelAnimationFrame(this.viz.raf);this.viz.raf=0;this.viz.cv=null;},
  draw(){
    const cv=this.viz.cv;if(!cv||!cv.isConnected)return;
    const dpr=Math.min(2,window.devicePixelRatio||1);
    const w=Math.round(cv.clientWidth*dpr),h=Math.round(cv.clientHeight*dpr);
    if(!w||!h)return;
    if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h;}
    const c=cv.getContext('2d');c.clearRect(0,0,w,h);
    const t=this.viz.t,cx=w/2,cy=h/2,R=Math.min(w,h)/2-2*dpr,st=this.state;
    this.level*=.92;
    const P={off:['#65748d',.05],standby:['#33c6ee',.10],listening:['#7adcf5',.2+this.level*.75],processing:['#8ea2ff',.14],speaking:['#33c6ee',.48],paused:['#f5b942',.05],error:['#f4727c',.05]}[st]||['#65748d',.05];
    const col=P[0],amp=P[1];
    const N=72,r0=R*.56,span=R-r0;
    c.lineCap='round';c.lineWidth=Math.max(1.6*dpr,R*.028);c.strokeStyle=col;
    for(let i=0;i<N;i++){
      const a=i/N*Math.PI*2-Math.PI/2;
      let n=.5+.5*(.6*Math.sin(t*2.2+i*.5)+.4*Math.sin(t*3.7-i*.83));
      let alpha=.35+.65*n;
      if(st==='processing'){const head=((t*.9)%1);let d=((i/N)-head+1)%1;n=Math.max(0,1-d*3.2);alpha=.18+.82*n;}
      const len=span*(.1+Math.min(1,amp*1.9)*n*.9);
      c.globalAlpha=Math.min(1,alpha);
      c.beginPath();c.moveTo(cx+Math.cos(a)*r0,cy+Math.sin(a)*r0);c.lineTo(cx+Math.cos(a)*(r0+len),cy+Math.sin(a)*(r0+len));c.stroke();
    }
    c.globalAlpha=.35;c.lineWidth=Math.max(1,dpr);c.beginPath();c.arc(cx,cy,r0-5*dpr,0,Math.PI*2);c.stroke();
    /* gelombang tengah — animasi indikator status */
    c.globalAlpha=.9;c.lineWidth=Math.max(1.4*dpr,R*.02);c.beginPath();
    const ww=(r0-10*dpr),wa=ww*.42*Math.min(1,amp*1.6+.05);
    for(let x=-ww;x<=ww;x+=ww/24){
      const env=1-Math.pow(x/ww,2);
      const y=Math.sin(x/ww*5+t*(st==='speaking'?5:st==='listening'?4:1.6))*wa*env;
      if(x===-ww)c.moveTo(cx+x,cy+y);else c.lineTo(cx+x,cy+y);
    }
    c.stroke();c.globalAlpha=1;
  },

  /* ---------- settings panel (System Profile) ---------- */
  settingsHTML(){
    const S=this.S,sup=this.supported(),tts=this.ttsOk();
    const ua=navigator.userAgent,chrome=/Chrome\/(\d+)/.exec(ua);
    const dg=(k,ok,note)=>`<li><div>${k}${note?`<span class="n">${esc(note)}</span>`:''}</div><span class="badge ${ok===true?'b-ok':ok===false?'b-off':'b-warn'}">${ok===true?'OK':ok===false?'Tidak':'Perhatian'}</span></li>`;
    const voiceSel=l=>{
      const list=this.voices.filter(v=>this.matchLang(v,l));
      const p=this.pickVoice(l);
      const opts=[`<option value="">Otomatis (cenderung suara pria)</option>`,...list.map(v=>`<option value="${esc(v.voiceURI)}"${S.voices[l]===v.voiceURI?' selected':''}>${esc(v.name)} (${esc(v.lang)})${v.localService?'':' · online'}</option>`)].join('');
      let note='';
      if(!tts)note='';
      else if(!this.voices.length)note='Daftar suara belum dimuat. Tekan Periksa ulang.';
      else if(p.none)note=`Tidak ada suara ${l==='id'?'Indonesia':'Inggris'} terpasang. Browser memakai suara bawaan perangkat (bahasa mungkin tidak sesuai).`;
      else note=`Terpilih: ${p.v.name} — ${p.score>=4?'terindikasi pria dari namanya, BELUM terverifikasi (uji dengan Tes suara)':'gender tidak dapat dipastikan'}.`;
      return`<div class="field"><label for="vs_${l}">Suara ${l==='id'?'Indonesia':'English'}</label><select class="input" id="vs_${l}" data-vvoice="${l}">${opts}</select><span class="dim" style="font-size:12.5px">${esc(note)}</span></div>`;
    };
    const noMale=tts&&this.voices.length&&['id','en'].some(l=>{const p=this.pickVoice(l);return !p.none&&p.score<4&&!p.manual;});
    const chk=(k,t,sub)=>`<label class="check-row"><input type="checkbox" data-vset="${k}"${S[k]?' checked':''}><span>${t}<small>${sub}</small></span></label>`;
    return`<div class="vset">
      <div class="panel-head"><h2>Voice Assistant</h2><span class="badge ${this.summary().cls}">${this.summary().badge}</span></div>
      <div class="warn-box"><b>Privasi:</b> saat mikrofon aktif, Chrome mengirim audio ke layanan pengenalan suara Google. NEXUS tidak merekam atau menyimpan audio dan tidak mengirimnya ke server lain. Wake word "Hey NEXUS" bersifat <b>eksperimental</b> dan hanya bekerja saat halaman terbuka dan layar menyala.</div>
      ${noMale?`<div class="warn-box">Tidak ditemukan suara yang jelas terindikasi pria. NEXUS memakai suara terbaik yang ada dengan nada diturunkan (belum tentu terdengar sebagai suara pria). Pilih suara lain di bawah lalu tekan Tes suara. Suara tambahan dapat dipasang di Android: Setelan → Sistem → Bahasa → Output text-to-speech → Layanan Google → Instal data suara.</div>`:''}
      <h3>Diagnostik</h3>
      <ul class="diag">
        ${dg('Pengenalan suara (SpeechRecognition)',sup,sup?'':'Gunakan Chrome Android.')}
        ${dg('Konteks aman (HTTPS/localhost)',this.secure()&&location.protocol!=='file:'?true:(this.secure()?null:false),location.protocol==='file:'?'Dibuka sebagai file lokal: izin mikrofon dapat ditolak atau diminta berulang.':(this.secure()?'':'Mikrofon diblokir pada http biasa.'))}
        ${dg('Text-to-speech',tts,tts?`${this.voices.length} suara terdeteksi`:'Suara balasan tidak tersedia.')}
        ${dg('Browser',chrome?true:null,chrome?`Chrome ${chrome[1]}${this.isAndroid?' · Android':''}`:'Bukan Chrome — dukungan voice tidak terjamin.')}
        <li><div>Izin mikrofon<span class="n" id="diagPerm">Memeriksa…</span></div><span class="badge" id="diagPermB">…</span></li>
      </ul>
      <div class="btn-row" style="margin-top:12px"><button class="btn" data-act="voice-diag">Periksa ulang</button><button class="btn" data-act="voice-help">Bantuan izin & HTTPS</button></div>
      <h3>Pengaturan</h3>
      <div class="grid2">
        <div class="field"><label for="vs_lang">Bahasa pengenalan suara</label><select class="input" id="vs_lang" data-vset="lang"><option value="id-ID"${S.lang==='id-ID'?' selected':''}>Indonesia (id-ID)</option><option value="en-US"${S.lang==='en-US'?' selected':''}>English (en-US)</option></select><span class="dim" style="font-size:12.5px">Satu bahasa per sesi. Ganti di sini untuk berpindah antara Indonesia dan Inggris.</span></div>
        <div></div>
        ${voiceSel('id')}${voiceSel('en')}
        <div class="field"><label for="vs_rate">Kecepatan bicara</label><div class="range-row"><input type="range" id="vs_rate" min="0.6" max="1.4" step="0.05" value="${S.rate}" data-vset="rate" data-vout="vs_rate_o"><output id="vs_rate_o">${(+S.rate).toFixed(2)}</output></div></div>
        <div class="field"><label for="vs_pitch">Nada suara (rendah = lebih dalam)</label><div class="range-row"><input type="range" id="vs_pitch" min="0.5" max="1.3" step="0.05" value="${S.pitch}" data-vset="pitch" data-vout="vs_pitch_o"><output id="vs_pitch_o">${(+S.pitch).toFixed(2)}</output></div></div>
      </div>
      ${chk('textOnly','Mode teks saja (matikan semua fitur suara)','Mikrofon tidak pernah dipakai dan balasan tidak dibacakan. Chat teks berjalan seperti biasa.')}
      ${chk('wake','Wake word "Hey NEXUS" (eksperimental)','Mikrofon mendengarkan terus selama Voice Mode aktif. Matikan untuk mode tekan-bicara: mikrofon hanya menyala saat Anda menekan Bicara.')}
      ${chk('perUtt','Mode stabil per-ucapan','Disarankan di Android: pengenalan dimulai ulang setiap ucapan. Matikan jika Chrome Anda stabil dalam mode kontinu.')}
      ${chk('speak','Balas perintah suara dengan suara','Jawaban atas perintah yang Anda ucapkan dibacakan.')}
      ${chk('speakTyped','Bacakan juga balasan chat yang diketik','Hanya keluaran suara, tidak memakai mikrofon.')}
      ${chk('chime','Bunyi notifikasi aktif/siaga','Nada singkat saat Voice Mode aktif, wake word terdeteksi, dan mati.')}
      <div class="btn-row" style="margin-top:12px"><button class="btn" data-act="voice-test"${tts?'':' disabled'}>Tes suara</button><button class="btn" data-act="voice-stop-speak">Stop bicara</button><button class="btn btn-danger" data-act="voice-stop">OFF · matikan mikrofon</button><button class="btn" data-act="voice-revoke">Cabut persetujuan</button></div>
      <details class="tech"><summary>Teknologi dan keterbatasan</summary>
        <ul>
          <li><b>Aktif:</b> Web Speech API Chrome (pengenalan suara + text-to-speech perangkat), gratis tanpa API key.</li>
          <li><b>Wake word:</b> dideteksi dari teks hasil pengenalan, bukan engine khusus. Bisa meleset (misalnya "Hey NEXUS" terdengar sebagai kata lain), lebih boros baterai, dan berhenti saat layar mati atau tab di latar belakang. Tombol Bicara selalu tersedia sebagai cadangan.</li>
          <li><b>Suara pria:</b> browser tidak melaporkan gender suara, jadi suara pria <b>belum dipastikan</b>. Pemilihan hanya menebak dari nama suara dan belum diuji di perangkat Android; pilih manual dan dengarkan lewat Tes suara.</li>
          <li><b>Visualizer:</b> animasi mengikuti status (siaga, mendengarkan, memproses, berbicara) dan tingkat aktivitas ucapan yang dilaporkan pengenal suara. Ini bukan analisis spektrum audio asli.</li>
          <li><b>Belum aktif:</b> wake word offline berbasis engine khusus, mikrofon saat layar mati, dan AI percakapan sungguhan (respons masih simulasi lokal).</li>
        </ul></details>
    </div>`;
  },
  renderSettings(){
    const host=$('#voiceSettings');if(!host)return;
    host.innerHTML=this.settingsHTML();
    this.checkPerm();
  },
  async checkPerm(){
    const n=$('#diagPerm'),b=$('#diagPermB');if(!n)return;
    let s='';
    try{if(navigator.permissions&&navigator.permissions.query)s=(await navigator.permissions.query({name:'microphone'})).state;}catch(e){}
    if(!$('#diagPerm'))return;
    const map={granted:['Diizinkan','b-ok'],prompt:['Akan ditanya saat Voice aktif','b-warn'],denied:['Ditolak — ubah di pengaturan situs Chrome','b-off']};
    const m=map[s]||['Tidak dapat diperiksa (akan ditanya saat Voice aktif)','b-warn'];
    n.textContent=m[0];b.className='badge '+m[1];b.textContent=s==='granted'?'OK':s==='denied'?'Tidak':'—';
  },
  helpModal(){
    openModal({title:'Bantuan izin mikrofon',submitLabel:'Mengerti',html:`<div class="vset"><ul class="consent-list">
      <li><b>Izin ditolak?</b> Chrome → ikon gembok/pengaturan di address bar → Izin → Mikrofon → Izinkan. Atau Android: Setelan → Aplikasi → Chrome → Izin → Mikrofon.</li>
      <li><b>HTTPS/localhost wajib.</b> Chrome hanya mengizinkan mikrofon pada halaman aman. Membuka <code>index.html</code> langsung dari penyimpanan (file://) bisa gagal atau meminta izin berulang. Solusi: (a) unggah <code>index.html</code> dan <code>voice.js</code> ke hosting HTTPS gratis seperti GitHub Pages atau Netlify, lalu buka alamat https-nya di Chrome; atau (b) jalankan server lokal di tablet (mis. Termux: <code>python -m http.server 8000</code> di folder NEXUS) dan buka <code>http://localhost:8000</code>. Alamat localhost dianggap aman oleh Chrome.</li>
      <li><b>Pengenalan terus berhenti?</b> Pastikan internet aktif (Chrome memakai layanan Google) dan tidak ada aplikasi lain yang memakai mikrofon. Coba aktifkan Mode stabil per-ucapan.</li>
      <li><b>Wake word meleset?</b> Gunakan tombol Bicara, atau ucapkan "Hey NEXUS" lebih jelas dengan jeda singkat sebelum perintah.</li></ul></div>`,onSubmit:()=>{}});
  }
};
