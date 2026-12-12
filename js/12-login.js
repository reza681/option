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
    s.textContent='#homeGateBtn{position:fixed;bottom:18px;left:18px;z-index:9990;width:46px;height:46px;border:none;border-radius:50%;background:linear-gradient(135deg,var(--grad-from,#2563eb),var(--grad-to,#1d4ed8));color:#fff;font-size:20px;cursor:pointer;box-shadow:0 8px 20px -6px rgba(0,0,0,.5);transition:transform .15s;}#homeGateBtn:hover{transform:scale(1.1);}';
    document.head.appendChild(s);
  }
  function addHomeBtn(){
    ensureHomeButtonStyle();
    if(document.getElementById('homeGateBtn'))return;
    const b=document.createElement('button');
    b.id='homeGateBtn';b.type='button';b.title='بازگشت به خانه';
    b.textContent='🏠';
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
