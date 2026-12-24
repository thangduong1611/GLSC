
window.onerror=function(msg,src,line){
  try{var b=document.getElementById('js-err-banner');b.style.display='block';
  b.textContent='⚠️ Fehler: '+msg+' ('+(src||'').split('/').pop()+':'+line+')';}catch(e){}
};

;
