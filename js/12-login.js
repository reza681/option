/* اسکریپت ورود + صفحهٔ انتخاب برنامه پس از لاگین (منبع: خطوط ۶۳۵-۶۵۸) */
(function(){
  const VALID_USER='reza', VALID_PASS='123456', AUTH_KEY='panel_auth_ok';
  const gate=document.getElementById('loginGate');
  const inpU=document.getElementById('loginUser');
  const inpP=document.getElementById('loginPass');
  const btn=document.getElementById('loginBtn');
  const errBox=document.getElementById('loginError');
  const isHomePage=location.pathname.endsWith('/')||location.pathname.endsWith('/index.html');

  if(isHomePage)sessionStorage.removeItem(AUTH_KEY);

  if(!isHomePage&&sessionStorage.getItem(AUTH_KEY)!=='1'){
    location.replace(new URL('index.html',location.href).href);
    return;
  }

  // ===== دکمهٔ بازگشت به صفحهٔ خانه =====
  function ensureHomeButtonStyle(){
    if(document.getElementById('homeButtonStyle'))return;
    const s=document.createElement('style');
    s.id='homeButtonStyle';
    s.textContent=`
      #homeGateBtn{
        position:fixed;bottom:20px;left:20px;z-index:9990;display:inline-flex;align-items:center;gap:10px;
        min-height:54px;padding:7px 17px 7px 9px;border:1px solid rgba(255,255,255,.32);
        border-radius:18px;background:linear-gradient(135deg,var(--grad-from,#2563eb),var(--grad-to,#1d4ed8));
        color:#fff;font:700 13.5px Vazirmatn,Tahoma,sans-serif;direction:rtl;cursor:pointer;
        box-shadow:0 10px 28px -8px color-mix(in srgb,var(--grad-from,#2563eb) 62%,transparent),0 2px 6px #0f172a24;
        transition:transform .2s ease,box-shadow .2s ease,filter .2s ease;
        -webkit-tap-highlight-color:transparent
      }
      #homeGateBtn .home-gate-icon{
        display:grid;place-items:center;width:38px;height:38px;border-radius:12px;
        background:rgba(255,255,255,.17);border:1px solid rgba(255,255,255,.2)
      }
      #homeGateBtn .home-gate-icon svg{width:20px;height:20px;display:block}
      #homeGateBtn .home-gate-label{white-space:nowrap;line-height:1}
      #homeGateBtn:hover{transform:translateY(-3px);filter:brightness(1.06);box-shadow:0 15px 32px -9px color-mix(in srgb,var(--grad-from,#2563eb) 68%,transparent),0 4px 8px #0f172a24}
      #homeGateBtn:active{transform:translateY(-1px) scale(.98)}
      #homeGateBtn:focus-visible{outline:3px solid var(--primary,#2563eb);outline-offset:3px}
      @media(max-width:600px){
        #homeGateBtn{bottom:calc(12px + env(safe-area-inset-bottom));left:12px;min-height:48px;padding:6px 13px 6px 7px;border-radius:16px;font-size:12.5px}
        #homeGateBtn .home-gate-icon{width:34px;height:34px;border-radius:11px}
      }
      @media(prefers-reduced-motion:reduce){#homeGateBtn{transition:none}}
    `;
    document.head.appendChild(s);
  }
  function addHomeBtn(){
    ensureHomeButtonStyle();
    if(document.getElementById('homeGateBtn'))return;
    const b=document.createElement('button');
    b.id='homeGateBtn';b.type='button';b.title='بازگشت به خانه';
    b.setAttribute('aria-label','بازگشت به صفحهٔ خانه');
    b.innerHTML='<span class="home-gate-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="m3.75 10.25 8.25-6.5 8.25 6.5v9a1 1 0 0 1-1 1h-5.5v-6h-3.5v6h-5.5a1 1 0 0 1-1-1v-9Z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="m2.75 11 9.25-7.25L21.25 11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span class="home-gate-label">بازگشت به خانه</span>';
    b.onclick=goHome;
    document.body.appendChild(b);
  }
  function goHome(){
    // رفتن مستقیم به صفحهٔ اصلی شامل آپشن، پرتفوی و واحد الگوریتم.
    location.href='index.html';
  }

  if (sessionStorage.getItem(AUTH_KEY)==='1'){
    if(gate)gate.remove();
    // اگر با پارامتر قدیمی chooser برگشته باشد، به صفحهٔ اصلی برو
    if(new URLSearchParams(location.search).has('chooser')){location.replace('index.html');}
    else if(!isHomePage){addHomeBtn();}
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
      setTimeout(()=>{gate.remove();document.body.style.overflow='';if(!isHomePage)addHomeBtn();},250);
    } else {showError('نام کاربری یا رمز عبور اشتباه است.');inpP.value='';inpP.focus();}
  }
  btn.addEventListener('click',tryLogin);
  inpU.addEventListener('keydown',e=>{if(e.key==='Enter')inpP.focus();});
  inpP.addEventListener('keydown',e=>{if(e.key==='Enter')tryLogin();});
  inpU.focus();
})();
