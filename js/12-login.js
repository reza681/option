/* اسکریپت ورود + صفحهٔ انتخاب برنامه پس از لاگین (منبع: خطوط ۶۳۵-۶۵۸) */
(function(){
  const VALID_USER='reza', VALID_PASS='123456', AUTH_KEY='panel_auth_ok';
  const gate=document.getElementById('loginGate');
  const inpU=document.getElementById('loginUser');
  const inpP=document.getElementById('loginPass');
  const btn=document.getElementById('loginBtn');
  const errBox=document.getElementById('loginError');

  // ===== صفحهٔ انتخاب برنامه (بعد از ورود موفق) =====
  function ensureChooserStyle(){
    if(document.getElementById('chooserStyle'))return;
    const s=document.createElement('style');
    s.id='chooserStyle';
    s.textContent=[
      '#appChooser{position:fixed;inset:0;z-index:99998;background:linear-gradient(135deg,var(--grad-from,#2563eb) 0%,var(--grad-to,#1d4ed8) 100%);display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:Vazirmatn,\'B Nazanin\',Tahoma,sans-serif;direction:rtl;padding:20px;overflow:auto;transition:opacity .25s;}',
      '#appChooser .ch-title{text-align:center;margin-bottom:26px;}',
      '#appChooser .ch-ico{width:64px;height:64px;border-radius:16px;margin:0 auto 14px;background:rgba(255,255,255,.18);display:flex;align-items:center;justify-content:center;font-size:32px;}',
      '#appChooser h2{margin:0 0 6px;font-size:21px;color:#fff;font-weight:800;}',
      '#appChooser .ch-sub{margin:0;font-size:13.5px;color:rgba(255,255,255,.85);}',
      '#appChooser .ch-row{display:flex;gap:18px;flex-wrap:wrap;justify-content:center;}',
      '#appChooser .ch-card{background:#fff;border-radius:18px;padding:30px 26px;width:250px;text-align:center;cursor:pointer;box-shadow:0 25px 60px -15px rgba(0,0,0,.45);transition:transform .18s ease,box-shadow .18s ease;animation:loginSlide .35s ease;}',
      '#appChooser .ch-card:hover{transform:translateY(-6px);box-shadow:0 30px 70px -15px rgba(0,0,0,.55);}',
      '#appChooser .ch-card .ci{width:58px;height:58px;border-radius:14px;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;font-size:28px;color:#fff;}',
      '#appChooser .ch-card h3{margin:0 0 6px;font-size:16.5px;color:#0f172a;font-weight:800;}',
      '#appChooser .ch-card p{margin:0;font-size:12.5px;color:#64748b;line-height:1.8;}',
      '#homeGateBtn{position:fixed;bottom:18px;left:18px;z-index:9990;width:46px;height:46px;border:none;border-radius:50%;background:linear-gradient(135deg,var(--grad-from,#2563eb),var(--grad-to,#1d4ed8));color:#fff;font-size:20px;cursor:pointer;box-shadow:0 8px 20px -6px rgba(0,0,0,.5);transition:transform .15s;}',
      '#homeGateBtn:hover{transform:scale(1.1);}'
    ].join('\n');
    document.head.appendChild(s);
  }
  function addHomeBtn(){
    ensureChooserStyle();
    if(document.getElementById('homeGateBtn'))return;
    const b=document.createElement('button');
    b.id='homeGateBtn';b.type='button';b.title='انتخاب برنامه';
    b.textContent='🏠';
    b.onclick=()=>{location.href='index.html';};
    document.body.appendChild(b);
  }
  function showChooser(){
    ensureChooserStyle();
    if(document.getElementById('appChooser'))return;
    const ov=document.createElement('div');
    ov.id='appChooser';
    ov.innerHTML=
      '<div class="ch-title">'+
        '<div class="ch-ico">👋</div>'+
        '<h2>خوش آمدید!</h2>'+
        '<p class="ch-sub">برای ادامه، برنامه مورد نظر خود را انتخاب کنید</p>'+
      '</div>'+
      '<div class="ch-row">'+
        '<div class="ch-card" data-app="option" role="button" tabindex="0">'+
          '<div class="ci" style="background:linear-gradient(135deg,var(--grad-from,#2563eb),var(--grad-to,#1d4ed8));">📈</div>'+
          '<h3>آپشن</h3>'+
          '<p>همان برنامهٔ تحلیل استراتژی اختیار معامله</p>'+
        '</div>'+
        '<div class="ch-card" data-app="portfolio" role="button" tabindex="0">'+
          '<div class="ci" style="background:linear-gradient(135deg,#059669,#10b981);">🥧</div>'+
          '<h3>پای چارت پورتفوی</h3>'+
          '<p>نمودار پورتفوی و قیمت لحظه‌ای دارایی‌ها</p>'+
        '</div>'+
      '</div>';
    document.body.appendChild(ov);
    document.body.style.overflow='hidden';
    ov.querySelectorAll('.ch-card').forEach(el=>{
      const open=()=>{
        if(el.dataset.app==='portfolio'){location.href='portfolio-pie.html';return;}
        ov.style.opacity='0';
        setTimeout(()=>{
          ov.remove();document.body.style.overflow='';addHomeBtn();
          // پاک کردن ?chooser=1 از آدرس تا رفرش بعدی، مستقیم همان برنامه باز شود
          try{history.replaceState(null,'',location.pathname);}catch(e){}
        },250);
      };
      el.onclick=open;
      el.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();open();}};
    });
  }

  if (sessionStorage.getItem(AUTH_KEY)==='1'){
    gate.remove();
    // اگر از صفحهٔ پورتفوی با «بازگشت به پنل» برگشته باشد (?chooser=1)، صفحهٔ انتخاب برنامه باز شود نه برنامهٔ آپشن
    if(new URLSearchParams(location.search).has('chooser')){location.replace('index.html');}
    else{addHomeBtn();}
    return;
  }
  document.body.style.overflow='hidden';
  function showError(msg){errBox.textContent=msg;errBox.style.display='block';errBox.animate([{transform:'translateX(0)'},{transform:'translateX(-6px)'},{transform:'translateX(6px)'},{transform:'translateX(0)'}],{duration:250});}
  function tryLogin(){
    const u=inpU.value.trim(),p=inpP.value;
    if (!u||!p){showError('نام کاربری و رمز عبور را وارد کنید.');return;}
    if (u===VALID_USER&&p===VALID_PASS){
      sessionStorage.setItem(AUTH_KEY,'1');
      gate.style.transition='opacity .25s';gate.style.opacity='0';
      setTimeout(()=>{gate.remove();document.body.style.overflow='';addHomeBtn();},250);
    } else {showError('نام کاربری یا رمز عبور اشتباه است.');inpP.value='';inpP.focus();}
  }
  btn.addEventListener('click',tryLogin);
  inpU.addEventListener('keydown',e=>{if(e.key==='Enter')inpP.focus();});
  inpP.addEventListener('keydown',e=>{if(e.key==='Enter')tryLogin();});
  inpU.focus();
})();
