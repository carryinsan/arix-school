(function(){
  'use strict';
  const toastRoot = document.createElement('div'); toastRoot.className='toast-wrap'; document.addEventListener('DOMContentLoaded',()=>document.body.appendChild(toastRoot));
  function esc(value){return String(value==null?'':value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
  async function request(url,action,data){
    let response;
    try { response=await fetch(url,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({action,...(data||{})})}); }
    catch(e){throw new Error('Network connection failed. Check your internet connection and retry.');}
    let result={}; try{result=await response.json();}catch{}
    if(!response.ok||result.ok===false){const error=new Error(result.error||'Request failed. Please retry.');error.status=response.status;error.code=result.code;throw error;}
    return result;
  }
  function api(action,data){return request('/api/backend',action,data)}
  function auth(action,data){return request('/api/auth',action,data)}
  function toast(message,type){
    if(!toastRoot.isConnected&&document.body)document.body.appendChild(toastRoot);
    const node=document.createElement('div');node.className='toast '+(type||'');node.textContent=String(message||'');toastRoot.appendChild(node);setTimeout(()=>{node.style.opacity='0';node.style.transform='translateY(8px)';setTimeout(()=>node.remove(),250)},3800);
  }
  function initials(name){return String(name||'A').trim().split(/\s+/).slice(0,2).map(x=>x[0]||'').join('').toUpperCase()||'A'}
  function dateDisplay(value){if(!value)return '—';const d=new Date(value.length===10?value+'T12:00:00':value);return Number.isNaN(d.getTime())?esc(value):d.toLocaleDateString(undefined,{day:'numeric',month:'short',year:'numeric'});}
  function today(){const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`}
  function percent(num,den){return den?Math.round((Number(num)/Number(den))*100):0}
  function schoolLabel(school){return school?`${school.name} · ${school.school_code}`:'ArixSchool'}
  function setBusy(form,busy,label){if(!form)return;form.querySelectorAll('button[type="submit"]').forEach(b=>{if(busy){b.dataset.label=b.textContent;b.disabled=true;b.textContent=label||'Please wait…'}else{b.disabled=false;b.textContent=b.dataset.label||'Save';delete b.dataset.label}})}
  function modal(title,body,buttons=''){
    closeModal();const wrap=document.createElement('div');wrap.className='modal-backdrop';wrap.id='arix-modal';wrap.innerHTML=`<div class="modal" role="dialog" aria-modal="true"><div class="modal-title"><div><h2>${esc(title)}</h2></div><button type="button" class="icon-button" aria-label="Close" id="arix-modal-close">×</button></div>${body}${buttons}</div>`;document.body.appendChild(wrap);wrap.addEventListener('click',e=>{if(e.target===wrap)closeModal()});document.getElementById('arix-modal-close').addEventListener('click',closeModal);return wrap;
  }
  function closeModal(){document.getElementById('arix-modal')?.remove()}
  function credentialModal(title, credentials, note){
    const body=`<div class="notice success">${esc(note||'Save these credentials securely now. The password is not shown again.')}</div><div class="credential-box"><div class="credential-row"><span>Login ID</span><strong>${esc(credentials.loginId)}</strong></div><div class="credential-row"><span>Temporary password</span><strong>${esc(credentials.password)}</strong></div></div><div class="form-actions"><button class="btn" type="button" id="copy-credentials">Copy credentials</button><button class="btn secondary" type="button" id="credential-done">Done</button></div>`;
    modal(title,body);document.getElementById('copy-credentials').onclick=async()=>{try{await navigator.clipboard.writeText(`ArixSchool login ID: ${credentials.loginId}\nPassword: ${credentials.password}`);toast('Credentials copied. Store them safely.','success')}catch{toast('Clipboard access was blocked. Select and copy the credentials manually.','error')}};document.getElementById('credential-done').onclick=closeModal;
  }
  function empty(title,body){return `<div class="empty"><strong>${esc(title)}</strong>${esc(body||'Nothing to show yet.')}</div>`}
  function lineChart(containerId, points, options={}){
    const el=typeof containerId==='string'?document.getElementById(containerId):containerId;if(!el)return;
    const valid=(points||[]).map(p=>({label:String(p.label||''),value:Number(p.value)})).filter(p=>Number.isFinite(p.value));
    if(!valid.length){el.innerHTML=empty('Your trend will appear here','Once attendance or marks are recorded, a trend line will appear here.');return;}
    const w=680,h=225,left=36,right=17,top=18,bottom=38,chartW=w-left-right,chartH=h-top-bottom;
    const minVal=options.min!==undefined?options.min:Math.min(0,...valid.map(p=>p.value));const maxRaw=options.max!==undefined?options.max:Math.max(100,...valid.map(p=>p.value));const maxVal=maxRaw===minVal?minVal+1:maxRaw;
    const x=i=>left+(valid.length===1?chartW/2:i*chartW/(valid.length-1));const y=v=>top+chartH-(v-minVal)/(maxVal-minVal)*chartH;
    const grid=[0,.25,.5,.75,1].map(t=>{const yy=top+t*chartH;const v=maxVal-t*(maxVal-minVal);return `<line x1="${left}" y1="${yy}" x2="${w-right}" y2="${yy}" stroke="#edf0f6" stroke-width="1"/><text x="${left-8}" y="${yy+4}" text-anchor="end" fill="#94a0b2" font-size="10">${Math.round(v)}${options.suffix||''}</text>`}).join('');
    const coords=valid.map((p,i)=>`${x(i)},${y(p.value)}`).join(' ');const dots=valid.map((p,i)=>`<circle cx="${x(i)}" cy="${y(p.value)}" r="4" fill="#315cf5" stroke="#fff" stroke-width="2"><title>${esc(p.label)}: ${p.value}${esc(options.suffix||'')}</title></circle>`).join('');
    const labels=valid.map((p,i)=>{if(valid.length>8&&i%Math.ceil(valid.length/6)!==0&&i!==valid.length-1)return '';return `<text x="${x(i)}" y="${h-14}" text-anchor="middle" fill="#8894a7" font-size="10">${esc(p.label.slice(0,11))}</text>`}).join('');
    el.innerHTML=`<svg class="svg-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Trend chart">${grid}<polyline points="${coords}" fill="none" stroke="#315cf5" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>${dots}${labels}</svg>`;
  }
  function barChart(containerId, points, options={}){
    const el=typeof containerId==='string'?document.getElementById(containerId):containerId;if(!el)return;const valid=(points||[]).map(p=>({label:String(p.label||''),value:Number(p.value)})).filter(p=>Number.isFinite(p.value));
    if(!valid.length){el.innerHTML=empty('No analytics yet','Data will appear when records are available.');return;}
    const w=680,h=230,left=35,right=16,top=15,bottom=50,maxVal=Math.max(1,options.max||Math.ceil(Math.max(...valid.map(p=>p.value))/10)*10),cw=(w-left-right)/valid.length,base=h-bottom,chartH=base-top;
    const bars=valid.map((p,i)=>{const bh=Math.max(2,p.value/maxVal*chartH),xx=left+i*cw+cw*.18,ww=cw*.64;return `<rect x="${xx}" y="${base-bh}" width="${ww}" height="${bh}" rx="5" fill="#6380ff"><title>${esc(p.label)}: ${p.value}${esc(options.suffix||'')}</title></rect><text x="${xx+ww/2}" y="${base+17}" text-anchor="middle" fill="#8792a4" font-size="10">${esc(p.label.slice(0,12))}</text><text x="${xx+ww/2}" y="${base-bh-6}" text-anchor="middle" fill="#42516a" font-size="10" font-weight="700">${Math.round(p.value)}${esc(options.suffix||'')}</text>`}).join('');
    el.innerHTML=`<svg class="svg-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Bar chart"><line x1="${left}" y1="${base}" x2="${w-right}" y2="${base}" stroke="#e8edf5"/>${bars}</svg>`;
  }
  function downloadCsv(filename, rows){const csv=(rows||[]).map(row=>row.map(v=>{let s=String(v==null?'':v);if(/^[\s]*[=+\-@]/.test(s))s="'"+s;return `"${s.replace(/"/g,'""')}"`}).join(',')).join('\r\n');const blob=new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8;'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
  function navShell({school,user,items,active,onNavigate,roleLabel}){
    return `<div class="layout"><aside class="sidebar"><div class="brand" style="padding:4px 9px 7px"><div class="brand-mark">A</div><div>ArixSchool<small>School workspace</small></div></div><div class="side-school"><div class="school-bubble">${esc((school?.name||'A').slice(0,1).toUpperCase())}</div><div><strong>${esc(school?.name||'Your school')}</strong><span>${esc(school?.school_code||'School ID pending')}</span></div></div><div class="nav-label">Workspace</div><nav class="side-nav">${items.map(item=>`<button class="nav-btn ${item.id===active?'active':''}" data-nav="${esc(item.id)}"><span class="nav-icon">${item.icon}</span><span class="nav-text">${esc(item.label)}</span></button>`).join('')}</nav><div class="sidebar-bottom">Private school workspace<br>Built for focused learning.</div></aside><div class="main"><div class="main-top"><div><div class="eyebrow" style="margin:0 0 2px">${esc(roleLabel||user?.role||'Workspace')}</div><div style="font:800 16px Manrope">${esc(school?.name||'ArixSchool')}</div></div><div class="user-chip"><div class="avatar">${esc(initials(user?.fullName))}</div><div><strong>${esc(user?.fullName||'Account')}</strong><span>${esc(user?.role==='principal'?'Principal':user?.role==='teacher'?'Teacher':'Student')} · ${esc(user?.loginId||'')}</span></div><button class="btn secondary small-btn" id="sign-out">Sign out</button></div></div><main id="page-view" class="view"></main></div></div>`;
  }
  async function signOut(){try{await auth('logout',{})}catch{}location.href='/school.html'}
  window.Arix={api,auth,toast,esc,initials,dateDisplay,today,percent,schoolLabel,setBusy,modal,closeModal,credentialModal,empty,lineChart,barChart,downloadCsv,navShell,signOut};
})();
