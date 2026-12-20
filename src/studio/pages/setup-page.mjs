// 拆分自 wb-studio.mjs(#23):引导页模板逐字搬来,只加了 export;求值结果与拆分前逐字节相同。
// 模板只插值 PROVIDER_PRESETS;模板内不要出现裸反引号(测试按 const SETUP_PAGE = 加反引号,切到下一个反引号再求值)。
import { PROVIDER_PRESETS } from "../provider-presets.mjs"

// ---------- 引导页(首次配置模型服务) ----------
// 这页是新用户装好工坊看到的第一屏。说明写在模板外面:写进模板的注释会跟着发到页面上。
// 「模型名称」那一行(输入框 + 「探测可用模型」按钮)的布局要点,改之前先看:
//   · 探测按钮不能沿用 button 的 width:100%:按钮不收缩,会把同一行里 flex:1 的输入框压到内容宽 0
//     (输入框只剩内边距+边框共 30px,提示字一个都看不见),自己占满一整行还探出卡片边框。
//     现在它宽度随内容(flex:0 0 auto),输入框占剩余宽度。
//   · 输入框的 min-width 是个下限(min(320px,100%)):放不下时整行 flex-wrap 换行,按钮掉到下一行,
//     而不是把输入框挤扁。320 的来历:提示字「例如 gpt-4o / deepseek-chat / kimi-k3 等」实测约 272px 宽,
//     加左右内边距和边框 30px —— 比这再窄提示字就被截断了。写回 min-width:0 就永远不换行,等于回到第一种坏法。
//   · 卡片和 input/select/button 一律 border-box:输入框不再比卡片内容区宽出内边距+边框那 30px;
//     卡片的 560px 含内边距和边框(内容区 498px),窄窗口下随 92vw 收缩。以前内容区 560px、总宽 622px,
//     视口窄于约 775px 时卡片比窗口还宽:左边框被裁掉,底下出横向滚动条。
//   · 卡片正上方的版本号是占位符 __WB_VERSION__,服务首页时换成 APP_VERSION(与 __WB_TOKEN__ 同一处替换)。
//     放在卡片上方是因为这页比一屏高:放卡片下面要滚到最底才看得到。
//     body 是纵向 flex(column):版本行在上、卡片在下,各自水平居中;内容比一屏高时从页面顶部排下来。
export const SETUP_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>N.E.K.O. 插件工坊 · 首次配置</title>
<link rel="icon" type="image/png" href="__WB_FAVICON__">
<style>
  body{margin:0;font-family:"Microsoft YaHei",system-ui,sans-serif;background:#fff7f9;color:#3d2b33;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center}
  .card{width:min(560px,92vw);background:#fff;border:1px solid #ffd3e2;border-radius:20px;padding:28px 30px;box-shadow:0 8px 30px rgba(226,81,127,.12)}
  .ver{margin:14px 0 10px;font-size:12px;color:#a08a92}
  h1{margin:0 0 4px;font-size:20px}.sub{color:#b86b8a;font-size:13px;margin-bottom:20px}
  label{display:block;font-size:13px;font-weight:700;margin:14px 0 6px}
  .tip{font-size:12px;color:#a08a92;margin-top:4px}
  .card,input,select,button{box-sizing:border-box}
  input,select{width:100%;border:2px solid #ffc3d8;border-radius:12px;padding:11px 13px;font-size:14px;font-family:inherit;outline:none;background:#fff}
  input:focus,select:focus{border-color:#ff7ba9}
  button{width:100%;margin-top:22px;border:0;background:#ff7ba9;color:#fff;border-radius:14px;padding:13px;font-size:15px;font-weight:700;cursor:pointer;font-family:inherit}
  button:hover{background:#e2517f}
  button:disabled{opacity:.6;cursor:wait}
  button.ghost{background:#fff;color:#c93a68;border:2px solid #ffc3d8;margin-top:10px}
  button.ghost:hover{background:#fdeef4;border-color:#e2517f}
  .msg{margin-top:14px;font-size:13px;display:none;padding:10px 14px;border-radius:10px}
  .msg.bad{display:block;background:#fdf3f2;color:#c0392b;border:1px solid #f3b0af}
  .msg.good{display:block;background:#f4fbf5;color:#2d7a3a;border:1px solid #9fd8a8}
  details{margin-top:18px;font-size:12.5px;color:#8a7480}
  summary{cursor:pointer;font-weight:700}
  ol{padding-left:18px;line-height:1.9;margin:8px 0 0}
  .pchip{display:inline-block;border:1px solid #f3b0c4;background:#fff;border-radius:999px;padding:6px 13px;font-size:12.5px;cursor:pointer;user-select:none;color:#8a4a63}
  .pchip:hover{background:#fdeef4;border-color:#e2517f;color:#c93a68}
</style></head><body>
<div class="ver">插件工坊 版本 __WB_VERSION__</div>
<div class="card">
  <h1>🐱 欢迎来到插件工坊</h1>
  <div class="sub">第一次使用,先用 1 分钟告诉哈基米(工坊里的 AI 助手)怎么连模型服务</div>
  <div class="tip" style="margin-top:14px">💡 常用服务商,点一下自动填好服务地址(密钥和模型名称去官网查):</div>
  <div id="presets" style="display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 2px"></div>
  <div class="tip" id="presetTip" style="display:none"></div>
  <label>接口类型<span style="color:#e2517f"> *必选</span></label>
  <select id="proto">
    <option value="openai">OpenAI 兼容(绝大多数服务商/中转站)</option>
    <option value="anthropic">Anthropic / Claude 格式</option>
    <option value="google">Google Gemini</option>
    <option value="openrouter">OpenRouter</option>
    <option value="groq">Groq</option>
    <option value="mistral">Mistral</option>
    <option value="xai">xAI (Grok)</option>
    <option value="openai_official">OpenAI 官方</option>
  </select>
  <div class="tip" id="protoTip">不清楚选哪个就保持默认「OpenAI 兼容」——DeepSeek、Kimi、通义、智谱、各类中转站都属于它。中转站是替你转接模型服务的第三方平台</div>
  <label>模型服务地址(Base URL)<span id="urlReq" style="color:#e2517f"> *必填</span></label>
  <input id="u" placeholder="例如 https://api.example.com/v1" autocomplete="off">
  <div class="tip" id="urlTip">服务商文档给到的接口地址,通常以 /v1 结尾(具体以你的服务商说明为准)</div>
  <label>API 密钥(API Key)<span style="color:#e2517f"> *必填</span></label>
  <input id="k" type="password" placeholder="粘贴你的密钥" autocomplete="off">
  <div class="tip">在你的模型服务商控制台创建,一般以 sk- 开头</div>
  <details open style="margin-top:2px"><summary style="cursor:pointer;color:#a08a92;font-size:12.5px">这是什么?怎么获得 API Key?</summary>
    <div class="tip" style="margin-top:6px">
      API Key 是模型服务商发给你的「进门钥匙」,一串以 sk- 开头的字符。模型服务一般按用量计费,不少服务商提供免费额度,具体以服务商官网为准。获得步骤:① 注册服务商账号(点上面的常用服务商可自动填服务地址)→ ② 完成实名认证,充值或使用免费额度 → ③ 到控制台的「API Key / 密钥管理」页面创建一个 → ④ 复制粘贴到上面的输入框。密钥只保存在本机的 runtime 文件夹里,不会上传。
    </div>
  </details>
  <label>模型名称(Model ID)<span style="color:#e2517f"> *必填</span></label>
  <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
    <input id="m" placeholder="例如 gpt-4o / deepseek-chat / kimi-k3 等" autocomplete="off" style="flex:1;min-width:min(320px,100%)">
    <button id="probeBtn" class="ghost" style="width:auto;flex:0 0 auto;white-space:nowrap">🔍 探测可用模型</button>
  </div>
  <select id="modelSelect" style="display:none;width:100%;margin-top:4px"></select>
  <div class="tip" id="probeTip" style="display:none"></div>
  <div class="tip">按你的服务商提供的模型名称填写,或点「探测可用模型」自动获取</div>
  <button id="go">保存并进入工坊 →</button>
  <button id="enterAnyway" class="ghost" style="display:none">仍要进入工坊 →</button>
  <button id="try" class="ghost">🔌 先测一下能不能连上</button>
  <div id="msg" class="msg"></div>
  <details open><summary>什么是「OpenAI 兼容格式」?</summary>
    <div style="line-height:1.9;margin-top:8px">
      大多数模型服务商都提供 OpenAI 兼容接口:只要有<b>接口地址(Base URL)</b>、<b>API 密钥</b>和<b>模型名称</b>
      这三样就能接入。具体取值请查看你的服务商文档,或询问你的服务商客服。
    </div>
  </details>
</div>
<script>
const WB_TOKEN="__WB_TOKEN__";
(function(){
  const _f=fetch.bind(window);
  // 403 自愈:工坊更新后进程重启、token 换了,旧窗口的写请求全部 403「token 校验失败」。
  // 收到 token 类 403 就提示一次,2 秒后自动刷新页面重新渲染(拿到新 token),别让旧窗口假死。
  window.fetch=function(u,o){
    o=o||{};
    const m=(o.method||"GET").toUpperCase();
    const h=new Headers(o.headers||{});
    h.set("x-wb-token",WB_TOKEN);
    if(m!=="GET"&&!h.has("content-type"))h.set("content-type","application/json");
    o.headers=h;
    return _f(u,o).then(function(r){
      if(r.status===403&&!window.__WB_STALE){
        r.clone().json().then(function(j){
          if(j&&String(j.error||"").indexOf("token")>=0){
            window.__WB_STALE=true;
            var d=document.createElement("div");
            d.textContent="工坊已重启(可能刚完成更新),页面即将刷新…";
            d.style.cssText="position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:99999;background:#3d2b33;color:#fff;padding:10px 18px;border-radius:12px;font-size:13px;font-family:inherit;box-shadow:0 6px 24px rgba(0,0,0,.3)";
            (document.body||document.documentElement).appendChild(d);
            setTimeout(function(){location.reload()},2000);
          }
        }).catch(function(){});
      }
      return r;
    });
  };
})();
const $=id=>document.getElementById(id);
const PRESETS=${JSON.stringify(PROVIDER_PRESETS)};
// 官方协议默认端点(小白免抄文档):协议命中且 Base URL 留空时,探测/测试/保存自动回填官方端点——
// 前端填进请求体即可,服务端不动(服务端对空 baseURL 一律 400,回填让「官方接口留空」真正可用)。
// keyUrl/keyHost 是该协议的密钥申请入口(与 PRESETS 的 keyUrl 同源口径)。
// anthropic 填根地址不带 /v1(与 writeProvider/testProvider 的口径一致:SDK 自己拼 /v1/messages)
const PROTOCOL_DEFAULT_BASE={
  openai_official:{baseURL:'https://api.openai.com/v1',keyUrl:'https://platform.openai.com/api-keys',keyHost:'platform.openai.com'},
  openrouter:{baseURL:'https://openrouter.ai/api/v1',keyUrl:'https://openrouter.ai/keys',keyHost:'openrouter.ai'},
  groq:{baseURL:'https://api.groq.com/openai/v1',keyUrl:'https://console.groq.com/keys',keyHost:'console.groq.com'},
  mistral:{baseURL:'https://api.mistral.ai/v1',keyUrl:'https://console.mistral.ai/api-keys',keyHost:'console.mistral.ai'},
  xai:{baseURL:'https://api.x.ai/v1',keyUrl:'https://console.x.ai',keyHost:'console.x.ai'},
  anthropic:{baseURL:'https://api.anthropic.com',keyUrl:'https://console.anthropic.com/settings/keys',keyHost:'console.anthropic.com'},
  google:{baseURL:'https://generativelanguage.googleapis.com',keyUrl:'https://aistudio.google.com/apikey',keyHost:'aistudio.google.com'}
};
// 取当前协议的官方端点(没命中返回空串);地址输入框留空时用它顶上
function protoDefaultBase(){const d=PROTOCOL_DEFAULT_BASE[$('proto').value];return d?d.baseURL:''}
(function(){
  const box=$('presets');
  for(const p of PRESETS){
    const c=document.createElement('span');c.className='pchip';c.textContent=p.label;
    c.onclick=()=>{
      // 只填服务商地址;协议保持用户当前选择(默认 OpenAI 兼容,页面有引导),模型 ID 不代填
      if(p.protocol&&p.protocol!=='openai'&&$('proto').value!==p.protocol){$('proto').value=p.protocol;protoChange();}
      $('u').value=p.baseURL;
      const tip=$('presetTip');tip.style.display='';
      tip.innerHTML='已填好「'+p.label+'」的服务地址。密钥和模型名称请到官网查看 → <a href="'+p.keyUrl+'" target="_blank" rel="noopener" style="color:#e2517f">'+p.keyHost+'</a>(模型名照官网文档填,保存时会自动测连通性,填错会提示)';
    };
    box.appendChild(c);
  }
})();
const PROTO_TIPS={
  openai:{req:true,tip:'服务商文档给到的接口地址,通常以 /v1 结尾(具体以你的服务商说明为准)'},
  anthropic:{req:false,tip:'Anthropic/Claude 官方 API 留空自动用官方端点(探测/测试也生效);自定义中转/代理才需要填,填根地址(不要带 /v1)'},
  google:{req:false,tip:'Google Gemini 官方接口留空自动用官方端点(探测/测试也生效);用第三方代理时才填代理地址'},
  openai_official:{req:false,tip:'OpenAI 官方接口,留空自动用官方端点(探测/测试也生效);用代理/中转才需要填'},
  openrouter:{req:false,tip:'OpenRouter 官方端点,留空自动用官方端点(探测/测试也生效);用代理/中转才需要填'},
  groq:{req:false,tip:'Groq 官方端点,留空自动用官方端点(探测/测试也生效);用代理/中转才需要填'},
  mistral:{req:false,tip:'Mistral 官方端点,留空自动用官方端点(探测/测试也生效);用代理/中转才需要填'},
  xai:{req:false,tip:'xAI 官方端点,留空自动用官方端点(探测/测试也生效);用代理/中转才需要填'},
};
function protoChange(){
  const v=$('proto').value, cfg=PROTO_TIPS[v]||PROTO_TIPS.openai;
  $('urlTip').textContent=cfg.tip;
  $('urlReq').style.display=cfg.req?'':'none';
  $('u').placeholder=cfg.req?'例如 https://api.example.com/v1':'留空自动用官方端点(探测/测试也生效;用代理/中转才需要填)';
}
$('proto').onchange=protoChange;protoChange();
// 保存过但带警告(连接测试有提示):之后即使改了输入重存失败,「仍要进入工坊」也要能再露出来(配置已落盘,由用户决定进不进)
let setupWarned=false;
const setupEnterBtn=$('enterAnyway');
if(setupEnterBtn)setupEnterBtn.onclick=()=>location.reload();
$('go').onclick=async()=>{
  const btn=$('go'),msg=$('msg'),skip=$('enterAnyway');btn.disabled=true;msg.className='msg';
  if(skip){skip.disabled=true;skip.style.display='none';}
  // 保存期间按钮变成进度提示(服务端连接测试最多 20 秒,写法对照「测一下」按钮),失败恢复原文案
  const old=btn.textContent;btn.textContent='正在测试连接…(最多 20 秒)';
  // 官方协议地址留空:自动回填官方端点再发(前端填进请求体,服务端不用动)
  const dfl=protoDefaultBase();
  const baseURL=(dfl&&!$('u').value.trim())?dfl:$('u').value.trim();
  try{
    const r=await fetch('/api/setup',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({baseURL:baseURL,apiKey:$('k').value.trim(),model:$('m').value.trim(),protocol:$('proto').value})});
    const j=await r.json();
    if(j.ok){
      if(j.warning){
        // 保存成功但连接测试有提示(如模型名 404):不再 1.2 秒后自动刷新把警告吞掉。
        // 配置此刻已保存落盘。保存按钮必须保持「保存」语义(只改文案,绝不把 onclick 换成 location.reload):
        // 用户按提示改完模型名后要能再点它重新 POST /api/setup;想带着警告直接进工坊,点单独露出来的「仍要进入工坊」。
        msg.textContent='⚠️ '+(j.warning||'');msg.className='msg good';
        btn.disabled=false;btn.textContent='重新保存并测试 →';
        setupWarned=true;
        if(skip){skip.disabled=false;skip.style.display='';}
      }else{
        msg.textContent='✅ 配置成功,正在进入工坊…';msg.className='msg good';btn.textContent='✅ 正在进入工坊…';setTimeout(()=>location.reload(),1200);
      }
    }
    else{msg.textContent='😢 '+(j.error||'配置失败');msg.className='msg bad';btn.disabled=false;btn.textContent=old;if(setupWarned&&skip){skip.disabled=false;skip.style.display='';}}
  }catch(e){msg.textContent='😢 连接出错:'+e;msg.className='msg bad';btn.disabled=false;btn.textContent=old;if(setupWarned&&skip){skip.disabled=false;skip.style.display='';}}
};
// 主动测试:只测不存,填完随时可以点一下确认能不能连上
$('try').onclick=async()=>{
  const btn=$('try'),msg=$('msg');
  // 官方协议地址留空:自动用官方端点测(前端填进请求体)
  const dfl=protoDefaultBase();
  const baseURL=(dfl&&!$('u').value.trim())?dfl:$('u').value.trim();
  const apiKey=$('k').value.trim(),model=$('m').value.trim(),protocol=$('proto').value;
  if(!baseURL){msg.textContent='😢 先填服务地址(Base URL)再测';msg.className='msg bad';return}
  if(!apiKey){msg.textContent='😢 先填 API 密钥再测';msg.className='msg bad';return}
  if(!model){msg.textContent='😢 先填模型名称再测';msg.className='msg bad';return}
  btn.disabled=true;const old=btn.textContent;btn.textContent='🔌 测试中…(最多 20 秒)';msg.className='msg';
  try{
    const r=await fetch('/api/test',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({baseURL,apiKey,model,protocol})});
    const j=await r.json();
    if(j.ok&&j.passed){msg.textContent='✅ 连上了!模型回应正常'+(j.model?'('+j.model+')':'');msg.className='msg good';}
    else{msg.textContent='😢 没连上:'+(j.error||'未知原因');msg.className='msg bad';}
  }catch(e){msg.textContent='😢 连接出错:'+e;msg.className='msg bad';}
  btn.disabled=false;btn.textContent=old;
};
// 探测可用模型:填完地址+密钥后自动调 /api/probe_models 列出可用模型供用户选(issue #49 配套)
$('probeBtn').onclick=async()=>{
  const btn=$('probeBtn'),tip=$('probeTip'),old=btn.textContent;btn.disabled=true;
  // 官方协议地址留空:自动用官方端点探测(前端填进请求体)
  const dfl=protoDefaultBase();
  const u=(dfl&&!$('u').value.trim())?dfl:$('u').value.trim();
  const k=$('k').value.trim(),p=$('proto').value;
  if(!u||!k){tip.style.display='block';tip.style.color='#e2517f';tip.textContent='先填好 Base URL 和 API Key 再探测';btn.disabled=false;btn.textContent=old;return}
  btn.textContent='⏳ 探测中…';
  tip.style.display='block';tip.style.color='#a08a92';tip.textContent='正在获取可用模型列表…';
  try{
    const r=await fetch('/api/probe_models',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({baseURL:u,apiKey:k,protocol:p})});
    const j=await r.json();
    const sel=document.getElementById('modelSelect'),mi=document.getElementById('m');
    if(j.ok&&j.models.length){
      sel.innerHTML='';
      j.models.forEach(m=>{const o=document.createElement('option');o.value=m;o.textContent=m;sel.appendChild(o)});
      sel.style.display='block';mi.style.display='none';
      sel.onchange=()=>{mi.value=sel.value;mi.dispatchEvent(new Event('input'))};
      if(mi.value&&j.models.includes(mi.value))sel.value=mi.value;else mi.value=j.models[0];
      tip.style.display='block';tip.style.color='#2d7a3a';tip.textContent='探测到 '+j.models.length+' 个可用模型,下拉框选择即可';
    }else{
      sel.style.display='none';mi.style.display='block';
      tip.style.display='block';tip.style.color='#e2517f';
      tip.textContent='探测未获取到模型列表'+(j.error?':'+j.error:'')+';仍可手动填写模型名称';
    }
  }catch(e){
    tip.style.display='block';tip.style.color='#e2517f';
    tip.textContent='探测出错:'+e+';仍可手动填写模型名称';
  }
  btn.disabled=false;btn.textContent='🔍 重新探测';
};
</script>
</body></html>`
