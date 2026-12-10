/* Following fields: follow a field to hear about its new events, its owner's announcements, and what it posts on
   YouTube, Bluesky, Mastodon, its website or X. Updates arrive by email, by text (per field, opt-in) or in your own
   Discord/Telegram/etc. ("Fields I follow" in Post my events to social media). The Following tab collects it all. */
"use strict";
db.follows=[];
pullHooks.push(async()=>{if(!db.me){db.follows=[];return}
 const r=await sb.from("field_follows").select("field_id,email,sms,created_at");if(r.error){db.follows=[];return}
 db.follows=r.data.map(x=>({fieldId:x.field_id,email:!!x.email,sms:!!x.sms,t:T(x.created_at)}))});
const NETWORK={announcement:"Announcement",youtube:"YouTube",bluesky:"Bluesky",mastodon:"Mastodon",rss:"Website",x:"X"};
const SOURCE_KINDS={
 youtube:{name:"YouTube channel",ph:"youtube.com/@yourfield",help:"Paste the channel’s address or its @handle. New videos show up here within about half an hour."},
 bluesky:{name:"Bluesky",ph:"yourfield.bsky.social",help:"Enter the account’s handle. Reposts and replies are left out."},
 mastodon:{name:"Mastodon",ph:"@yourfield@mastodon.social",help:"Enter the account like @name@server, or paste its address."},
 rss:{name:"Website or blog",ph:"yourfield.com/news",help:"Most websites and blogs (WordPress, Wix, Squarespace, Substack, Blogger) publish a feed. Paste the site’s address and the feed is found for you."},
 x:{name:"X (Twitter)",ph:"@yourfield",help:"Enter the account’s @username. Reposts and replies are left out."}};
const followOf=fid=>db.follows.find(x=>x.fieldId===fid);
const canManage=f=>!!(db.me&&(f.owner===db.me||db.isAdmin));
const fcounts={},feedCache={},srcCache={};
const textsReady=()=>{const s=db.settings||{};return !!(s.phone&&s.phone_verified_at&&!s.sms_opted_out_at)};
function loadCount(fid){if(fcounts[fid]!==undefined)return;fcounts[fid]=null;
 sb.rpc("field_follow_counts",{p_fields:[fid]}).then(r=>{fcounts[fid]=r.data&&r.data[0]?r.data[0].followers:0;if(curField===fid)render()})}
function loadFeed(fid,more){const c=feedCache[fid]||(feedCache[fid]={posts:null,limit:10});if(more)c.limit+=10;else if(c.posts)return;
 sb.from("field_posts").select("*").eq("field_id",fid).order("posted_at",{ascending:false}).limit(c.limit+1).then(r=>{
  c.posts=r.error?{error:r.error.message}:r.data;if(curField===fid||route==="following")render()})}
function loadSources(fid,force){if(srcCache[fid]&&!force)return;srcCache[fid]=srcCache[fid]||null;
 sb.rpc("field_sources_of",{p_field:fid}).then(r=>{srcCache[fid]=r.error?{error:r.error.message}:r.data;if(curField===fid)render()})}
Object.assign(api,{
 async follow(fid,on){const r=await sb.rpc("field_follow",{p_field:fid,p_on:on});if(r.error)return r.error.message;fcounts[fid]=r.data.followers;
  if(on){if(!followOf(fid))db.follows.push({fieldId:fid,email:true,sms:false,t:Date.now()})}else db.follows=db.follows.filter(x=>x.fieldId!==fid);return null},
 async followPrefs(fid,email,sms){const r=await sb.rpc("field_follow_prefs",{p_field:fid,p_email:email,p_sms:sms});if(r.error)return r.error.message;
  const x=followOf(fid);if(x){if(email!=null)x.email=email;if(sms!=null)x.sms=sms}return null},
 async announce(fid,title,body){const r=await sb.rpc("field_announce",{p_field:fid,p_title:title,p_body:body});if(r.error)return r.error.message;delete feedCache[fid];return null},
 async removePost(fid,id){const r=await sb.rpc("field_post_remove",{p_id:id});if(r.error)return r.error.message;delete feedCache[fid];return null},
 async addSource(fid,kind,input){const r=await sb.rpc("field_source_add",{p_field:fid,p_kind:kind,p_input:input});if(r.error)return r.error.message;loadSources(fid,true);return null},
 async removeSource(fid,id){const r=await sb.rpc("field_source_remove",{p_id:id});if(r.error)return r.error.message;loadSources(fid,true);delete feedCache[fid];return null},
 async checkSource(fid,id){const r=await sb.rpc("field_source_check_now",{p_id:id});if(r.error)return r.error.message;return null}});
const twoStep=(label,fn,cls)=>{const b=h("button",{class:cls||"chip",type:"button",onclick:async()=>{if(!b.dataset.arm){b.dataset.arm=1;b.textContent="Click again to confirm";return}b.disabled=true;await fn();b.disabled=false}},[label]);return b};
const safeHref=u=>typeof u==="string"&&/^https?:\/\/\S+$/.test(u)?u:null;
const fmtDay=t=>new Date(t).toLocaleDateString(undefined,{month:"short",day:"numeric",year:new Date(t).getFullYear()===new Date().getFullYear()?undefined:"numeric"});

/* The Follow button and how you hear about it, near the top of a field's page. */
function followBar(f){if(!f.published)return null;loadCount(f.id);
 const w=h("div",{class:"followbar"}),fo=followOf(f.id),n=fcounts[f.id];
 const btn=h("button",{class:fo?"chip":"btn",type:"button","aria-pressed":String(!!fo),onclick:need("follow fields",async()=>{btn.disabled=true;const e=await api.follow(f.id,!fo);btn.disabled=false;
  if(e){flash(e);return}flash(fo?"Unfollowed "+f.name:"Following "+f.name+". You’ll get an email when there’s news.");render()})},[fo?"✓ Following":"Follow"]);
 w.appendChild(h("div",{class:"row",style:"margin:0"},[btn,h("small",{class:"fine",text:n==null?"":n===1?"1 follower":n+" followers"})]));
 if(fo)w.appendChild(reveal("followhow:"+f.id,"How I hear about it",()=>{const box=h("div",{}),err=h("p",{class:"err",role:"alert"});
  const em=h("input",{type:"checkbox","aria-label":"Email me"}),sm=h("input",{type:"checkbox","aria-label":"Text me"});em.checked=fo.email;sm.checked=fo.sms;
  const save=async(e,s,el)=>{err.textContent="";el.disabled=true;const m=await api.followPrefs(f.id,e,s);el.disabled=false;if(m){err.textContent=m;el.checked=!el.checked;return}flash("Saved")};
  em.onchange=()=>save(em.checked,null,em);sm.onchange=()=>save(null,sm.checked,sm);
  const tr=textsReady();if(!tr)sm.disabled=true;
  box.append(h("label",{class:"fld chk"},[em," Email me about new events, announcements, and once a day about its posts elsewhere"]),
   h("label",{class:"fld chk"},[sm," Text me about new events and announcements (at most 3 field texts a day)"]),
   tr?null:h("p",{class:"fine",text:"To get texts, add and verify a mobile number in your notification settings on your profile."}),
   h("p",{class:"fine",text:"Want it in your own Discord or Telegram instead? Connect it under “Post my events to social media” on your profile and choose “Fields I follow”."}),err);
  return box},{hide:"Done"}));
 return w}

/* The field's feed, at the bottom of its page: announcements and posts from its accounts. */
function fieldFeed(f){if(!f.published&&!canManage(f))return null;loadFeed(f.id);const mg=canManage(f);if(mg)loadSources(f.id);
 const w=h("section",{class:"ffeed"},[h("h2",{text:"Latest from "+f.name})]);
 if(mg)w.appendChild(ownerFeedTools(f));
 const c=feedCache[f.id];
 if(!c||c.posts===null)w.appendChild(h("p",{class:"fine",text:"Loading…"}));
 else if(c.posts.error)w.appendChild(h("p",{class:"err",text:"Couldn’t load the posts. "+c.posts.error}));
 else{const l=c.posts.slice(0,c.limit);
  if(!l.length)w.appendChild(empty(mg?"Nothing yet. Post an announcement, or add the field’s YouTube, Bluesky, Mastodon or website below and new posts appear here.":"Nothing posted here yet."));
  l.forEach(p=>w.appendChild(postCard2(p,f,mg)));
  if(c.posts.length>c.limit)w.appendChild(h("div",{class:"row"},[h("button",{class:"chip",type:"button",onclick:()=>loadFeed(f.id,true)},["Show older posts"])]))}
 const fb=safeHref(f.fb);
 if(fb&&/^https:\/\/(www\.|m\.|web\.)?facebook\.com\/[^?#]+/i.test(fb)){const slot=h("div",{class:"fbslot"});
  slot.appendChild(h("button",{class:"chip",type:"button",onclick:()=>{slot.innerHTML="";
   const src="https://www.facebook.com/plugins/page.php?href="+encodeURIComponent(fb.replace(/^https:\/\/(m\.|web\.)/i,"https://www."))+"&tabs=timeline&width=500&height=640&small_header=true&adapt_container_width=true&hide_cover=true&show_facepile=false";
   slot.appendChild(h("iframe",{src,title:f.name+" on Facebook",width:"500",height:"640",loading:"lazy",referrerpolicy:"strict-origin-when-cross-origin",sandbox:"allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox",class:"fbframe"}));
   slot.appendChild(h("p",{class:"fine",text:"Shown by Facebook. Facebook may set cookies while it’s open."}))}},["Show its Facebook posts"]));
  slot.appendChild(h("small",{class:"fine",text:" Loads Facebook only when you ask."}));w.appendChild(slot)}
 const links=[["Instagram",f.ig],["Discord",f.dc]].map(([l,u])=>{const s=safeHref(u);return s?h("a",{class:"chip",href:s,target:"_blank",rel:"noopener noreferrer nofollow"},[l]):null}).filter(Boolean);
 if(links.length)w.appendChild(h("div",{class:"row"},[h("small",{class:"fine",text:"Also on"}),...links]));
 return w}
function postCard2(p,f,mg,showField){const t=Date.parse(p.posted_at),net=NETWORK[p.kind]||"Post",link=safeHref(p.url);
 const head=[h("span",{class:"stat"+(p.kind==="announcement"?" good":""),text:net}),h("small",{class:"fine",text:(showField?f.name+" · ":"")+ago(t)+" · "+fmtDay(t)})];
 const card=h("article",{class:"card fpost"},[h("div",{class:"row",style:"margin:0"},head)]);
 if(p.title)card.appendChild(h("div",{class:"ftitle",text:p.title}));
 if(p.body){const body=p.body.length>600?p.body.slice(0,597)+"…":p.body;card.appendChild(h("p",{class:"body",text:body}))}
 const act=h("div",{class:"row",style:"margin:0"});
 if(link)act.appendChild(h("a",{class:"chip",href:link,target:"_blank",rel:"noopener noreferrer nofollow"},["Open on "+(p.kind==="rss"?"their website":net)]));
 if(showField)act.appendChild(h("button",{class:"chip",type:"button",onclick:()=>openField(f.id)},["Open "+f.name]));
 if(mg)act.appendChild(twoStep(p.kind==="announcement"?"Delete":"Hide from this page",async()=>{const e=await api.removePost(f.id,p.id);if(e){flash(e);return}flash(p.kind==="announcement"?"Deleted":"Hidden");loadFeed(f.id);render()}));
 if(act.childNodes.length)card.appendChild(act);return card}
function ownerFeedTools(f){const w=h("div",{});if(typeof askSiteNotify==="function")askSiteNotify();
 w.appendChild(reveal("announce:"+f.id,"Post an announcement",close=>{const ti=h("input",{"aria-label":"Title (optional)",maxlength:"120",placeholder:"Title (optional), like “Closed this Sunday”"}),
   bo=h("textarea",{"aria-label":"Announcement",maxlength:"2000",rows:"4",placeholder:"What should followers know?"}),err=h("p",{class:"err",role:"alert"});
  const go1=h("button",{class:"btn",type:"button",onclick:async()=>{err.textContent="";const b=bo.value.trim();if(b.length<5){err.textContent="Write a little more (at least 5 characters).";return}
   go1.disabled=true;const e=await api.announce(f.id,ti.value.trim(),b);go1.disabled=false;if(e){err.textContent=e;return}flash("Posted. Followers will hear about it shortly.");close();loadFeed(f.id)}},["Post announcement"]);
  return h("div",{},[field("Title",ti),field("Announcement",bo),h("p",{class:"fine",text:"Followers get it by email (and by text if they chose that), and it’s posted to any accounts you connected for this field. Up to 5 a day."}),err,go1])},{focus:"textarea",hide:"Cancel"}));
 const s=srcCache[f.id];
 w.appendChild(reveal("sources:"+f.id,"Accounts this feed reads from"+(Array.isArray(s)&&s.length?" ("+s.length+")":""),()=>{const box=h("div",{});
  if(s===null||s===undefined){box.appendChild(h("p",{class:"fine",text:"Loading…"}));return box}
  if(s.error){box.appendChild(h("p",{class:"err",text:s.error}));return box}
  s.forEach(x=>{const k=SOURCE_KINDS[x.kind]||{name:x.kind},status=x.last_error?"Problem: "+x.last_error:x.last_ok_at?"Last read "+ago(Date.parse(x.last_ok_at)):"Not read yet. The first read fills the feed without notifying anyone.";
   box.appendChild(h("div",{class:"nrow"},[h("div",{class:"who"},[k.name+" · "+x.handle,h("small",{class:x.last_error?"err":"",text:status})]),
    h("div",{class:"row",style:"margin:0"},[h("button",{class:"chip",type:"button",onclick:async()=>{const e=await api.checkSource(f.id,x.id);flash(e||"It will be read in the next few minutes.")}},["Check now"]),
     twoStep("Remove",async()=>{const e=await api.removeSource(f.id,x.id);if(e)flash(e);else flash("Removed. Its posts are gone from this page.")})])]))});
  if(!s.length)box.appendChild(h("p",{class:"fine",text:"None yet."}));
  const kinds=Object.entries(SOURCE_KINDS).filter(([k])=>k!=="x"||(typeof siteNotify!=="undefined"&&siteNotify&&siteNotify.x));
  const kind=h("select",{"aria-label":"Kind of account"},kinds.map(([v,k])=>h("option",{value:v,text:k.name}))),inp=h("input",{"aria-label":"Account or address",maxlength:"300"}),help=h("p",{class:"fine"}),err=h("p",{class:"err",role:"alert"});
  const sync=()=>{const k=SOURCE_KINDS[kind.value];inp.placeholder=k.ph;help.textContent=k.help};kind.onchange=sync;sync();
  const add=h("button",{class:"btn",type:"button",onclick:async()=>{err.textContent="";if(!inp.value.trim()){err.textContent="Enter the account or address.";return}add.disabled=true;
   const e=await api.addSource(f.id,kind.value,inp.value.trim());add.disabled=false;if(e){err.textContent=e;return}inp.value="";flash("Added. Its recent posts will appear within a few minutes.")}},["Add account"]);
  box.appendChild(h("div",{class:"addsrc"},[field("Kind",kind),field("Account or address",inp),help,err,add,
   h("p",{class:"fine",text:"Facebook and Instagram don’t let other sites read their posts. Add your Facebook link to the listing and this page offers your Facebook timeline; Instagram and Discord show as links."})]));
  return box},{hide:"Hide accounts"}));
 return w}
function openField(id){curField=id;curMap=null;fieldMode="view";go("maps")}

/* The Following tab: everything from the fields you follow. */
let followFeed=null,followFeedKey="";
function loadFollowFeed(){const ids=db.follows.map(x=>x.fieldId).sort(),key=ids.join(",");if(followFeed&&key===followFeedKey)return;followFeedKey=key;
 if(!ids.length){followFeed=[];return}followFeed=null;
 sb.from("field_posts").select("*").in("field_id",ids).order("posted_at",{ascending:false}).limit(50).then(r=>{followFeed=r.error?{error:r.error.message}:r.data;if(route==="following")render()})}
registerView("following","Following",()=>{const w=h("div");
 w.appendChild(h("h2",{text:"Fields you follow"}));
 if(!db.me){w.appendChild(empty("Sign in to follow fields."));return w}
 loadFollowFeed();
 const fl=db.follows.map(x=>({x,f:db.fields.find(y=>y.id===x.fieldId)})).filter(o=>o.f).sort((a,b)=>a.f.name.localeCompare(b.f.name));
 if(!fl.length){w.appendChild(empty("You don’t follow any fields yet. Open a field and choose Follow to hear about its events and news."));
  w.appendChild(h("div",{class:"row"},[h("button",{class:"btn",type:"button",onclick:()=>{curField=null;go("maps")}},["Find fields"])]));return w}
 w.appendChild(h("div",{class:"row"},fl.map(({f})=>h("button",{class:"chip",type:"button",onclick:()=>openField(f.id)},[f.name]))));
 const up=db.events.filter(e=>!e.cancelled&&e.fieldId&&e.start>Date.now()&&fl.some(o=>o.f.id===e.fieldId)).sort((a,b)=>a.start-b.start).slice(0,5);
 if(up.length){w.appendChild(h("h2",{text:"Coming up"}));up.forEach(e=>w.appendChild(eventCard(e,render)))}
 w.appendChild(h("h2",{text:"Latest posts"}));
 if(followFeed===null)w.appendChild(h("p",{class:"fine",text:"Loading…"}));
 else if(followFeed.error)w.appendChild(h("p",{class:"err",text:"Couldn’t load posts. "+followFeed.error}));
 else if(!followFeed.length)w.appendChild(empty("Nothing posted yet by the fields you follow."));
 else followFeed.forEach(p=>{const f=db.fields.find(y=>y.id===p.field_id);if(f)w.appendChild(postCard2(p,f,false,true))});
 return w},{auth:true,pos:42});
