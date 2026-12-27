// 从仓库根运行，模块路径参数与 performance-audit.cjs 相同。只使用本机随机端口。
const fs = require("node:fs");
const path = require("node:path");
const {spawn} = require("node:child_process");
const {createInterface} = require("node:readline");
const {setup, buildFixture} = require("./performance-audit.cjs");
const [builder, driver, executablePath] = process.argv.slice(2);
const root = path.resolve(__dirname,"..");
const extra = `
import {readConversationStream} from "@/shared/api/conversation";
import {useChatStreamBuffer} from "@/features/chat/hooks/use-chat-stream-buffer";
window.consume = readConversationStream;
function BufferProbe() {
  const [state, set] = React.useState({a:{assistantText:""}});
  const api = useChatStreamBuffer({setPendingExchanges:set});
  React.useLayoutEffect(()=>{
    window.bufferApi=api;
    if(window.projection) window.projection(state.a.assistantText);
  },[state]);
  return null;
}
window.mountProbe=()=>createRoot(document.querySelector("aside")).render(<BufferProbe/>);
`;
async function exercise({n,pace}) {
  const frame = () => new Promise(r=>requestAnimationFrame(r));
  const sleep = ms=>new Promise(r=>setTimeout(r,ms));
  const base = make(30);
  base[1].content="~~~js\nconst x = 1;\n~~~";
  show(base);
  window.mountProbe();
  while(!window.bufferApi || document.querySelectorAll('[data-message-public-id="m1"] button[aria-label="Copy"]').length<2) await frame();
  await sleep(120);
  const other = make(10,"other-");
  const box = document.querySelector("#draft");
  let active=true, seq=0, text="", flushes=0, first, chunks=0, bytes=0, writes=0;
  const counters={}, longs=[], actions=[];
  const observer=new PerformanceObserver(list=>longs.push(...list.getEntries().map(x=>x.duration)));
  observer.observe({entryTypes:["longtask"]});
  window.hit = key=>{counters[key]=(counters[key]||0)+1};
  navigator.clipboard.writeText=async value=>{if(!value.includes("const x")) throw Error("copy mismatch");writes++};
  const draw=()=>show([...base.slice(0,-1),{...base.at(-1),isStreaming:true,content:text}],true);
  window.projection=value=>{text=value;flushes++;if(active)draw()};
  bufferApi.startStream("a","probe");
  const start=performance.now();
  const response=await fetch("/stream?n="+n+"&pace="+Number(pace));
  if (!response.ok) throw Error(String(response.status));
  const id=response.headers.get("x-request-id");
  const observed = response.body.pipeThrough(new TransformStream({transform(b,c){bytes+=b.length;chunks++;c.enqueue(b)}}));
  const work=consume(new Response(observed),{
    onEventSeq(v){ if(v!==++seq) throw Error("out of order "+v) },
    onDelta(value){first??=performance.now()-start;bufferApi.enqueueStreamText("a",value)}
  });
  if(pace){
    const act=async(name,fn)=>{
      const before=seq, t=performance.now();
      fn();await frame();await frame();
      actions.push([name,before,seq,+(performance.now()-t).toFixed(1)]);
      if(before===0 || before>=n) throw Error("action outside stream "+name);
    };
    while(!seq) await frame();
    await act("copy-both",()=>document.querySelectorAll('[data-message-public-id="m1"] button[aria-label="Copy"]').forEach(b=>b.click()));
    await act("type",()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(box,"input");
      box.dispatchEvent(new Event("input",{bubbles:true}));
    });
    await act("scroll",()=>{document.querySelector("[data-slot=message-scroller-viewport]").scrollTop=10});
    await act("switch",()=>{active=false;show(other)});
    await sleep(100);
    if (!document.querySelector('[data-message-public-id="other-1"]') || writes!==2 || box.value!=="input") throw Error("fixture mismatch "+writes);
    await act("back",()=>{active=true;draw()});
  }
  const {completed}=await work;
  const readMs=performance.now()-start;
  bufferApi.flushStreamTextNow("a");
  const expected="模拟0123456789".repeat(n===30||n===300?3000:n);
  while(text!==expected && performance.now()-start < 15000) await frame();
  await frame();await frame();
  if (text!==expected || completed?.content!==expected || seq!==n+1) throw Error("lost text/terminal");
  const twoFrames=performance.now()-start;
  await sleep(80);
  observer.disconnect();
  return {id,seq,chunks,bytes,writes,first,readMs,twoFrames,flushes,counters,actions,longs};
}
async function main(){
 const app=Buffer.from(await buildFixture(require(builder||"esbuild"),extra,[{
   name:"expose-stream-reader",
   setup(b){b.onLoad({filter:/shared[\\/]api[\\/]conversation\.ts$/},({path:file})=>({
     loader:"ts",contents:fs.readFileSync(file,"utf8")+"\nexport {readConversationStream};"
   }))},
 }]));
 const base=path.join(root,"apps/web/out/_next/static");
 const css=fs.readdirSync(base,{recursive:true}).filter(f=>f.endsWith(".css")).sort().map(f=>fs.readFileSync(path.join(base,f),"utf8")).join("\n");
 const browser=await require(driver||"playwright").chromium.launch({executablePath,headless:true});
 const proc=spawn("go",["test","-mod=readonly","-count=1","-timeout=100s","-v","-run","^TestAuditBridgeStream$","-args","-deeix-audit-bridge"],{
  cwd:path.join(root,"backend/internal/application/conversation"),stdio:["ignore","pipe","inherit"]
 });
 const exited=new Promise(resolve=>proc.once("exit",resolve));
 const reports=new Map();
 let origin;
 try{
  origin=await new Promise((resolve,reject)=>{
   proc.on("error",reject);
   exited.then(code=>reject(Error("Go exited "+code)));
   createInterface({input:proc.stdout}).on("line",line=>{
    if(/^BRIDGE http:\/\/127\.0\.0\.1:\d+$/.test(line)) resolve(line.slice(7));
    else if(line.startsWith("AUDIT ")){const x=JSON.parse(line.slice(6));reports.set(x.id,x)}
    else console.error(line);
   });
  });
  for(const n of [10,100,500,1000,30,300,3000,600]){
   const page=await browser.newPage({viewport:{width:1280,height:820},serviceWorkers:"block"});
   page.setDefaultTimeout(12000);
   const requests=[];
   page.on("pageerror",e=>{console.error(e.message);process.exitCode=1});
   await page.route("**/*",r=>{
    const u=new URL(r.request().url());
    if(u.origin!==origin) return r.abort();
    if(u.pathname==="/stream"){requests.push(u.pathname);return r.continue()}
    if(u.pathname==="/") return r.fulfill({contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><style>'+css+'</style><main class="flex flex-col" style="height:730px"></main><aside></aside><script type="module" src="/app.js"></script>'});
    if(u.pathname==="/app.js")return r.fulfill({contentType:"text/javascript",body:app});
    if(!u.pathname.startsWith("/_next/"))requests.push(u.pathname);
    return r.abort();
   });
   await page.goto(origin);
   await page.waitForFunction(()=>window.show!==undefined);
   await page.evaluate(setup);
   const stop=setTimeout(()=>void page.close(),20000);
   let x;
   try{x=await page.evaluate(exercise,{n,pace:n===600})}finally{clearTimeout(stop)}
   const server=reports.get(x.id);
   if(!server || server.totalBytes!==x.bytes || requests.length!==1)throw Error(JSON.stringify({server,requests,x}));
   console.log(JSON.stringify({...server,...x,requests},(_,v)=>typeof v==="number"?+v.toFixed(2):v));
   await page.close();
  }
 }finally{
   await browser.close();
   if(origin) await fetch(origin+"/done",{method:"POST"});
   if(await exited) process.exitCode=1;
 }
}
main().catch(e=>{console.error(e);process.exitCode=1});
