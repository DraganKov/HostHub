/* Private settings on your own profile: home area, and which emails and texts you get. Only you can read these.
   Also the unsubscribe page that email links open (#unsubscribe/<token>), which works without signing in. */
"use strict";
/* For a list inside a sentence: lower-case the first letter only, so "I" and names keep their capitals. */
const lcFirst=t=>t.charAt(0).toLowerCase()+t.slice(1);
const NKIND={registered:"Registration confirmation",waitlisted:"Waitlist notice",promoted:"Moved off the waitlist",reminder:"Event reminder",soon:"Event starting soon",
 changed:"Event changed",cancelled:"Event cancelled",reopened:"Event back on",nearby:"New events near you",dm:"New message",host_registration:"Someone registered for your event",test:"Test"};
const NSTATUS={queued:"Waiting to send",sending:"Sending",sent:"Sent",delivered:"Delivered",failed:"Not delivered",skipped:"Not sent",cancelled:"Cancelled"};
const EMAIL_PREFS=[["remind_email",true,"Confirmations and reminders for events I register for"],["updates_email",true,"Changes and cancellations to events I’m registered for"],
 ["notify_email",false,"New events near me (one email a day, at most)"],["dm_email",true,"New direct messages (no message text is included)"],["host_email",false,"When someone registers for an event I host"]];
const SMS_PREFS=[["remind_sms",false,"Reminders: a text about 3 hours before events I’m registered for, and when I get a spot off a waitlist"],
 ["updates_sms",false,"Changes and cancellations to events I’m registered for"],["notify_sms",false,"New events near me (one text a day, at most)"]];
const SMS_CONSENT="I agree to get text messages from this site about events, as chosen below: reminders, changes and new events near me. A few texts a week at most. Message and data rates may apply. Reply STOP to opt out or HELP for help. Agreeing isn’t required to use the site.";
const maskPhone=p=>!p?"":/^\+1\d{10}$/.test(p)?"+1 "+p.slice(2,5)+" ••• "+p.slice(-4):p.slice(0,3)+" ••• "+p.slice(-4);
let siteNotify=null,siteNotifyAsked=false,phoneStep=null;
const prefOf=(k,d)=>{const s=db.settings;return s&&s[k]!=null?s[k]:d};
function askSiteNotify(){if(siteNotifyAsked)return;siteNotifyAsked=true;
 sb.rpc("notify_site_status").then(r=>{if(r.data){siteNotify=r.data;if(route==="profile")render()}})}

profileSections.push(function settingsCard(){askSiteNotify();
 const s=db.settings||{},err=h("p",{class:"err",role:"alert"});
 const pc=h("input",{"aria-label":"Home postal or ZIP code",placeholder:"Home postal or ZIP code",maxlength:"10",value:s.postal_code||Loc.code||""}),
  rad=h("select",{"aria-label":"Alert distance"},[10,25,50,100,250,1000].map(n=>h("option",{value:n,text:n+" km",selected:(s.radius_km||Loc.radius||50)===n?true:null}))),
  days=h("select",{"aria-label":"Days ahead"},[1,3,7,14,30].map(n=>h("option",{value:n,text:n===1?"Starting within 1 day":"Starting within "+n+" days",selected:(s.notify_days||7)===n?true:null})));
 const boxes={};EMAIL_PREFS.forEach(([k,d])=>{boxes[k]=h("input",{type:"checkbox",checked:prefOf(k,d)?true:null})});
 const on=EMAIL_PREFS.filter(([k,d])=>prefOf(k,d)).map(([,,l])=>lcFirst(l.replace(/ \(.*\)$/,"")));
 const phoneOk=!!(s.phone&&s.phone_verified_at),stopped=phoneOk&&!!s.sms_opted_out_at;
 const smsBoxes={};SMS_PREFS.forEach(([k,d])=>{smsBoxes[k]=h("input",{type:"checkbox",checked:prefOf(k,d)?true:null})});
 const smsOn=SMS_PREFS.filter(([k,d])=>prefOf(k,d)).map(([,,l])=>lcFirst(l.replace(/[:(].*$/,"").trim()));
 const summary=[s.postal_code?"Home area: "+s.postal_code+", within "+(s.radius_km||50)+" km.":"No home area set, so there are no emails about events near you.",
  on.length?"Email: "+on.join("; ")+".":"Email: nothing. You won’t get any notification emails.",
  !phoneOk?"Texts: off. Add a mobile number to get texts.":stopped?"Texts: stopped, because you replied STOP. Reply START to any of our texts to turn them back on.":
   smsOn.length?"Texts to "+maskPhone(s.phone)+": "+smsOn.join("; ")+".":"Texts to "+maskPhone(s.phone)+": nothing chosen yet."];
 const w=h("section",{class:"card",id:"notify-settings"},[h("div",{class:"who"},["Notifications and your area"]),
  h("p",{class:"fine",text:"Only you can see this. Your postal code finds events near you and your email address is never shown to anyone."}),
  ...summary.map(t=>h("p",{class:"fine",text:t}))]);
 if(siteNotify&&!siteNotify.email)w.appendChild(h("p",{class:"fine warn",text:"Heads up: this site hasn’t connected an email service yet. Your choices are saved, and emails will start once it does."}));
 if(s.email_suppressed_at){const b=h("button",{class:"chip",type:"button",onclick:async()=>{b.disabled=true;const r=await sb.rpc("email_resume");b.disabled=false;
   if(r.error){flash("Could not turn email back on. "+r.error.message);return}db.settings={...db.settings,email_suppressed_at:null,email_suppressed_reason:null};flash("Email is back on");render()}},["Turn email back on"]);
  w.appendChild(h("div",{class:"notice",role:"status"},[h("p",{text:"Email is paused: a message to "+(db.email||"your address")+" "+(s.email_suppressed_reason==="bounced"?"bounced":s.email_suppressed_reason==="marked as spam"?"was marked as spam":"was blocked by the mail service")+". Check the address and your mailbox, then turn email back on."}),b]))}
 w.appendChild(reveal("settings","Change notification settings",close=>h("div",{},[
  h("h3",{class:"sub",text:"Your area"}),field("Home postal or ZIP code",pc),h("div",{class:"grid2"},[field("Distance",rad),field("Events near me",days)]),
  h("h3",{class:"sub",text:"Email me about"}),...EMAIL_PREFS.map(([k,,l])=>h("label",{class:"fld chk"},[boxes[k]," "+l])),
  h("p",{class:"fine",text:"Emails go to "+(db.email||"your account’s address")+". Every email has an unsubscribe link."}),
  h("h3",{class:"sub",text:"Text me about"}),
  ...(phoneOk?SMS_PREFS.map(([k,,l])=>h("label",{class:"fld chk"},[smsBoxes[k]," "+l])):[h("p",{class:"fine",text:"Add a mobile number first (below this box)."})]),
  phoneOk?h("p",{class:"fine",text:"Texts go to "+maskPhone(s.phone)+". No texts between 9 pm and 8 am, except reminders and urgent changes."}):null,err,
  h("button",{class:"btn",type:"button",onclick:async()=>{err.textContent="";let g={code:null,lat:null,lng:null,city:""};
   if(pc.value.trim()){try{g=await Geo.geocode(pc.value)}catch(e){err.textContent=e.message;return}}
   if(boxes.notify_email.checked&&!g.code){err.textContent="Add your home postal or ZIP code to get emails about events near you.";return}
   const patch={postal_code:g.code,lat:g.lat,lng:g.lng,radius_km:parseInt(rad.value),notify_days:parseInt(days.value)};EMAIL_PREFS.forEach(([k])=>patch[k]=boxes[k].checked);
   if(phoneOk)SMS_PREFS.forEach(([k])=>patch[k]=smsBoxes[k].checked);
   if(phoneOk&&smsBoxes.notify_sms.checked&&!g.code){err.textContent="Add your home postal or ZIP code to get texts about events near you.";return}
   const e=await api.saveSettings(patch);if(e){err.textContent="Could not save. "+e;return}
   if(g.code){Object.assign(Loc,{code:g.code,lat:g.lat,lng:g.lng,city:g.city,radius:parseInt(rad.value)});Loc.save()}flash("Saved");close();render()}},["Save"])]),{hide:"Cancel"}));
 const tb=h("button",{class:"chip",type:"button",onclick:async()=>{tb.disabled=true;const r=await sb.rpc("notify_test",{p_channel:"email"});tb.disabled=false;
  if(r.error){flash(r.error.message);return}flash("Test email queued. It should arrive within a couple of minutes.");histCache=null;if(openBox.nhist)render()}},["Send me a test email"]);
 const tr=[tb];
 if(phoneOk&&!stopped)tr.push(h("button",{class:"chip",type:"button",onclick:async ev=>{const b=ev.currentTarget;b.disabled=true;const r=await sb.rpc("notify_test",{p_channel:"sms"});b.disabled=false;
  if(r.error){flash(r.error.message);return}flash("Test text queued. It should arrive within a couple of minutes.");histCache=null;if(openBox.nhist)render()}},["Send me a test text"]));
 if(phoneOk){const rm=h("button",{class:"chip",type:"button",onclick:async()=>{if(!rm.dataset.arm){rm.dataset.arm=1;rm.textContent="Click again to remove "+maskPhone(s.phone);return}
   const r=await sb.rpc("phone_remove");if(r.error){flash(r.error.message);return}
   db.settings={...db.settings,phone:null,phone_verified_at:null,sms_consent_at:null,sms_opted_out_at:null,notify_sms:false,remind_sms:false,updates_sms:false};flash("Number removed. No more texts.");render()}},["Remove my number"]);tr.push(rm)}
 w.appendChild(h("div",{class:"row"},tr));
 if(!phoneOk)w.appendChild(phoneBox());
 w.appendChild(reveal("nhist","Recent notifications",()=>historyBox(),{hide:"Hide recent notifications"}));
 return w});

/* Adding a mobile number: consent, then a 6-digit code by text. */
function phoneBox(){
 if(siteNotify&&!siteNotify.sms)return h("p",{class:"fine",text:"Texts aren’t available on this site yet."});
 return reveal("phone",phoneStep?"Enter the code we texted you":"Add a mobile number for texts",close=>{const err=h("p",{class:"err",role:"alert"}),box=h("div",{});
  const draw=()=>{box.innerHTML="";err.textContent="";
   if(!phoneStep){const ph=h("input",{type:"tel",inputmode:"tel",autocomplete:"tel","aria-label":"Mobile number",placeholder:"416 555 0123",maxlength:"20"});
    const ok=h("input",{type:"checkbox","aria-label":"I agree to get texts"});
    const send=h("button",{class:"btn",type:"button",onclick:async()=>{err.textContent="";if(!ph.value.trim()){err.textContent="Enter your mobile number.";return}
     if(!ok.checked){err.textContent="Tick the box to agree to receive texts.";return}send.disabled=true;
     const r=await sb.rpc("phone_start",{p_phone:ph.value,p_consent:true});send.disabled=false;
     if(r.error){err.textContent=r.error.message;return}phoneStep={phone:r.data.phone,at:Date.now()};draw()}},["Text me a code"]);
    box.append(field("Mobile number",ph),h("label",{class:"fld chk"},[ok," "+SMS_CONSENT]),err,send)}
   else{const code=h("input",{inputmode:"numeric",autocomplete:"one-time-code","aria-label":"Code",placeholder:"6-digit code",maxlength:"6"});
    const verify=h("button",{class:"btn",type:"button",onclick:async()=>{err.textContent="";if(!/^\d{6}$/.test(code.value.trim())){err.textContent="Enter the 6 digits from the text.";return}verify.disabled=true;
     const r=await sb.rpc("phone_confirm",{p_code:code.value.trim()});verify.disabled=false;
     if(r.error){err.textContent=r.error.message;return}if(!r.data||!r.data.ok){const m=(r.data&&r.data.error)||"That didn’t work. Ask for a new code.";
      // The code is used up (too many tries, expired, or gone): go back to the number step so the next step is clear.
      if(/^(Too many wrong tries|That code expired|Ask for a code first)/.test(m)){phoneStep=null;draw()}err.textContent=m;return}
     db.settings={...(db.settings||{user_id:db.me}),phone:r.data.phone,phone_verified_at:new Date().toISOString(),sms_consent_at:new Date().toISOString(),sms_opted_out_at:null};
     phoneStep=null;openBox.phone=false;openBox.settings=true;flash("Number confirmed. Choose which texts you want.");render()}},["Confirm"]);
    code.onkeydown=e=>{if(e.key==="Enter")verify.click()};
    box.append(h("p",{class:"fine",text:"We texted a code to "+maskPhone(phoneStep.phone)+". It expires in 10 minutes."}),field("Code",code),err,
     h("div",{class:"row"},[verify,h("button",{class:"chip",type:"button",onclick:()=>{phoneStep=null;draw()}},["Use a different number or send a new code"])]))}};
  draw();return box},{hide:"Cancel"})}

let histCache=null;
function historyBox(){const box=h("div",{class:"nhist"},[h("p",{class:"fine",text:"Loading…"})]);
 const draw=rows=>{box.innerHTML="";if(!rows.length){box.appendChild(empty("Nothing sent to you yet."));return}
  rows.forEach(r=>box.appendChild(h("div",{class:"nrow"},[h("div",{class:"who"},[(NKIND[r.kind]||r.kind)+" by "+(r.channel==="sms"?"text":r.channel),
   h("small",{text:(NSTATUS[r.status]||r.status)+" · "+ago(Date.parse(r.sent_at||r.created_at))+(r.detail&&r.status!=="sent"&&r.status!=="delivered"?" · "+r.detail:"")})])])))};
 if(histCache)draw(histCache);
 sb.rpc("my_notifications",{p_limit:20}).then(r=>{if(r.error){box.innerHTML="";box.appendChild(h("p",{class:"err",text:"Couldn’t load them. "+r.error.message}));return}histCache=r.data||[];draw(histCache)});
 return box}

/* Opened from the unsubscribe link in an email. The link carries a signed token, so it works without signing in. */
const UNSUB_LABEL={nearby:"emails about new events near you",remind:"confirmations and reminders for events you register for",updates:"emails about changes and cancellations",
 dm:"emails about new direct messages",host:"emails when someone registers for your events",all:"all notification emails"};
const unsubDone={};
registerView("unsubscribe","Unsubscribe",()=>{const t=routeArg||"",w=h("section",{class:"card",style:"margin-top:24px"},[h("h2",{text:"Email settings"})]),msg=h("p",{role:"status"});w.appendChild(msg);
 const show=r=>{if(!r.ok){msg.textContent=r.error||"That link didn’t work.";return}
  msg.textContent="Done. You won’t get "+(UNSUB_LABEL[r.scope]||"these emails")+" any more.";
  w.appendChild(h("p",{class:"fine",text:"Changed your mind? You can turn them back on any time in the notification settings on your profile."}));
  w.appendChild(h("div",{class:"row"},[h("button",{class:"chip",type:"button",onclick:()=>db.me?go("profile"):openAuth("change your notification settings","login")},["Open notification settings"])]))};
 if(!t){msg.textContent="This page needs the unsubscribe link from one of our emails.";return w}
 msg.textContent="Updating your email settings…";
 if(unsubDone[t]==="pending")return w;
 if(unsubDone[t]){show(unsubDone[t]);return w}
 unsubDone[t]="pending";
 sb.rpc("unsubscribe",{p_token:t}).then(r=>{unsubDone[t]=r.error?{ok:false,error:"Something went wrong. Try the link again in a minute."}:r.data;if(route==="unsubscribe"&&routeArg===t)render()});
 return w},{hidden:true,pos:99});
