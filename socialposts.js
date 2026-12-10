/* "Post my events to social media": connect Discord, Telegram, Mastodon, Bluesky or a webhook, and new events are
   announced automatically by the notify edge function. Credentials are stored encrypted on the server and are never
   sent back to the browser; the list only shows a harmless hint such as "Webhook ending k3Zq". */
"use strict";
const SOCIAL_KINDS={
 discord:{name:"Discord",help:"In Discord, open the channel’s settings, then Integrations, Webhooks, New Webhook, and Copy Webhook URL.",
  fields:[["webhook_url","Webhook URL","https://discord.com/api/webhooks/…"]]},
 telegram:{name:"Telegram",help:"Create a bot with @BotFather and copy its token. Add the bot to your channel or group as an admin, then enter the channel’s @name (or the group’s chat ID).",
  fields:[["bot_token","Bot token","123456789:AA…"],["chat_id","Channel or chat","@yourchannel"]]},
 mastodon:{name:"Mastodon",help:"On your Mastodon server: Preferences, Development, New application, with only the write:statuses permission. Copy “Your access token”.",
  fields:[["instance","Server","mastodon.social"],["token","Access token",""]]},
 bluesky:{name:"Bluesky",help:"Use an app password, never your main password: Settings, Privacy and security, App passwords, Add app password.",
  fields:[["handle","Handle","yourname.bsky.social"],["app_password","App password","xxxx-xxxx-xxxx-xxxx"]]},
 webhook:{name:"Webhook (Zapier, Make, IFTTT)",help:"Each new event is sent as JSON to this address, signed with your secret in the X-Hub-Signature-256 header. Use it with Zapier, Make or IFTTT to post to Facebook, Instagram, X or LinkedIn.",
  fields:[["url","Webhook address","https://hooks.zapier.com/…"],["secret","Signing secret (16+ characters)",""]]}};
let socialList=null,socialAsked=false;
function loadSocial(force){if(socialAsked&&!force)return;socialAsked=true;
 sb.rpc("social_targets_mine").then(r=>{socialList=r.error?{error:r.error.message}:(r.data||[]);if(route==="profile")render()})}
function scopeText(t){return t.scope==="site"?"Every new event on the site":t.scope==="field"?"Events and announcements at "+(t.field_name||"your field"):t.scope==="follows"?"News from the fields you follow":"Events you host"}

profileSections.push(function socialCard(){if(!db.me||viewUid&&viewUid!==db.me)return null;loadSocial();
 const w=h("section",{class:"card",id:"social-posts"},[h("div",{class:"who"},["Post my events to social media",
  h("small",{text:"New events are announced about 10 minutes after they’re created. If an event is cancelled after it was posted, a short follow-up is posted too."})])]);
 if(socialList===null){w.appendChild(h("p",{class:"fine",text:"Loading…"}));return w}
 if(socialList.error){w.appendChild(h("p",{class:"err",text:"Couldn’t load your connections. "+socialList.error}));return w}
 const two=(label,fn)=>{const b=h("button",{class:"chip",type:"button",onclick:async()=>{if(b.dataset.arm){await fn()}else{b.dataset.arm=1;b.textContent="Click again to confirm"}}},[label]);return b};
 const act=async(p,ok)=>{const r=await p;if(r.error){flash(r.error.message);return}if(ok)flash(ok);loadSocial(true)};
 socialList.forEach(t=>{const k=SOCIAL_KINDS[t.kind]||{name:t.kind};
  const status=!t.active?"Paused"+(t.last_error?": "+t.last_error:""):t.last_error?"Last try failed: "+t.last_error:t.last_ok_at?"Last posted "+ago(Date.parse(t.last_ok_at)):"Nothing posted yet";
  const row=h("div",{class:"nrow"},[h("div",{class:"who"},[(t.label||k.name)+" · "+t.hint,h("small",{text:scopeText(t)+". "+status})])]);
  if(t.mine)row.appendChild(h("div",{class:"row"},[
   h("button",{class:"chip",type:"button",onclick:()=>act(sb.rpc("social_target_test",{p_id:t.id}),"Test post queued. It should appear within a couple of minutes.")},["Send a test post"]),
   h("button",{class:"chip",type:"button",onclick:()=>act(sb.rpc("social_target_save",{p_id:t.id,p_kind:t.kind,p_scope:t.scope,p_field:t.field_id,p_label:t.label,p_config:null,p_active:!t.active}),t.active?"Paused":"Resumed")},[t.active?"Pause":"Resume"]),
   two("Disconnect",()=>act(sb.rpc("social_target_delete",{p_id:t.id}),"Disconnected"))]));
  w.appendChild(row)});
 if(!socialList.length)w.appendChild(h("p",{class:"fine",text:"No accounts connected yet."}));
 w.appendChild(reveal("social-add","Connect an account",close=>{const err=h("p",{class:"err",role:"alert"}),box=h("div",{});
  const kind=h("select",{"aria-label":"Where to post"},Object.entries(SOCIAL_KINDS).map(([v,k])=>h("option",{value:v,text:k.name})));
  const mine=(db.fields||[]).filter(f=>f.owner===db.me);
  const scope=h("select",{"aria-label":"Which events"},[h("option",{value:"host",text:"Events I host"}),...mine.map(f=>h("option",{value:"field:"+f.id,text:"Events and announcements at "+f.name})),h("option",{value:"follows",text:"Fields I follow (their events, announcements and posts)"}),
   db.isAdmin?h("option",{value:"site",text:"Every new event on the site (admins)"}):null]);
  const label=h("input",{"aria-label":"Name for this connection (optional)",maxlength:"60",placeholder:"For example: Club Discord"});
  const inputs={},fields=h("div",{});
  const draw=()=>{fields.innerHTML="";const k=SOCIAL_KINDS[kind.value];fields.appendChild(h("p",{class:"fine",text:k.help}));
   k.fields.forEach(([key,l,ph])=>{const hidden=/token|password|secret/.test(key);inputs[key]=h("input",{"aria-label":l,placeholder:ph,autocomplete:hidden?"new-password":"off",spellcheck:"false",type:hidden?"password":"text"});fields.appendChild(field(l,inputs[key]))})};
  kind.onchange=draw;draw();
  box.append(field("Post to",kind),field("Which events",scope),field("Name (optional)",label),fields,err,
   h("button",{class:"btn",type:"button",onclick:async()=>{err.textContent="";const cfg={};Object.keys(inputs).forEach(k=>{if(SOCIAL_KINDS[kind.value].fields.some(f=>f[0]===k))cfg[k]=inputs[k].value.trim()});
    const sc=scope.value.startsWith("field:")?"field":scope.value,fid=sc==="field"?scope.value.slice(6):null;
    const r=await sb.rpc("social_target_save",{p_id:null,p_kind:kind.value,p_scope:sc,p_field:fid,p_label:label.value.trim(),p_config:cfg,p_active:true});
    if(r.error){err.textContent=r.error.message;return}flash("Connected. Send a test post to check it.");close();loadSocial(true)}},["Connect"]));
  return box},{hide:"Cancel"}));
 return w});
