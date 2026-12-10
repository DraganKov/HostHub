/* Share kit: text ready to paste for each network, published with your own login. Nothing is posted automatically.
   Used on events (the Share button), on every post in a field's feed, and on the "Share kit" page, which lists recent
   events and field news with a "Posted" tick per network (remembered on this device) for whoever runs the hub's
   accounts.
   Event links point to e/<id>/ (a small page with a preview image and title, built by the share-pages workflow). If that
   page isn't built yet, 404.html sends people to #event/<id> instead, so a link always works. */
"use strict";
const shareOpen={},kitPick={},kitEdits={};
function shareBase(){return location.origin+location.pathname.replace(/[^/]*$/,"")}
function eventShareUrl(e){return (window.HUB_CONFIG&&HUB_CONFIG.SHARE_PAGES===false)?shareBase()+"#event/"+e.id:shareBase()+"e/"+e.id+"/"}
function eventShareText(e){const when=new Date(e.start).toLocaleString(undefined,{weekday:"short",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
 return e.title+", "+when+(e.city?", "+e.city:"")}
const siteName=()=>((window.HUB_CONFIG&&HUB_CONFIG.BRAND)||["Airsoft","Hub"]).join(" ");
const shareTags=()=>(window.HUB_CONFIG&&Array.isArray(HUB_CONFIG.SHARE_TAGS)&&HUB_CONFIG.SHARE_TAGS.length?HUB_CONFIG.SHARE_TAGS:["#airsoft"]);

/* ---------- what is being shared ---------- */
/* item: {key, kind: "event"|"announcement"|"news", title, when, where, price, body, url (link to this site), source (original post), sourceName, field} */
function itemFromEvent(e){const f=(typeof fieldById==="function"&&e.fieldId)?fieldById(e.fieldId):((db.fields||[]).find(x=>x.id===e.fieldId)||null);
 const when=new Date(e.start).toLocaleString(undefined,{weekday:"long",month:"long",day:"numeric",hour:"numeric",minute:"2-digit"});
 return {key:"e:"+e.id,kind:"event",title:e.title,when,where:[f&&f.name,e.venue,e.city].filter((x,i,a)=>x&&a.indexOf(x)===i).join(", "),
  price:e.price?money(e.price)+(e.prepay?", paid in advance":", pay at the field"):"Free",body:e.desc||"",url:eventShareUrl(e),field:f?f.name:""}}
function itemFromPost(p,f){const name=f?f.name:"";const shared=p.kind==="shared";const net=shared&&typeof sharedFrom==="function"?sharedFrom(p.url||""):(typeof NETWORK!=="undefined"&&NETWORK[p.kind])||"";
 const url=shareBase()+"#field/"+(f?f.id:p.field_id);
 return {key:"p:"+p.id,kind:p.kind==="announcement"?"announcement":"news",title:p.title||"",when:"",where:"",price:"",body:p.body||"",url,
  source:p.kind!=="announcement"&&p.url?p.url:"",sourceName:p.kind==="rss"?"their website":net,field:name}}

/* ---------- formatting ---------- */
const graph=s=>typeof Intl!=="undefined"&&Intl.Segmenter?Array.from(new Intl.Segmenter(undefined,{granularity:"grapheme"}).segment(s),x=>x.segment):Array.from(s);
function clip(s,n){const g=graph(s);return g.length<=n?s:g.slice(0,Math.max(n-1,0)).join("").trimEnd()+"…"}
/* How a network counts length: links count as 23 on X and Mastodon. */
function countFor(net,text){let n=graph(text).length;if(net==="x"||net==="mastodon")(text.match(/https?:\/\/\S+/g)||[]).forEach(u=>{n+=23-graph(u).length});return n}
function headline(it){if(it.kind==="event")return it.title;if(it.kind==="announcement")return (it.field?it.field+": ":"")+(it.title||"Update");
 return "News from "+(it.field||"the field")+(it.sourceName?" (via "+it.sourceName+")":"")}
const oneLine=s=>String(s||"").replace(/\s+/g," ").trim();
/* Fit the body into what's left of a short post. */
function fitShort(net,parts,body,tail,limit){let base=parts.filter(Boolean).join("\n");
 const room=limit-countFor(net,base+"\n\n"+tail)-2;
 if(body&&room>30)base+="\n\n"+clip(oneLine(body),room);
 let t=base+"\n\n"+tail;if(countFor(net,t)>limit)t=clip(base,limit-countFor(net,"\n\n"+tail))+"\n\n"+tail;return t}
const NETS=[
 {id:"facebook",name:"Facebook",limit:63206,open:(t,it)=>"https://www.facebook.com/sharer/sharer.php?u="+encodeURIComponent(it.url),
  note:"Facebook fills in the link. Paste the text above it, then post to your page or a group.",
  fmt:it=>{const L=[headline(it)];if(it.kind==="event")L.push("When: "+it.when,"Where: "+it.where,"Price: "+it.price);
   let t=L.join("\n");if(it.body)t+="\n\n"+clip(it.body.trim(),1500);if(it.source)t+="\n\nOriginal post: "+it.source;
   return t+"\n\n"+(it.kind==="event"?"Details and sign-up: ":"More: ")+it.url+"\n\n"+shareTags().slice(0,3).join(" ")}},
 {id:"instagram",name:"Instagram",limit:2200,open:()=>"https://www.instagram.com/",picture:true,
  note:"Instagram posts need a picture: download the hub’s picture (or use your own), start a post, and paste this as the caption. Links in captions can’t be tapped, so put the link in your bio or story.",
  fmt:it=>{const L=[headline(it)];if(it.kind==="event")L.push("When: "+it.when,"Where: "+it.where,"Price: "+it.price);
   let t=L.join("\n");if(it.body)t+="\n\n"+clip(it.body.trim(),1200);
   return t+"\n\n"+(it.kind==="event"?"Sign up on "+siteName()+": ":"More on "+siteName()+": ")+it.url+"\n\n"+[...shareTags(),"#airsoftlife","#airsoftnation"].filter((x,i,a)=>a.indexOf(x)===i).slice(0,8).join(" ")}},
 {id:"x",name:"X",limit:280,open:t=>"https://x.com/intent/post?text="+encodeURIComponent(t),note:"Opens X with the post filled in. Links count as 23 characters.",
  fmt:it=>fitShort("x",[headline(it),it.kind==="event"?it.when+(it.where?", "+it.where.split(", ").pop():""):""],it.kind==="event"?"":it.body,it.url+" "+shareTags()[0],280)},
 {id:"threads",name:"Threads",limit:500,open:t=>"https://www.threads.com/intent/post?text="+encodeURIComponent(t),note:"Opens Threads with the post filled in.",
  fmt:it=>fitShort("threads",[headline(it),it.kind==="event"?it.when:"",it.kind==="event"?it.where:"",it.kind==="event"?it.price:""],it.body,it.url,500)},
 {id:"bluesky",name:"Bluesky",limit:300,open:t=>"https://bsky.app/intent/compose?text="+encodeURIComponent(t),note:"Opens Bluesky with the post filled in.",
  fmt:it=>fitShort("bluesky",[headline(it),it.kind==="event"?it.when:"",it.kind==="event"?it.where:""],it.kind==="event"?"":it.body,it.url+" "+shareTags()[0],300)},
 {id:"mastodon",name:"Mastodon",limit:500,open:null,note:"Paste into a new post on your Mastodon server. Links count as 23 characters.",
  fmt:it=>fitShort("mastodon",[headline(it),it.kind==="event"?it.when:"",it.kind==="event"?it.where:"",it.kind==="event"?it.price:""],it.body,it.url+"\n"+shareTags().slice(0,3).join(" "),500)},
 {id:"reddit",name:"Reddit",limit:300,open:(t,it)=>"https://www.reddit.com/submit?url="+encodeURIComponent(it.url)+"&title="+encodeURIComponent(t.split("\n")[0].slice(0,300)),
  note:"Reddit opens with the first line as the title and the link filled in. Add the rest as a comment if the subreddit allows it.",
  fmt:it=>{const title=it.kind==="event"?it.title+" | "+it.when+(it.where?" | "+it.where:""):headline(it)+(it.title&&it.kind!=="announcement"?": "+it.title:"");
   return clip(title,300)+"\n\n"+[it.kind==="event"?"Price: "+it.price:"",it.body?clip(it.body.trim(),1500):"",it.source?"Original post: "+it.source:""].filter(Boolean).join("\n\n")}},
 {id:"discord",name:"Discord",limit:2000,open:null,note:"Paste into a channel. Discord shows the link as a preview card.",
  fmt:it=>{const L=["**"+headline(it).replace(/\*/g,"")+"**"];if(it.kind==="event")L.push("When: "+it.when,"Where: "+it.where,"Price: "+it.price);
   let t=L.join("\n");if(it.body)t+="\n"+clip(it.body.trim(),1200).split("\n").map(x=>"> "+x).join("\n");if(it.source)t+="\nOriginal post: <"+it.source+">";
   return clip(t,2000-it.url.length-2)+"\n"+it.url}},
 {id:"whatsapp",name:"WhatsApp",limit:4000,open:t=>"https://wa.me/?text="+encodeURIComponent(t),note:"Opens WhatsApp to pick a chat or group.",
  fmt:it=>{const L=["*"+headline(it).replace(/\*/g,"")+"*"];if(it.kind==="event")L.push(it.when,it.where,it.price);
   let t=L.join("\n");if(it.body)t+="\n\n"+clip(it.body.trim(),600);return t+"\n\n"+it.url}},
 {id:"telegram",name:"Telegram",limit:4096,open:(t,it)=>"https://t.me/share/url?url="+encodeURIComponent(it.url)+"&text="+encodeURIComponent(t.replace("\n\n"+it.url,"").replace(it.url,"").trim()),
  note:"Opens Telegram to pick a chat or channel.",
  fmt:it=>{const L=[headline(it)];if(it.kind==="event")L.push(it.when,it.where,it.price);let t=L.join("\n");if(it.body)t+="\n\n"+clip(it.body.trim(),800);return t+"\n\n"+it.url}},
 {id:"email",name:"Email",limit:100000,open:(t,it)=>"mailto:?subject="+encodeURIComponent(headline(it))+"&body="+encodeURIComponent(t),note:"Opens your email app with this as the message.",
  fmt:it=>{const L=[headline(it)];if(it.kind==="event")L.push("When: "+it.when,"Where: "+it.where,"Price: "+it.price);let t=L.join("\n");
   if(it.body)t+="\n\n"+it.body.trim();if(it.source)t+="\n\nOriginal post: "+it.source;return t+"\n\n"+it.url}}];

/* ---------- "Posted" ticks, remembered on this device ---------- */
const POSTED_KEY="hub.share.posted";
function postedMap(){try{return JSON.parse(localStorage.getItem(POSTED_KEY)||"{}")||{}}catch(e){return {}}}
function isPosted(key,net){return !!(postedMap()[key]||{})[net]}
function setPosted(key,net,on){try{const m=postedMap();m[key]=m[key]||{};if(on)m[key][net]=Date.now();else delete m[key][net];
 const keys=Object.keys(m);if(keys.length>400)keys.sort((a,b)=>Math.max(0,...Object.values(m[a]))-Math.max(0,...Object.values(m[b]))).slice(0,keys.length-400).forEach(k=>delete m[k]);
 localStorage.setItem(POSTED_KEY,JSON.stringify(m))}catch(e){}}

async function copyText(text,ta){try{await navigator.clipboard.writeText(text);return true}catch(e){if(ta){ta.focus();ta.select();try{return document.execCommand("copy")}catch(x){}}return false}}

/* The kit for one item: pick a network, check or edit the text, copy it, open the network. */
function shareKit(it,opts){opts=opts||{};const box=h("div",{class:"share kit",role:"group","aria-label":"Share "+(it.title||headline(it))});
 const top=h("div",{class:"row"});
 if(navigator.share)top.appendChild(h("button",{class:"chip",type:"button",onclick:()=>{navigator.share({title:headline(it),text:NETS[0].fmt(it).replace(it.url,"").trim(),url:it.url}).catch(()=>{})}},["Share from this device…"]));
 top.appendChild(h("button",{class:"chip",type:"button",onclick:async()=>{flash(await copyText(it.url)?"Link copied":"Couldn’t copy. Select the link and copy it.")}},["Copy link"]));
 box.appendChild(top);
 box.appendChild(h("p",{class:"fine",text:"Pick where you’re posting to get text made for it. Copy it, or open the site with it filled in, and post with your own account."}));
 const nets=h("div",{class:"row",role:"group","aria-label":"Where you’re posting"}),panel=h("div",{});
 const draw=()=>{nets.innerHTML="";panel.innerHTML="";const cur=kitPick[it.key];
  NETS.forEach(n=>{const done=isPosted(it.key,n.id);nets.appendChild(h("button",{class:"chip"+(cur===n.id?" on":""),type:"button","aria-pressed":String(cur===n.id),
   onclick:()=>{kitPick[it.key]=cur===n.id?null:n.id;draw();const ta=panel.querySelector("textarea");if(ta)ta.focus()}},[(done?"✓ ":"")+n.name]))});
  if(!cur)return;const n=NETS.find(x=>x.id===cur),ek=it.key+"|"+n.id;
  const ta=h("textarea",{"aria-label":"Text for "+n.name,rows:String(Math.min(14,Math.max(4,n.fmt(it).split("\n").length+1))),spellcheck:"true"});ta.value=kitEdits[ek]!=null?kitEdits[ek]:n.fmt(it);
  const cnt=h("small",{class:"fine kitcount","aria-live":"polite"});
  const recount=()=>{const c=countFor(n.id,ta.value);cnt.textContent=n.limit<5000?c+" of "+n.limit+" characters":"";cnt.classList.toggle("over",c>n.limit)};
  const openA=n.open?h("a",{class:"chip",href:n.open(ta.value,it),target:"_blank",rel:"noopener noreferrer"},["Open "+n.name]):null;
  ta.oninput=()=>{kitEdits[ek]=ta.value;recount();if(openA)openA.href=n.open(ta.value,it)};recount();
  const acts=h("div",{class:"row"},[
   h("button",{class:"btn",type:"button",onclick:async()=>{flash(await copyText(ta.value,ta)?"Copied for "+n.name:"Couldn’t copy. The text is selected; press Ctrl+C (or Cmd+C).")}},["Copy text"]),
   openA,
   n.picture?h("a",{class:"chip",href:shareBase()+"share/hub-card.jpg",download:"airsoft-hub.jpg"},["Download the picture"]):null,
   kitEdits[ek]!=null?h("button",{class:"chip",type:"button",onclick:()=>{delete kitEdits[ek];draw()}},["Undo my edits"]):null]);
  const tick=h("input",{type:"checkbox","aria-label":"Posted to "+n.name});tick.checked=isPosted(it.key,n.id);
  tick.onchange=()=>{setPosted(it.key,n.id,tick.checked);draw()};
  panel.append(h("p",{class:"fine",text:n.note}),ta,cnt,acts,h("label",{class:"fld chk"},[tick," Posted to "+n.name+" (remembered on this device)"]))};
 draw();box.append(nets,panel);return box}

/* Events keep their old entry point. */
function shareMenu(e){return shareKit(itemFromEvent(e))}

/* ---------- the Share kit page ---------- */
let kitNews=null,kitScope="all",kitOpen={};
function loadKitNews(){if(kitNews&&kitNews.loading)return;kitNews={loading:true,rows:[]};
 sb.from("field_posts").select("*").gte("created_at",new Date(Date.now()-14*864e5).toISOString()).eq("quiet",false).order("created_at",{ascending:false}).limit(100)
  .then(r=>{kitNews={rows:r.error?[]:(r.data||[]),error:r.error?r.error.message:null,at:Date.now()};if(route==="sharekit")render()})}
/* Reload the news whenever the app reloads its data (sign-in, new posts), and when the page is opened after a minute. */
pullHooks.push(async()=>{if(kitNews&&!kitNews.loading)kitNews=null});
registerView("sharekit","Share kit",()=>{const w=h("div");
 w.appendChild(h("section",{class:"card"},[h("div",{class:"who"},["Share kit",h("small",{text:"Recent events and field news, with text ready to paste into each network. Post with your own accounts; tick what you’ve posted so you can keep track."})])]));
 const follows=(db.follows||[]).map(x=>x.fieldId);
 const scopeRow=h("div",{class:"row",role:"group","aria-label":"Which fields"},[["all","All fields"],["mine","Fields I follow"]].map(([k,l])=>h("button",{class:"chip"+(kitScope===k?" on":""),type:"button","aria-pressed":String(kitScope===k),onclick:()=>{kitScope=k;render()}},[l])));
 w.appendChild(scopeRow);
 const inScope=fid=>kitScope==="all"||follows.includes(fid);
 const now=Date.now(),evs=(db.events||[]).filter(e=>!e.cancelled&&e.start>now&&e.start<now+45*864e5&&inScope(e.fieldId)).sort((a,b)=>a.start-b.start).slice(0,30);
 if(!kitNews||(!kitNews.loading&&Date.now()-(kitNews.at||0)>6e4))loadKitNews();
 const posts=(kitNews&&kitNews.rows||[]).filter(p=>inScope(p.field_id));
 const row=(it,label,sub)=>{const done=NETS.filter(n=>isPosted(it.key,n.id)).map(n=>n.name);
  const c=h("article",{class:"card kitrow"},[h("div",{class:"row",style:"margin:0"},[h("div",{class:"who",style:"flex:1"},[label,h("small",{text:sub+(done.length?" · Posted to "+done.join(", "):"")})]),
   h("button",{class:kitOpen[it.key]?"btn":"chip",type:"button","aria-expanded":String(!!kitOpen[it.key]),onclick:()=>{kitOpen[it.key]=!kitOpen[it.key];render()}},[kitOpen[it.key]?"Done":"Share"])])]);
  if(kitOpen[it.key])c.appendChild(shareKit(it));return c};
 w.appendChild(h("h2",{class:"kith",text:"Upcoming events"}));
 if(!evs.length)w.appendChild(h("p",{class:"fine",text:kitScope==="mine"?"No upcoming events at the fields you follow.":"No upcoming events in the next 45 days."}));
 evs.forEach(e=>{const it=itemFromEvent(e);w.appendChild(row(it,e.title,fmtWhen(e.start,e.end)+(it.where?" · "+it.where:"")))});
 w.appendChild(h("h2",{class:"kith",text:"Field news from the last two weeks"}));
 if(kitNews&&kitNews.loading)w.appendChild(h("p",{class:"fine",role:"status",text:"Loading…"}));
 else if(kitNews&&kitNews.error)w.appendChild(h("p",{class:"err",role:"alert",text:"Couldn’t load field news: "+kitNews.error}));
 else if(!posts.length)w.appendChild(h("p",{class:"fine",text:"No field news in the last two weeks."}));
 posts.forEach(p=>{const f=(db.fields||[]).find(x=>x.id===p.field_id);const it=itemFromPost(p,f);
  const what=p.kind==="announcement"?"Announcement":p.kind==="shared"?"Shared from "+(it.sourceName||"the web"):"From "+(it.sourceName||"their account");
  w.appendChild(row(it,(f?f.name+": ":"")+oneLine(p.title||p.body).slice(0,90),what+" · "+ago(Date.parse(p.created_at))))});
 return w},{auth:true,pos:43});
