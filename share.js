/* Sharing an event: the phone's own share sheet where there is one, plus links to the big networks and "Copy link".
   Links point to e/<id>/ (a small page with a preview image and title, built by the share-pages workflow). If that
   page isn't built yet, 404.html sends people to #event/<id> instead, so a link always works. */
"use strict";
const shareOpen={};
function shareBase(){return location.origin+location.pathname.replace(/[^/]*$/,"")}
function eventShareUrl(e){return (window.HUB_CONFIG&&HUB_CONFIG.SHARE_PAGES===false)?shareBase()+"#event/"+e.id:shareBase()+"e/"+e.id+"/"}
function eventShareText(e){const when=new Date(e.start).toLocaleString(undefined,{weekday:"short",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
 return e.title+", "+when+(e.city?", "+e.city:"")}
function shareMenu(e){const url=eventShareUrl(e),text=eventShareText(e),u=encodeURIComponent(url),t=encodeURIComponent(text),both=encodeURIComponent(text+" "+url);
 const links=[["X","https://twitter.com/intent/tweet?text="+t+"&url="+u],["Facebook","https://www.facebook.com/sharer/sharer.php?u="+u],
  ["Reddit","https://www.reddit.com/submit?url="+u+"&title="+t],["WhatsApp","https://wa.me/?text="+both],["Telegram","https://t.me/share/url?url="+u+"&text="+t],
  ["Bluesky","https://bsky.app/intent/compose?text="+both],["LinkedIn","https://www.linkedin.com/sharing/share-offsite/?url="+u],
  ["Email","mailto:?subject="+t+"&body="+both]];
 const box=h("div",{class:"share",role:"group","aria-label":"Share "+e.title});
 if(navigator.share)box.appendChild(h("button",{class:"btn",type:"button",onclick:()=>{navigator.share({title:e.title,text:text,url:url}).catch(()=>{})}},["Share…"]));
 const field=h("input",{readonly:true,value:url,"aria-label":"Link to this event",onfocus:ev=>ev.target.select()});
 const copy=h("button",{class:"chip",type:"button",onclick:async()=>{try{await navigator.clipboard.writeText(url);flash("Link copied")}catch(err){field.focus();field.select();flash("Press Ctrl+C (or Cmd+C) to copy the link")}}},["Copy link"]);
 box.appendChild(h("div",{class:"row"},[copy,...links.map(([n,href])=>h("a",{class:"chip",href:href,target:"_blank",rel:"noopener noreferrer"},[n]))]));
 box.appendChild(field);
 return box}
