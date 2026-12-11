// Real Chromium regression with disposable owner state. Run after pnpm build.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { registerOAuthRecovery } from "../src/oauth-recovery.js";
import { registerSynrexConsole } from "../src/console-router.js";
import { lockOAuthEnrollment, getOAuthEnrollmentStatus } from "../src/oauth-enrollment.js";
import type { ServerConfig } from "../src/config.js";

const consoleUrl = process.argv[2] ? new URL(process.argv[2]) : undefined;
if (consoleUrl && (consoleUrl.protocol !== "http:" || consoleUrl.hostname !== "127.0.0.1"
  || consoleUrl.pathname !== "/console" || consoleUrl.username || consoleUrl.password)) {
  throw new Error("Console browser probe requires an isolated loopback Console URL");
}
const dir = await mkdtemp(path.join(tmpdir(), "synrex-oauth-browser-"));
const stateDir = path.join(dir, "state"), ownerToken = "disposable-browser-owner";
const app = express();
const server = consoleUrl ? undefined : await new Promise<ReturnType<typeof app.listen>>(resolve => {
  const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
});
const origin = consoleUrl?.origin ?? `http://127.0.0.1:${(server!.address() as {port:number}).port}`;
const config = {stateDir, publicBaseUrl: origin, oauth: {ownerToken}} as ServerConfig;
if (server) {
  lockOAuthEnrollment(stateDir);
  app.get("/old-recovery", (_req,res) => res.set("Referrer-Policy","no-referrer").type("html").send('<form method="post" action="/oauth/recovery"><input name="owner_token" type="password"><button>submit</button></form>'));
  registerOAuthRecovery(app, config);
  registerSynrexConsole(app, config);
  app.use("/mcp-app-assets", express.static(path.resolve("dist/ui")));
}
const chrome = spawn(process.env.SYNREX_QA_BROWSER ?? "google-chrome", ["--headless=new","--no-sandbox","--disable-dev-shm-usage","--disable-gpu","--disable-background-networking","--no-first-run","--remote-debugging-port=0",`--user-data-dir=${path.join(dir,"profile")}`,"about:blank"], {stdio:["ignore","ignore","pipe"]});
let socket: WebSocket | undefined;
const pending = new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>();
let seq=0;
try {
  const endpoint=await new Promise<string>((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error("Chrome startup timeout")),15000);
    let stderr="";
    chrome.stderr.on("data",chunk=>{stderr+=String(chunk);const match=stderr.match(/DevTools listening on (ws:\/\/\S+)/);if(match){clearTimeout(timeout);resolve(match[1]);}});
    chrome.once("error",error=>{clearTimeout(timeout);reject(error);});
    chrome.once("exit",()=>{clearTimeout(timeout);reject(new Error("Chrome exited"));});
  });
  socket=new WebSocket(endpoint);
  await new Promise<void>((resolve,reject)=>{socket!.onopen=()=>resolve();socket!.onerror=()=>reject(new Error("Chrome connection failed"));});
  socket.onmessage=message=>{const data=JSON.parse(String(message.data));if(data.id){const p=pending.get(data.id);pending.delete(data.id);if(data.error)p?.reject(new Error(data.error.message));else p?.resolve(data.result);}};
  const call=(method:string,params:Record<string,unknown>={},sessionId?:string)=>new Promise<any>((resolve,reject)=>{
    const id=++seq, timer=setTimeout(()=>{pending.delete(id);reject(new Error(`CDP timeout: ${method}`));},12000);
    pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
    socket!.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
  });
  const {targetId}=await call("Target.createTarget",{url:"about:blank"});
  const {sessionId}=await call("Target.attachToTarget",{targetId,flatten:true});
  const cdp=(method:string,params:Record<string,unknown>={})=>call(method,params,sessionId);
  await cdp("Page.enable");await cdp("Runtime.enable");
  const evaluate=async(expression:string)=>{const r=await cdp("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.text);return r.result.value;};
  const waitFor=async(expression:string)=>{for(let i=0;i<100;i++){if(await evaluate(expression))return;await new Promise(r=>setTimeout(r,100));}throw new Error(`DOM condition timed out: ${expression}`);};
  const submit=async(url:string)=>{
    await cdp("Page.navigate",{url});await waitFor("!!document.querySelector('form input[type=password]')");
    await evaluate(`document.querySelector('input[type=password]').value=${JSON.stringify(ownerToken)};document.querySelector('form').requestSubmit();`);
  };
  if (consoleUrl) {
    await cdp("Page.navigate", { url: consoleUrl.href });
    // The Console now defaults to the browser locale. Check the actual
    // protected form and exercise both supported locales, not a fixed CI locale.
    const loginReady = "!!document.querySelector('.login-panel form input[type=password][required]') && !!document.querySelector('.login-panel form button[type=submit]:disabled')";
    const english = "document.querySelector('.login-panel form button[type=submit]')?.textContent.includes('Open Console')";
    const chinese = "document.querySelector('.login-panel form button[type=submit]')?.textContent.includes('进入控制台')";
    await waitFor(`${loginReady} && (${english} || ${chinese})`);
    const startedEnglish = await evaluate(english);
    await evaluate("document.querySelector('.login-panel .lang-toggle').click()");
    await waitFor(`${loginReady} && (${startedEnglish ? chinese : english})`);
    await evaluate("document.querySelector('.login-panel .lang-toggle').click()");
    await waitFor(`${loginReady} && (${startedEnglish ? english : chinese})`);
    console.log(JSON.stringify({passed:true,consoleLoginRendered:true}));
  } else {
    await submit(origin+"/old-recovery");await waitFor("document.body.innerText.includes('Cross-origin submission denied')");
    assert.equal(getOAuthEnrollmentStatus(stateDir).acceptingNewConnections,false);
    await submit(origin+"/oauth/recovery");await waitFor("document.body.innerText.includes('连接窗口已开启')");
    assert.equal(getOAuthEnrollmentStatus(stateDir).acceptingNewConnections,true);
    lockOAuthEnrollment(stateDir);
    await cdp("Page.navigate",{url:origin+"/console"});await waitFor("!!document.querySelector('input[type=password]')");
    assert.equal(await evaluate(`fetch('/console/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:${JSON.stringify(ownerToken)}})}).then(r=>r.status)`),200);
    await cdp("Page.reload");await waitFor("!!document.querySelector('.sidebar')");
    await evaluate("Array.from(document.querySelectorAll('nav button')).find(b=>b.textContent.includes('连接授权')).click()");
    await waitFor("document.body.innerText.includes('已锁定')");
    const click=(label:string)=>evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===${JSON.stringify(label)}).click()`);
    await click("开启临时窗口");await waitFor("document.body.innerText.includes('临时窗口已开启')");
    assert.equal(getOAuthEnrollmentStatus(stateDir).acceptingNewConnections,true);
    await click("立即锁定");await waitFor("document.body.innerText.includes('已锁定')");
    assert.equal(getOAuthEnrollmentStatus(stateDir).acceptingNewConnections,false);
    await cdp("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await new Promise(r=>setTimeout(r,300));
    assert.equal(await evaluate("document.documentElement.scrollWidth>window.innerWidth"),false);
    console.log(JSON.stringify({passed:true,oldPolicyReproduced403:true,recoveryFormWorked:true,consoleOpened:true,consoleLocked:true,mobileNoOverflow:true}));
  }
} finally {
  socket?.close();chrome.kill("SIGTERM");
  if (server) {
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
  await new Promise(r=>setTimeout(r,200));await rm(dir,{recursive:true,force:true}).catch(()=>{});
}
