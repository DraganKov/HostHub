/* "Post my events to social media": connect Discord, Telegram, Mastodon, Bluesky, a Facebook Page, Instagram, Threads,
   X or a webhook, and new events are announced automatically by the notify edge function. Admins connect the hub's own
   accounts here too, and choose what each one posts: events, field announcements, field news. Credentials are stored encrypted on the server and are never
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
 facebook:{name:"Facebook Page",steps:["At developers.facebook.com, create an app (Business type) and switch it to Live, so its posts are public.",
   "Open the Graph API Explorer, choose the app, add the permissions pages_manage_posts and pages_read_engagement, and generate a token.",
   "Make it long-lived: Access Token Debugger, Extend Access Token. Paste that token back into the Explorer.",
   "Run me/accounts. Copy your Page’s id and its access_token here. A Page token made this way doesn’t expire."],
  fields:[["page_id","Page ID","123456789012345"],["token","Page access token","EAA…"]]},
 instagram:{name:"Instagram",steps:["The Instagram account must be a professional (business or creator) account, linked to a Facebook Page you manage.",
   "In the same Meta app’s Graph API Explorer, add instagram_basic and instagram_content_publish to the Facebook Page permissions, and make a long-lived token as for Facebook.",
   "Run me/accounts?fields=instagram_business_account,access_token. Copy the instagram_business_account id and the Page’s access_token here.",
   "Instagram needs a picture on every post. Posts use the hub’s standard picture unless you give the address of your own JPEG."],
  fields:[["ig_user_id","Instagram account ID","17841400000000000"],["token","Page access token","EAA…"],["image_url","Picture for every post (optional)","https://…/picture.jpg",{optional:true}]]},
 threads:{name:"Threads",steps:["In your Meta app, add the Threads use case with threads_basic and threads_content_publish, and add your Threads account as a tester (then accept it in Threads, Settings, Account, Website permissions).",
   "Generate a user token in the app’s Threads settings and exchange it for a long-lived one (60 days).",
   "Open graph.threads.net/v1.0/me?access_token=… to see your user ID. Copy both here, and reconnect with a fresh token within 60 days."],
  fields:[["user_id","Threads user ID","25123456789"],["token","Long-lived access token","TH…"]]},
 x:{name:"X (Twitter)",steps:["At console.x.com, create an app and add credits. X charges each post: about 1.5 cents, or 20 cents if the post has a link.",
   "Set the app’s user authentication permissions to Read and Write.",
   "Under Keys and tokens, copy the API Key and Secret, then generate an Access Token and Secret (after the permission change) and copy those too."],
  fields:[["api_key","API Key",""],["api_secret","API Key Secret",""],["access_token","Access Token","1234567890-…"],["access_secret","Access Token Secret",""],
   ["with_link","Include the link in each post (20 cents a post instead of 1.5)","",{check:true}]]},
 webhook:{name:"Webhook (Zapier, Make, IFTTT)",help:"Each post is sent as JSON to this address, signed with your secret in the X-Hub-Signature-256 header. Use it with Zapier, Make or IFTTT to reach anywhere else, like LinkedIn.",
  fields:[["url","Webhook address","https://hooks.zapier.com/…"],["secret","Signing secret (16+ characters)",""]]}};
const RELAY=[["events","New events"],["announcements","Field announcements"],["news","Field news (from fields’ accounts, and news members share)"]];
const relayWords=r=>RELAY.filter(([k])=>(r||[]).includes(k)).map(([,l])=>l.replace(/ \(.*$/,"").toLowerCase()).join(", ");
let socialList=null,socialAsked=false;
function loadSocial(force){if(socialAsked&&!force)return;socialAsked=true;
 sb.rpc("social_targets_mine").then(r=>{socialList=r.error?{error:r.error.message}:(r.data||[]);if(route==="profile")render()})}
function scopeText(t){return t.scope==="site"?"The hub’s own account. Posts: "+(relayWords(t.relay)||"new events"):t.scope==="field"?"Events and announcements at "+(t.field_name||"your field"):t.scope==="follows"?"News from the fields you follow":"Events you host"}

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
  if(t.scope==="site"&&db.isAdmin)row.appendChild(h("div",{class:"row",style:"margin:0"},RELAY.map(([key,l])=>{const c=h("input",{type:"checkbox","aria-label":l});c.checked=(t.relay||[]).includes(key);
   c.onchange=async()=>{const next=RELAY.map(x=>x[0]).filter(x=>x===key?c.checked:(t.relay||[]).includes(x));c.disabled=true;const r=await sb.rpc("social_target_relay",{p_id:t.id,p_relay:next});c.disabled=false;
    if(r.error){c.checked=!c.checked;flash(r.error.message);return}t.relay=next;flash("Saved")};
   return h("label",{class:"fld chk"},[c," "+l.replace(/ \(.*$/,"")])})));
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
   db.isAdmin?h("option",{value:"site",text:"The hub’s own account (admins): events and news from every field"}):null]);
  const relayBox=h("div",{}),relayIn={};RELAY.forEach(([key,l])=>{relayIn[key]=h("input",{type:"checkbox","aria-label":l});relayIn[key].checked=key==="events";relayBox.appendChild(h("label",{class:"fld chk"},[relayIn[key]," "+l]))});
  const syncScope=()=>{relayBox.hidden=scope.value!=="site"};scope.onchange=syncScope;syncScope();
  const label=h("input",{"aria-label":"Name for this connection (optional)",maxlength:"60",placeholder:"For example: Club Discord"});
  const inputs={},fields=h("div",{});
  const draw=()=>{fields.innerHTML="";const k=SOCIAL_KINDS[kind.value];
   if(k.help)fields.appendChild(h("p",{class:"fine",text:k.help}));
   if(k.steps)fields.appendChild(h("ol",{class:"fine steps"},k.steps.map(x=>h("li",{text:x}))));
   k.fields.forEach(([key,l,ph,o])=>{o=o||{};if(o.check){inputs[key]=h("input",{type:"checkbox","aria-label":l});fields.appendChild(h("label",{class:"fld chk"},[inputs[key]," "+l]));return}
    const hidden=/token|password|secret|key/.test(key);inputs[key]=h("input",{"aria-label":l,placeholder:ph,autocomplete:hidden?"new-password":"off",spellcheck:"false",type:hidden?"password":"text"});fields.appendChild(field(l,inputs[key]))})};
  kind.onchange=draw;draw();
  box.append(field("Post to",kind),field("What to post",scope),relayBox,field("Name (optional)",label),fields,err,
   h("button",{class:"btn",type:"button",onclick:async()=>{err.textContent="";const cfg={};Object.keys(inputs).forEach(k=>{if(SOCIAL_KINDS[kind.value].fields.some(f=>f[0]===k))cfg[k]=inputs[k].type==="checkbox"?inputs[k].checked:inputs[k].value.trim()});
    const relay=RELAY.map(x=>x[0]).filter(x=>relayIn[x].checked);if(scope.value==="site"&&!relay.length){err.textContent="Choose at least one thing to post.";return}
    const sc=scope.value.startsWith("field:")?"field":scope.value,fid=sc==="field"?scope.value.slice(6):null;
    const r=await sb.rpc("social_target_save",{p_id:null,p_kind:kind.value,p_scope:sc,p_field:fid,p_label:label.value.trim(),p_config:cfg,p_active:true});
    if(r.error){err.textContent=r.error.message;return}
    if(sc==="site"&&relay.join()!=="events"){const r2=await sb.rpc("social_target_relay",{p_id:r.data,p_relay:relay});if(r2.error)flash("Connected, but what it posts wasn’t saved: "+r2.error.message)}
    flash("Connected. Send a test post to check it.");close();loadSocial(true)}},["Connect"]));
  return box},{hide:"Cancel"}));
 return w});
