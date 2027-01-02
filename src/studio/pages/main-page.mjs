// 拆分自 wb-studio.mjs(#23):主页模板逐字搬来,只加了 export;求值结果与拆分前逐字节相同。
// 模板只插值 PROVIDER_PRESETS 与按服务端平台取值的 process.platform 三目;模板内不要出现裸反引号。
import { PROVIDER_PRESETS } from "../provider-presets.mjs"

// ---------- 网页 ----------
// 页面脚本里 HELP_DOC(顶栏 ❓ 的帮助卡片)有两句只在 Windows 上成立,写成了按服务端所在平台取值的三目:
// 「试运行沙箱」里关于 venv 的那半句(v1.2.87 起 Windows 新安装的工坊自带的 Python 也能建 venv;更早的安装可能不能,
// 所以 Windows 也以面板的探测为准,不说死),和「排查指引」的第一句(双击 start.cmd 之后
// 窗口没出现,用记事本看日志、查杀毒软件)。Windows 取的是原句,拼回去和以前逐字节相同;别的平台换成在那边成立的说法。
// 说明写在这里、不写在 HELP_DOC 旁边:HELP_DOC 整段都在下面这个模板字符串里,写在那里的注释会跟着发到页面上
export const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>N.E.K.O. 插件工坊</title>
<link rel="icon" type="image/png" href="__WB_FAVICON__">
<style>
  :root{--bg:#fff7f9;--card:#fff;--pink:#ff7ba9;--pink-d:#e2517f;--on-primary:#fff;--ink:#3d2b33;--border:#ffd3e2;--border-soft:#ffc3d8;--tint:#fff0f6;--muted:#b86b8a;--muted-2:#b08a99;--head-a:#ff9ec2;--head-b:#ff7ba9;--head-ink:#fff;--head-chip:rgba(255,255,255,.22);--head-chip-hover:rgba(255,255,255,.34);--head-on:rgba(255,255,255,.92);--head-on-ink:#e2517f;--err-bg:#fdf3f2;--err-border:#f3b0af;--err-ink:#5a1f1c;--shadow:rgba(226,81,127,.25)}
  body.theme-blue{--bg:#f4f8ff;--pink:#4f8ef7;--pink-d:#2f6fd4;--ink:#2c3a4f;--border:#c8dcf8;--border-soft:#b7d0f4;--tint:#edf4ff;--muted:#6b84a8;--muted-2:#7e94b3;--head-a:#7fb0f8;--head-b:#4f8ef7;--head-on-ink:#2f6fd4;--shadow:rgba(47,111,212,.25)}
  body.theme-white{--bg:#f6f6f8;--card:#ffffff;--pink:#3a3d44;--pink-d:#24262b;--ink:#24262b;--border:#e4e5e9;--border-soft:#d7d9de;--tint:#eef0f3;--muted:#686d75;--muted-2:#888e97;--head-a:#ffffff;--head-b:#eef0f3;--head-ink:#2c2e33;--head-chip:rgba(0,0,0,.06);--head-chip-hover:rgba(0,0,0,.12);--head-on:#3a3d44;--head-on-ink:#fff;--shadow:rgba(0,0,0,.10)}
  body.theme-black{--bg:#131418;--card:#1d1f24;--pink:#e7e9ee;--pink-d:#cfd2da;--on-primary:#17181c;--ink:#e7e9ee;--border:#2b2e35;--border-soft:#353941;--tint:#262931;--muted:#8d929c;--muted-2:#787e89;--head-a:#1d1f24;--head-b:#131418;--head-ink:#e7e9ee;--head-chip:rgba(255,255,255,.08);--head-chip-hover:rgba(255,255,255,.16);--head-on:#e7e9ee;--head-on-ink:#17181c;--err-bg:#3a2226;--err-border:#6b3a3a;--err-ink:#f2b8b5;--shadow:rgba(0,0,0,.5)}
  *{box-sizing:border-box}
  html{height:100%;overflow:hidden}
  body{margin:0;font-family:"Microsoft YaHei",system-ui,sans-serif;background:var(--bg);color:var(--ink);height:100vh;overflow:hidden;display:flex;flex-direction:column;align-items:center}
  header{position:sticky;top:0;z-index:50;width:100%;background:linear-gradient(135deg,var(--head-a),var(--head-b));color:var(--head-ink);padding:18px 24px;display:flex;align-items:center;gap:12px;box-shadow:0 2px 8px var(--shadow)}
  header .logo{font-size:28px}
  header h1{margin:0;font-size:20px;font-weight:700}
  header small{opacity:.9;font-size:12px}
  #wrap{width:100%;max-width:1080px;margin:0 auto;flex:1;display:flex;gap:16px;padding:18px 16px 26px;min-height:0}
  /* 字号缩放:body 用 zoom 放大后,再把 body 的 CSS 尺寸除回来,
     这样「放大后的视觉尺寸」正好等于视口,既不变形也不裁切(见 applyUi)。 */
  #side{width:232px;flex:none;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:12px;display:flex;flex-direction:column;gap:8px;overflow-y:auto}
  #side h3{margin:0 0 2px;font-size:13px;color:var(--muted);font-weight:700}
  #newbtn{border:0;background:var(--pink);color:#fff;border-radius:10px;padding:9px;font-size:13.5px;font-weight:700;cursor:pointer;font-family:inherit}
  #newbtn:hover{background:var(--pink-d)}
  /* 会话搜索框:紧凑小号,聚焦时描边走粉色系 */
  #sessSearch{border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:10px;padding:7px 10px;font-size:12.5px;font-family:inherit;outline:none;width:100%}
  #sessSearch:focus{border-color:var(--pink)}
  #sessSearch::placeholder{color:var(--muted-2)}
  .sitem{display:flex;align-items:center;gap:6px;padding:8px 10px;border-radius:10px;cursor:pointer;font-size:13.5px;border:1px solid transparent}
  .sitem:hover{background:var(--tint)}
  .sitem.cur{background:var(--tint);border-color:var(--pink);font-weight:700}
  .sitem .t{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .sitem .n{color:var(--muted-2);font-size:11.5px}
  /* 搜索命中且已归档的行:行内小徽标(平时归档视图里不重复标,视图切换按钮已说明) */
  .sitem .stag{flex:none;font-size:10.5px;color:var(--pink-d);background:var(--tint);border:1px solid var(--border);border-radius:6px;padding:1px 5px;line-height:1.4}
  .sitem .ren,.sitem .arc,.sitem .un,.sitem .del{border:0;background:none;color:var(--muted-2);font-size:13px;cursor:pointer;padding:0 2px;line-height:1}
  .sitem .ren:hover,.sitem .arc:hover,.sitem .un:hover{color:var(--pink-d)}
  .sitem .del:hover{color:#c0392b}
  .sitem .sempty{font-size:12.5px;color:var(--muted-2);padding:8px 10px;cursor:default}
  #projectsbtn{margin-top:auto;border:0;background:transparent;color:var(--muted);font-size:12.5px;cursor:pointer;padding:8px 10px;border-radius:9px;font-family:inherit;text-align:left;display:flex;align-items:center;gap:6px}
  #projectsbtn:hover{background:var(--tint);color:var(--pink-d)}
  .pbadge{margin-left:auto;font-size:11px;font-weight:700;color:var(--pink-d);background:var(--tint);border:1px solid var(--border);border-radius:999px;padding:0 7px;line-height:1.5}
  #archbtn{border:0;background:transparent;color:var(--muted);font-size:12.5px;cursor:pointer;padding:8px 10px;border-radius:9px;font-family:inherit;text-align:left}
  #archbtn:hover{background:var(--tint)}
  #archbtn.on{background:var(--tint);color:var(--pink-d);font-weight:700}
  #compactSide{border:0;background:transparent;color:var(--muted);font-size:12.5px;cursor:pointer;padding:8px 10px;border-radius:9px;font-family:inherit;text-align:left}
  #compactSide:hover{background:var(--tint)}
  #compactSide:disabled{opacity:.55;cursor:default}
  #usagebtn{border:0;background:transparent;color:var(--muted);font-size:12.5px;cursor:pointer;padding:8px 10px;border-radius:9px;font-family:inherit;text-align:left}
  #usagebtn:hover{background:var(--tint)}
  /* 用量统计弹层(风格随主题,全走 var(--pink) 系) */
  #usageModal{display:none;position:fixed;inset:0;z-index:200;background:rgba(0,0,0,.45);align-items:center;justify-content:center}
  #usageModal.open{display:flex}
  /* 弹窗同款基准=updModal 卡片(width:min(430px,90vw)+var(--card)+radius16+padding 22 24+shadow 0 12 40);max-height/overflow 是长列表滚动的刚需,保留 */
  .ucard{background:var(--card);border:1px solid var(--border);border-radius:16px;box-shadow:0 12px 40px var(--shadow);width:min(430px,90vw);max-height:82vh;overflow-y:auto;padding:22px 24px;color:var(--ink)}
  .uhead{display:flex;align-items:center;gap:8px;margin-bottom:10px}
  .uhead b{flex:1;font-size:16px;font-weight:800;color:var(--ink)}
  .uclose{border:0;background:transparent;color:var(--muted);font-size:18px;cursor:pointer;padding:2px 8px;border-radius:9px;font-family:inherit}
  .uclose:hover{background:var(--tint);color:var(--pink-d)}
  .usum{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px}
  .usum .pill{background:var(--tint);border:1px solid var(--border-soft);border-radius:10px;padding:7px 11px;font-size:12px;color:var(--muted)}
  .usum .pill b{color:var(--pink-d);font-size:13.5px;margin-left:4px}
  .utabs{display:flex;gap:6px;margin:0 0 8px}
  /* 药丸页签同款=设置面板 .sptab(ghost 底 var(--tint),无边框,13px/700,激活 var(--pink)) */
  .utab{border:0;background:var(--tint);color:var(--muted);border-radius:9px;padding:7px 16px;font-size:13px;font-weight:700;cursor:pointer;font-family:inherit}
  .utab:hover{color:var(--pink-d)}
  .utab.on{background:var(--pink);color:var(--on-primary)}
  .urow{display:flex;align-items:center;gap:8px;padding:6px 4px;border-bottom:1px dashed var(--border-soft);font-size:12.5px}
  .urow .n{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .urow .bar{flex:0 0 90px;height:6px;border-radius:999px;background:var(--tint);overflow:hidden}
  .urow .bar i{display:block;height:100%;background:linear-gradient(90deg,var(--pink),var(--pink-d))}
  .urow .v{flex:0 0 auto;font-weight:700;color:var(--pink-d)}
  .umsg{padding:10px 4px;font-size:12.5px;color:var(--muted-2)}
  /* 柱状趋势:flex 行=左窄列 Y 轴刻度 + 右图区;刻度与虚线网格同档对齐(0/25/50/75/100%) */
  .uchartrow{display:flex;align-items:flex-start;gap:6px;margin:10px 0 4px}
  .uaxisy{position:relative;flex:0 0 auto;min-width:30px;height:110px;text-align:right;font-size:10px;color:var(--muted-2);user-select:none}
  .uaxisy span{position:absolute;right:0;transform:translateY(-50%);white-space:nowrap}
  .uchartcol{flex:1;min-width:0;display:flex;flex-direction:column}
  .uchart{position:relative;display:flex;align-items:flex-end;gap:3px;height:110px;flex:0 0 auto}
  .ugrid{position:absolute;left:0;right:0;height:0;border-top:1px dashed var(--border-soft);pointer-events:none}
  .uchart .col{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:flex-end;height:100%}
  .uchart .col i{display:block;background:linear-gradient(180deg,var(--pink),var(--pink-d));border-radius:4px 4px 0 0;min-height:2px}
  .uchart .col i.zero{background:var(--tint)}
  .uchart .col:hover i{outline:1.5px solid var(--pink);outline-offset:1px;filter:brightness(1.15)}
  .uaxis{display:flex;gap:3px;font-size:10px;color:var(--muted-2)}
  .uaxis span{flex:1;text-align:center;overflow:hidden;white-space:nowrap}
  /* 柱子悬停 tooltip 卡片(替代原生 title):主题变量全走,绝对定位不撑破弹层布局 */
  .utip{position:absolute;z-index:20;display:none;pointer-events:none;background:var(--card);border:1px solid var(--border);border-radius:10px;padding:7px 10px;box-shadow:0 4px 14px var(--shadow);font-size:11.5px;line-height:1.6;color:var(--ink);white-space:nowrap}
  .utip b{color:var(--pink-d)}
  .utip .upeak{color:var(--pink-d);font-weight:700}
  .utoggle{display:flex;gap:6px;margin:4px 0 0}
  .utoggle button{border:1px solid var(--border-soft);background:transparent;color:var(--muted);border-radius:8px;padding:3px 10px;font-size:11.5px;cursor:pointer;font-family:inherit}
  .utoggle button.on{background:var(--tint);color:var(--pink-d);font-weight:700;border-color:var(--pink)}
  main{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;padding:0}
  @media(max-width:760px){
    /* 窄窗口:侧栏和顶栏都收一点,给聊天区留出可用高度(字号放大时尤其明显) */
    #wrap{flex-direction:column;padding:10px 10px 14px}
    #side{width:100%;max-height:110px}
    header{padding:10px 14px;gap:8px}
    header small{display:none}
  }
  #chat{flex:1;display:flex;flex-direction:column;gap:12px;overflow-y:auto;padding:8px 4px}
  .msg{max-width:86%;padding:12px 16px;border-radius:16px;line-height:1.7;white-space:pre-wrap;word-break:break-word;font-size:14.5px}
  .user{align-self:flex-end;background:var(--pink);color:var(--on-primary);border-bottom-right-radius:4px}
  .bot{align-self:flex-start;background:var(--card);border:1px solid var(--border);border-bottom-left-radius:4px}
  .bot.ok{border-color:var(--border);background:var(--tint);color:var(--ink)}
  .bot.err{border-color:var(--err-border);background:var(--err-bg);color:var(--err-ink)}
  .typing{align-self:flex-start;color:var(--muted);font-size:14px;padding:6px 12px}
  /* 上下文压缩提示:居中细条,不抢戏但能回看 */
  .errhint{margin-top:8px;font-size:12.5px;line-height:1.7;background:var(--tint);border-left:3px solid var(--pink);border-radius:8px;padding:7px 10px;color:var(--ink)}
  .errraw{margin-top:6px;font-size:12px;color:var(--muted)}
  .errraw summary{cursor:pointer;user-select:none}
  .errraw .tbody{margin-top:6px;white-space:pre-wrap;word-break:break-word;max-height:240px;overflow:auto;background:var(--tint);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-family:Consolas,Menlo,monospace;font-size:11.5px;color:var(--muted)}
  .msg.notice{align-self:center;max-width:92%;background:transparent;border:1px dashed var(--border);color:var(--muted);font-size:12.5px;padding:6px 14px;border-radius:999px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .typing span{animation:blink 1.2s infinite}
  @keyframes blink{0%,100%{opacity:.2}50%{opacity:1}}
  .chip{display:inline-block;margin-top:8px;padding:7px 14px;background:var(--tint);border:1px solid var(--pink);color:var(--pink-d);border-radius:999px;font-size:13px;text-decoration:none}
  .chip:hover{background:var(--pink);color:var(--on-primary)}
  /* 改动文件列表:整块卡片 + 可点击行(点名字在资源管理器里定位),不再铺一堆气泡 */
  .fchg{margin:10px 0 2px;border:1px solid var(--border);border-radius:12px;overflow:hidden;max-width:560px;background:var(--card)}
  .fchg-h{font-size:12.5px;color:var(--muted);background:var(--tint);padding:7px 11px;border-bottom:1px solid var(--border)}
  .fchg-h b{color:var(--pink-d)}
  .fchg-list{list-style:none;margin:0;padding:0;max-height:190px;overflow:auto}
  .fchg-list li+li{border-top:1px dashed var(--border)}
  .fchg-row{display:flex;align-items:center;gap:8px;width:100%;box-sizing:border-box;border:0;background:transparent;padding:7px 11px;font-family:inherit;font-size:13px;color:var(--ink);cursor:pointer;text-align:left}
  .fchg-row:hover{background:var(--tint)}
  .fchg-row.opening{background:var(--tint);opacity:.6}
  .fchg-n{font-weight:700;white-space:nowrap;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis}
  .fchg-d{flex:1 1 auto;min-width:0;color:var(--muted-2);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .fchg-go{flex:0 0 auto;color:var(--pink-d);font-size:12px;opacity:.55}
  /* 长期记忆列表 */
  .memrow{display:flex;align-items:center;gap:10px;padding:9px 11px;border:1px solid var(--border);border-radius:10px;margin-bottom:6px;background:var(--card)}
  .memtxt{flex:1;font-size:13px;color:var(--ink);line-height:1.55;word-break:break-word}
  .memdel{border:0;background:transparent;color:var(--pink-d);font-size:12px;cursor:pointer;padding:2px 6px;flex:0 0 auto}
  .memdel:hover{text-decoration:underline}
  /* position:relative 给 #modelPop 当锚(绝对定位行下方右对齐);不挤 128px 滑杆:chip 用 margin-left:auto 顶到行尾 */
  #thinkrow{position:relative;display:flex;align-items:center;gap:8px;margin-top:8px;padding:0 2px}
  .thinklab{flex:0 0 auto;font-size:12.5px;color:var(--muted-2)}
  /* 思考强度滑杆:定宽收紧(不再占满整行);spec 向:全圆角胶囊轨道 + 绿→青→蓝方向渐变填充(左绿=低档,右蓝=高档);双层动效——①底流:#thinkfill 内绿青蓝循环渐变流动;②流星:#thinkbar 全轨划过的白头+拖尾,档位越高越快(均由 .flow+--flow-dur 驱动,auto/关 静止) */
  #thinkbar{position:relative;flex:0 0 128px;height:14px;display:flex;align-items:center}
  /* 胶囊轨道凹槽:比填充条上下各多 1px,auto/关(未填满)时也看得出整条 128px 轨道在哪(spec:横向全圆角胶囊轨道);input z-index:1 盖在上面,不影响拖动 */
  #thinkbar::before{content:'';position:absolute;left:0;right:0;top:2px;bottom:2px;border-radius:999px;background:var(--tint);border:1px solid var(--border)}
  /* 渐变锚定 128px 定宽(background-size 不随填充宽度伸缩):填 20% 只露出左端绿、100% 露到右端蓝,即 spec 的'左绿右蓝映射低→高';inset 1px 暗描边补轮廓(black 主题上近不可见,无副作用) */
  #thinkfill{position:absolute;left:0;top:3px;bottom:3px;width:0%;max-width:100%;border-radius:999px;background:linear-gradient(90deg,#22c55e 0%,#14b8a6 50%,#2f7bf6 100%) no-repeat;background-size:128px 100%;box-shadow:inset 0 0 0 1px rgba(0,0,0,.18);overflow:hidden}
  /* 浅色主题(pink/blue/white)绿端/青端加深为深变体:实测 spec 亮绿 #22c55e/#14b8a6 对浅色轨道底(--tint)只有 2.0-2.3:1,低于非文本 UI 的 3:1;换 #15803d/#0d9488 后三主题 3.28-4.55:1 达标,色相不变;black 主题深底上保留 spec 原色(参考图即深色主题,对比 5.84-6.38:1) */
  body:not(.theme-black) #thinkfill{background:linear-gradient(90deg,#15803d 0%,#0d9488 50%,#2f7bf6 100%) no-repeat;background-size:128px 100%}
  /* ①底流(spec 配色):px 周期(120px)四色渐变,首尾同色 → repeating 无缝衔接;绿#22c55e→青#14b8a6→蓝#2f7bf6→亮青#67e8f9 全取自 spec 调色板,半透明(.78)叠加让底下的方向渐变透出来;层左右各超出一个周期,平移恰好 120px 无缝循环;速度=流星÷2.2(--flow-dur 由 JS 设在 #thinkbar);auto/关 无 .flow,只剩静态方向渐变 */
  #thinkfill.flow::after{content:'';position:absolute;top:0;bottom:0;left:-120px;right:-120px;background:repeating-linear-gradient(90deg,rgba(34,197,94,.78) 0px,rgba(20,184,166,.78) 30px,rgba(47,123,246,.78) 60px,rgba(103,232,249,.78) 90px,rgba(34,197,94,.78) 120px);animation:wheelroll calc(var(--flow-dur,.9s)*2.2) linear infinite}
  @keyframes wheelroll{from{transform:translateX(0)}to{transform:translateX(120px)}}
  /* ②流星:#thinkmeteor 为覆盖整条轨道的裁剪层(overflow:hidden,不裁剪滑杆本身),::before=拖尾、::after=白头;默认停在轨道左端外(透明+屏外),随 .flow 兄弟选择器点亮 */
  #thinkmeteor{position:absolute;left:0;right:0;top:0;bottom:0;overflow:hidden;border-radius:999px;pointer-events:none}
  /* 拖尾为白色渐变:亮段在渐变填充条与深色背景上可读;浅色未填充轨道上流星轨迹由白头+蓝光晕承载(设计意图) */
  #thinkmeteor::before{content:'';position:absolute;left:0;top:5px;width:44px;height:4px;background:linear-gradient(90deg,rgba(255,255,255,0),rgba(255,255,255,.55));opacity:0;transform:translateX(-48px)}
  /* 白头带 var(--bg) 描边 + spec 蓝#2f7bf6 柔光晕:环在渐变填充条上形成对比边、在未填充轨道上与底色相融;蓝光晕即 spec '白色圆点带柔光'的流动态(black 主题浅填充段上白头也靠描边+光晕立得住) */
  #thinkmeteor::after{content:'';position:absolute;left:38px;top:4px;width:6px;height:6px;border-radius:50%;background:#fff;box-shadow:0 0 0 1.5px var(--bg),0 0 6px 1px #2f7bf6;opacity:0;transform:translateX(-48px)}
  #thinkfill.flow~#thinkmeteor::before,#thinkfill.flow~#thinkmeteor::after{opacity:1;animation:thinkmeteor var(--flow-dur,.9s) linear infinite}
  /* 128=轨道定宽;首尾各留屏外停留(10%+15%)做呼吸感,行程 75% */
  @keyframes thinkmeteor{0%,10%{transform:translateX(-48px)}85%,100%{transform:translateX(128px)}}
  /* black 主题:绿青蓝渐变在深底上自然清晰,底流无需覆盖;流星拖尾白色渐变叠在中亮色填充上对比不足,保留暗色拖尾变体 */
  body.theme-black #thinkmeteor::before{background:linear-gradient(90deg,rgba(0,0,0,0),rgba(0,0,0,.45))}
  @media (prefers-reduced-motion: reduce){
    #thinkfill.flow::after{animation:none}
    #thinkfill.flow~#thinkmeteor::before,#thinkfill.flow~#thinkmeteor::after{animation:none}
  }
  #thinkRange{position:relative;z-index:1;width:100%;height:14px;margin:0;-webkit-appearance:none;appearance:none;background:transparent;outline:none;cursor:pointer}
  /* thumb=spec 的白色圆点带柔光:白底+spec 蓝#2f7bf6 细环(浅色主题上白点靠环立得住)+蓝色柔光晕;深浅主题同款 */
  #thinkRange::-webkit-slider-thumb{-webkit-appearance:none;width:16px;height:16px;border-radius:50%;background:#fff;border:2px solid #2f7bf6;box-shadow:0 1px 4px var(--shadow),0 0 8px rgba(47,123,246,.45);cursor:pointer}
  #thinkRange::-moz-range-track{background:transparent}
  #thinkRange::-moz-range-thumb{width:14px;height:14px;border-radius:50%;background:#fff;border:2px solid #2f7bf6;box-shadow:0 0 8px rgba(47,123,246,.45);cursor:pointer}
  #thinkRange:active::-webkit-slider-thumb{transform:scale(1.08)}
  #thinkVal{flex:0 0 46px;text-align:right;font-size:12.5px;font-weight:700;color:var(--pink-d)}
  /* 快捷项目入口 chip(紧邻 #modelChip 左侧) */
  #projChip{flex:0 1 auto;min-width:42px;max-width:140px;margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px 10px;border:1px solid var(--border);background:var(--card);color:var(--muted-2);border-radius:999px;font-size:12px;font-weight:700;font-family:inherit;line-height:1.4;cursor:pointer}
  #projChip:hover:not(:disabled){border-color:var(--pink);color:var(--pink-d);background:var(--tint)}
  #projChip.has{color:var(--pink-d);background:var(--tint);border-color:var(--border-soft)}
  /* 快捷切换模型 chip(行尾,紧凑 ghost 风):平时显示当前模型 id,过长省略号截断(title 放全名) */
  #modelChip{flex:0 1 auto;min-width:42px;max-width:110px;margin-left:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px 11px;border:1px solid var(--border);background:var(--card);color:var(--muted-2);border-radius:999px;font-size:12px;font-weight:700;font-family:inherit;line-height:1.4;cursor:pointer}
  #modelChip:hover:not(:disabled){border-color:var(--pink);color:var(--pink-d);background:var(--tint)}
  /* 手动会诊 chip(仅专家会诊开启时显示;首轮自动会诊,之后点它让下一条消息先让专家给意见) */
  #consultChip{flex:0 0 auto;padding:3px 10px;border:1px solid var(--border);background:var(--card);color:var(--muted-2);border-radius:999px;font-size:12px;font-weight:700;font-family:inherit;line-height:1.4;cursor:pointer}
  #consultChip:hover:not(:disabled){border-color:var(--pink);color:var(--pink-d);background:var(--tint)}
  #consultChip.on{color:var(--pink-d);background:var(--tint);border-color:var(--pink)}
  #consultChip:disabled{opacity:.5;cursor:not-allowed}
  /* 模型菜单 popover:行下方右对齐,按 API 分组(组头=备注名+使用中标记),组内一行一个模型;默认各组折叠只显备注名,点组头展开该 API 的模型(手风琴),使用中的 API 默认展开 */
  #modelPop{display:none;position:absolute;top:calc(100% + 8px);right:0;z-index:60;min-width:230px;max-width:330px;max-height:320px;overflow-y:auto;background:var(--card);border:1px solid var(--border);border-radius:12px;box-shadow:0 10px 30px var(--shadow);padding:6px}
  #modelPop.open{display:block}
  .mp-g{margin:2px 0 6px}
  .mp-g.closed .mp-item{display:none}
  .mp-h{display:flex;align-items:center;gap:6px;padding:5px 8px 3px;font-size:11.5px;font-weight:700;color:var(--muted-2);cursor:pointer;border-radius:8px}
  .mp-h:hover{background:var(--tint);color:var(--pink-d)}
  .mp-arr{flex:0 0 auto;font-size:10px;color:var(--muted-2);transition:transform .15s}
  .mp-g.closed .mp-arr{transform:rotate(-90deg)}
  .mp-h .mp-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .mp-cur{flex:0 0 auto;font-size:10.5px;font-weight:700;color:var(--pink-d);background:var(--tint);border:1px solid var(--border);border-radius:999px;padding:1px 7px}
  .mp-item{display:block;width:100%;text-align:left;padding:6px 10px;border:0;background:transparent;color:var(--ink);border-radius:8px;font-size:12.5px;font-family:inherit;font-weight:400;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .mp-item:hover:not(:disabled){background:var(--tint);color:var(--pink-d)}
  .mp-item.cur{background:var(--tint);color:var(--pink-d);font-weight:700}
  .mp-item:disabled{opacity:.55;cursor:wait}
  .mp-msg{padding:8px 10px;font-size:12px;line-height:1.55;color:var(--muted-2);word-break:break-word}
  /* 错误色用 var(--pink-d):--err-ink 只在 :root 与 theme-black 定义,blue/white 主题下会回退成正文色 */
  .mp-msg.bad{color:var(--pink-d)}
  form{display:flex;gap:10px;margin-top:14px}
  textarea{flex:1;resize:none;border:2px solid var(--border-soft);border-radius:14px;padding:12px 14px;font-size:15px;font-family:inherit;outline:none;height:74px;background:var(--card);color:var(--ink)}
  textarea:focus{border-color:var(--pink)}
  button{border:0;background:var(--pink);color:var(--on-primary);border-radius:14px;padding:0 26px;font-size:15px;font-weight:700;cursor:pointer;font-family:inherit}
  button:disabled{opacity:.55;cursor:wait}
  button:hover:not(:disabled){background:var(--pink-d)}
  /* 附件:「＋」圆钮叠在输入区左下角(ghost 描边风);待发附件 chips 一行;拖拽时输入框粉虚线高亮 */
  #attachBtn{position:absolute;left:10px;bottom:8px;width:26px;height:26px;padding:0;margin:0;border:1.5px solid var(--pink);background:var(--card);color:var(--pink-d);border-radius:50%;font-size:14px;font-weight:700;line-height:1;cursor:pointer;z-index:2;display:flex;align-items:center;justify-content:center;font-family:inherit}
  #attachBtn:hover:not(:disabled){background:var(--tint)}
  /* 文字避开左下角的「＋」钮,别被它压住 */
  #attachWrap textarea{padding-left:46px;padding-bottom:26px}
  #attachWrap.drag textarea{border-color:var(--pink);border-style:dashed;background:var(--tint)}
  #attachChips{display:none;flex-wrap:wrap;gap:6px;margin-top:12px}
  #attachChips .chip{cursor:default;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .hint{color:var(--muted-2);font-size:12.5px;margin-top:8px;line-height:1.8}
  /* 上下文容量环:直径 18px,占用越高环越满,颜色随阈值变(绿→橙→红) */
  .ctxring{display:inline-flex;align-items:center;vertical-align:-4px;margin-left:1px}
  .ctxring svg{display:block;overflow:visible}
  .ctxring circle.bg{stroke:var(--border)}
  .ctxtxt{margin-left:4px;font-variant-numeric:tabular-nums;letter-spacing:.2px}
  .ctxtxt b{font-weight:800}
  .tusage{margin-top:8px;font-size:11px;color:var(--muted-2)}
  /* 工具栏与设置面板 */
  header{gap:12px}
  .tools{margin-left:auto;display:flex;gap:8px;align-items:center}
  .tools button,#importbtn{border:0;border-radius:10px;padding:7px 13px;font-size:12.5px;cursor:pointer;font-family:inherit;background:var(--head-chip);color:var(--head-ink);font-weight:700}
  .tools button:hover,#importbtn:hover{background:var(--head-chip-hover)}
  #stopbtn{background:#c0392b !important;color:#fff !important}
  #modeswitch{display:flex;background:var(--head-chip);border-radius:10px;padding:2px}
  .mbtn{background:transparent !important;color:var(--head-ink) !important;border-radius:8px !important;font-size:12px !important;padding:5px 10px !important}
  .mbtn.on{background:var(--head-on) !important;color:var(--head-on-ink) !important}
  #setpanel{display:none;width:100%;background:var(--card);border-bottom:1px solid var(--border);padding:14px 22px 18px;box-shadow:0 4px 14px var(--shadow);max-height:60vh;overflow-y:auto}
  #setpanel.open{display:block}
  .sp-tabs{display:flex;gap:6px;border-bottom:1px solid var(--border);padding-bottom:10px;position:relative}
  .sptab{border:0;background:var(--tint);color:var(--muted);border-radius:9px;padding:7px 16px;font-size:13px;font-weight:700;cursor:pointer;font-family:inherit}
  .sptab:hover{color:var(--pink-d)}
  .sptab.on{background:var(--pink);color:var(--on-primary)}
  .sp-body{padding-top:12px}
  .sp-head{font-weight:800;font-size:15px;color:var(--ink)}
  .sp-tip{font-weight:400;font-size:12px;color:var(--muted-2);margin-left:10px}
  #apilist{margin:10px 0 4px;display:flex;flex-direction:column;gap:6px}
  .apirow{display:flex;gap:10px;align-items:center;background:var(--bg);border:1px solid var(--border);border-radius:12px;padding:8px 14px;font-size:13px}
  .apirow .an{font-weight:800;min-width:90px}
  .apirow .ad{color:var(--muted-2);flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .apirow.cur{border-color:var(--pink);background:var(--tint)}
  .apirow .ctxchip{flex-shrink:0;border:1px dashed var(--border);border-radius:999px;padding:3px 9px;font-size:11.5px;color:var(--muted);cursor:pointer;white-space:nowrap;user-select:none}
  .apirow .ctxchip:hover{border-color:var(--pink);color:var(--pink-d);background:var(--card)}
  .apirow button{border:0;border-radius:8px;padding:5px 12px;font-size:12px;cursor:pointer;font-family:inherit;background:var(--pink);color:var(--on-primary);font-weight:700}
  .apirow button.del{background:#f3b0af;color:#a33}
  .apirow button:disabled{opacity:.5;cursor:default}
  .sp-form{margin-top:10px;border-top:1px dashed var(--border);padding-top:10px}
  .sp-form h4{margin:0 0 8px;font-size:13px;color:var(--ink)}
  .frow{display:flex;gap:10px;align-items:center;margin-bottom:6px}
  .frow label{width:80px;font-size:12.5px;color:var(--muted-2);flex-shrink:0}
  .frow input{flex:1;border:1.5px solid var(--border-soft);border-radius:9px;padding:8px 11px;font-size:13px;font-family:inherit;outline:none;background:var(--card);color:var(--ink)}
  .frow input:focus{border-color:var(--pink)}
  .frow2{display:flex;gap:10px;align-items:center;margin-top:4px}
  .frow2 button{border:0;background:var(--pink);color:var(--on-primary);border-radius:9px;padding:8px 18px;font-size:13px;font-weight:700;cursor:pointer;font-family:inherit}
  .frow2 button.ghost{background:var(--tint);color:var(--pink-d);border:1px solid var(--border-soft)}
  #apiMsg{font-size:12px;color:#2d7a3a}
  #apiMsg.bad{color:#c0392b}
  /* 外观(主题) */
  #themelist{display:flex;gap:12px;margin-top:12px;flex-wrap:wrap}
  .baseopt{display:flex;flex-direction:column;align-items:center;gap:8px;width:150px;padding:14px 10px 12px;border:2px solid var(--border);border-radius:14px;cursor:pointer;font-size:13px;font-weight:700;color:var(--ink);background:var(--card)}
  .baseopt:hover{border-color:var(--muted-2)}
  .baseopt.cur{border-color:var(--pink);background:var(--tint)}
  .baseopt.cur::after{content:'✓ 使用中';font-size:11px;color:var(--pink-d);font-weight:700}
  .themeopt{display:flex;flex-direction:column;align-items:center;gap:8px;width:120px;padding:14px 10px 12px;border:2px solid var(--border);border-radius:14px;cursor:pointer;font-size:13px;font-weight:700;color:var(--ink);background:var(--card)}
  .themeopt:hover{border-color:var(--muted-2)}
  .themeopt.cur{border-color:var(--pink);background:var(--tint)}
  .themeopt.cur::after{content:'✓ 使用中';font-size:11px;color:var(--pink-d);font-weight:700}
  .fontopt{display:inline-flex;align-items:center;gap:6px;padding:9px 16px;border:2px solid var(--border);border-radius:12px;cursor:pointer;font-size:15px;font-weight:700;color:var(--ink);background:var(--card)}
  .fontopt:hover{border-color:var(--muted-2)}
  .fontopt.cur{border-color:var(--pink);background:var(--tint)}
  .fontopt.cur::after{content:'✓';font-size:11px;color:var(--pink-d);font-weight:700}
  .sw{width:64px;height:34px;border-radius:9px;border:1px solid rgba(128,128,128,.35)}
  .sw-pink{background:linear-gradient(135deg,#ff9ec2,#ff7ba9)}
  .sw-blue{background:linear-gradient(135deg,#7fb0f8,#4f8ef7)}
  .sw-white{background:linear-gradient(135deg,#ffffff,#e8e9ec)}
  .sw-black{background:linear-gradient(135deg,#3a3d44,#141519)}
  /* 已有插件 / 项目弹层(独立弹窗,不放进设置面板) */
  #projectsModal{display:none;position:fixed;inset:0;z-index:205;background:rgba(0,0,0,.45);align-items:center;justify-content:center}
  #projectsModal.open{display:flex}
  .pmodal{width:min(620px,92vw);max-height:84vh;display:flex;flex-direction:column;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:20px 22px;box-shadow:0 12px 40px var(--shadow);color:var(--ink)}
  .pform{display:flex;gap:8px;margin-top:12px}
  .pform input{flex:1;min-width:0;border:1.5px solid var(--border-soft);border-radius:10px;padding:8px 11px;font-size:13px;font-family:inherit;outline:none;background:var(--card);color:var(--ink)}
  .pform input:focus{border-color:var(--pink)}
  .pform button{flex:none;border:0;border-radius:10px;padding:8px 13px;font-size:12.5px;font-weight:700;cursor:pointer;font-family:inherit}
  .pform button.ghost{background:var(--tint);color:var(--pink-d);border:1px solid var(--border-soft)}
  .pform button.pri{background:var(--pink);color:var(--on-primary)}
  .pform button:disabled{opacity:.55;cursor:wait}
  .ptip{margin-top:7px;font-size:12px;color:var(--muted-2);line-height:1.55}
  #projMsg{margin-top:6px;font-size:12.5px;line-height:1.55;min-height:18px;color:var(--ink)}
  #projMsg.bad{color:#c0392b}
  #projList{margin-top:10px;overflow-y:auto;display:flex;flex-direction:column;gap:10px;padding-right:2px}
  .pcard{border:1px solid var(--border);border-radius:12px;padding:12px 14px;background:var(--bg)}
  .pcard.missing{border-style:dashed;opacity:.85}
  .pcard-h{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .pcard-name{font-weight:800;font-size:14px;color:var(--ink)}
  .pcard-meta{font-size:12px;color:var(--muted)}
  .pcard-artifact{display:flex;align-items:baseline;gap:4px 12px;flex-wrap:wrap;margin-top:6px;font-size:13px}
  .pcard-artifact a{color:var(--ink);overflow-wrap:anywhere;text-underline-offset:3px}
  .pcard-path{margin-top:4px;font-family:Consolas,Menlo,monospace;font-size:11.5px;color:var(--muted-2);word-break:break-all}
  .pcard-warn{margin-top:6px;font-size:12px;color:var(--ink);background:var(--tint);border-left:3px solid rgba(230,126,34,.65);padding:5px 8px;border-radius:0 6px 6px 0;line-height:1.55}
  .pcard-acts{margin-top:9px;display:flex;flex-wrap:wrap;gap:6px}
  .pcard-acts button{border:1px solid var(--border-soft);background:var(--card);color:var(--ink);border-radius:8px;padding:5px 10px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit}
  .pcard-acts button:hover:not(:disabled){border-color:var(--pink);color:var(--pink-d);background:var(--tint)}
  .pcard-acts button.del{color:#a33;border-color:#f3b0af}
  .pcard-acts button.del:hover:not(:disabled){background:#fdf3f2;color:#a33;border-color:#c0392b}
  .pcard-acts button:disabled{opacity:.5;cursor:not-allowed}
  .pcard-chk{margin-top:8px;padding:8px 10px;border-radius:8px;background:var(--card);border:1px solid var(--border);font-size:12px;line-height:1.6;color:var(--ink)}
  .pcard-chk ul{margin:4px 0 0;padding-left:18px}
  .pempty{padding:18px 8px;text-align:center;font-size:13px;color:var(--muted-2);line-height:1.7}
  /* 思考过程(折叠) */
  details.think{margin:0 0 8px;border:1px solid var(--border);border-radius:10px;background:var(--card)}
  details.think summary{cursor:pointer;padding:7px 12px;font-size:12.5px;font-weight:700;color:var(--muted);user-select:none;list-style:none}
  details.think summary::before{content:'▸ ';}
  details.think[open] summary::before{content:'▾ ';}
  details.think.live summary{color:var(--pink-d)}
  details.think .tbody{white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7;color:var(--muted);max-height:260px;overflow-y:auto;padding:2px 12px 10px 12px}
  .sp-close{position:absolute;right:0;top:4px;border:0;background:none;color:var(--muted-2);font-size:12px;cursor:pointer}
  /* 更新进度条:测速/不确定阶段用流动动画(margin 滑动,width 固定 40%) */
  @keyframes updInd{0%{margin-left:-40%}100%{margin-left:100%}}
  /* 试运行沙箱面板(一期):状态色(绿 #2d7a3a / 橙 #e67e22 / 红 #c0392b,以及同为红、橙的 --err-ink / --err-bg / --err-border)
     只给图标、竖线、进度条:文字一律用 --ink,底色和描边也不用状态色。
     理由有两条:状态色当文字压在四套主题上都到不了正文要的对比度;--err-ink 本身就是红的(默认 #5a1f1c,暗夜黑 #f2b8b5),
     淡红底、淡橙底、浅色描边在截图上一量就是红、橙 —— 「状态色只出现在图标、竖线、进度条上」那条核对过不了,
     所以以前给「没过」的状态字、错误卡标题用的 --err-ink 和卡片的淡色底、描边都撤了。--muted / --muted-2 / --pink-d
     当文字也不行:按 WCAG 的公式算过,樱花粉与天空蓝两套下 --muted 只有 3.5~3.8,--muted-2 在哪套下都不到 4.5,
     --pink-d 在樱花粉下 3.3~3.7(正文要 4.5)。所以面板里的文字不分主次都用 --ink,次要信息靠字号和字重区分;
     图标(不是文字)可以用 --muted(四套下都不低于 3.4,过得了图形要的 3.0) */
  .sb-note{margin-top:10px;font-size:12.5px;line-height:1.7;border-left:3px solid rgba(230,126,34,.6);padding:8px 10px;background:var(--tint);border-radius:0 8px 8px 0;color:var(--ink)}
  .sb-note.plain{border-left-color:var(--border-soft)}
  .sb-note div+div{margin-top:6px}
  .sb-cmd{margin:6px 0;padding:8px 10px;background:var(--card);border:1px solid var(--border);border-radius:8px;font-family:Consolas,Menlo,monospace;font-size:12px;color:var(--ink);white-space:pre-wrap;word-break:break-all;user-select:all}
  .sb-copy{margin-left:8px;border:1px solid var(--border-soft);background:var(--tint);color:var(--ink);border-radius:8px;padding:3px 10px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit}
  .sb-form{margin-top:10px;border-top:1px dashed var(--border);padding-top:10px}
  .sb-form select{flex:1;min-width:0;border:1.5px solid var(--border-soft);border-radius:9px;padding:8px 11px;font-size:13px;font-family:inherit;outline:none;background:var(--card);color:var(--ink)}
  .sb-form select:disabled{opacity:.55}
  .sb-form .frow input:disabled{opacity:.55}
  /* 二期·参数预设:三个按钮灰着的样子。下拉、名字框灰着用上面两条;文字照旧是正文色,不加状态色 */
  #sbPresetApply:disabled,#sbPresetDel:disabled,#sbPresetSave:disabled{opacity:.55;cursor:not-allowed}
  textarea.sb-args{height:92px;resize:vertical;font-family:Consolas,Menlo,monospace;font-size:13px}
  textarea.sb-args:disabled{opacity:.55}
  .sb-err{margin:0 0 6px 90px;font-size:12.5px;line-height:1.7;color:var(--ink)}
  .sb-info{margin:0 0 6px 90px;font-size:12.5px;line-height:1.7;color:var(--ink);word-break:break-all}
  .sb-info .warn{color:var(--ink)}
  .sb-msg{font-size:12px;color:var(--ink)}
  .sb-sec{margin-top:14px;font-size:13.5px;font-weight:800;color:var(--ink)}
  .sb-pos{margin-left:10px;font-weight:400;font-size:12.5px;color:var(--ink)}
  .sb-preps{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;font-size:12.5px}
  .sb-prep{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--border);border-radius:999px;padding:3px 10px;color:var(--ink)}
  .sb-prep .sb-i-ok{color:#2d7a3a}.sb-prep .sb-i-warn{color:#e67e22}.sb-prep .sb-i-err{color:#c0392b}
  .sb-yes{display:inline-flex;align-items:center;gap:5px;margin-top:8px;border:1px dashed var(--border-soft);border-radius:8px;padding:3px 10px;font-size:12.5px;color:var(--ink)}
  .sb-yes .sb-i-warn{color:#e67e22}
  .sb-bar{margin-top:8px;height:8px;background:var(--tint);border:1px solid var(--border);border-radius:999px;overflow:hidden}
  .sb-bar i{display:block;height:100%;width:0;background:var(--pink);transition:width .3s}
  .sb-steps{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px;margin-top:8px}
  .sb-step{min-width:0;border:1px solid var(--border);border-radius:9px;background:var(--card);overflow:hidden}
  .sb-step.miss{border-style:dashed}
  .sb-step.confirm{border-left:3px solid #e67e22}
  .sb-step-h{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;border:0;background:transparent;padding:7px 9px;text-align:left;font-family:inherit;cursor:pointer;color:inherit}
  .sb-step-i{font-size:14px;font-weight:700;line-height:1.2}
  .sb-step-n{font-size:12px;font-weight:700;color:var(--ink);word-break:break-all}
  .sb-step-s{font-size:11.5px;color:var(--ink);word-break:break-all}
  .sb-st-pending .sb-step-i{color:var(--muted)}.sb-st-pending .sb-step-s{color:var(--ink)}
  .sb-st-running .sb-step-i{color:var(--pink-d)}.sb-st-running .sb-step-s{color:var(--ink)}
  .sb-st-running .sb-step-i{animation:sbBlink 1.2s infinite}
  @keyframes sbBlink{0%,100%{opacity:.25}50%{opacity:1}}
  .sb-st-passed .sb-step-i{color:#2d7a3a}.sb-st-passed .sb-step-s{color:var(--ink)}
  .sb-st-passed_with_notes .sb-step-i{color:#e67e22}.sb-st-passed_with_notes .sb-step-s{color:var(--ink)}
  .sb-st-confirm .sb-step-i{color:#e67e22}.sb-st-confirm .sb-step-s{color:var(--ink)}
  .sb-st-failed .sb-step-i{color:var(--err-ink,#5a1f1c)}.sb-st-failed .sb-step-s{color:var(--ink)}
  .sb-st-skipped .sb-step-i{color:var(--muted)}.sb-st-skipped .sb-step-s{color:var(--ink)}
  .sb-st-missing .sb-step-i,.sb-st-mismatch .sb-step-i,.sb-st-unknown .sb-step-i{color:var(--muted)}
  .sb-st-missing .sb-step-s,.sb-st-mismatch .sb-step-s,.sb-st-unknown .sb-step-s{color:var(--ink)}
  .sb-st-interrupted .sb-step-i{color:var(--muted)}.sb-st-interrupted .sb-step-s{color:var(--ink)}
  .sb-step-b{margin-top:6px;border-top:1px dashed var(--border);padding:7px 9px;font-size:12px;line-height:1.7;color:var(--ink);word-break:break-all}
  .sb-step-b b{color:var(--ink);font-weight:400}
  .sb-link{border:0;background:transparent;color:var(--ink);font-size:12px;cursor:pointer;padding:0;font-family:inherit;text-decoration:underline}
  .sb-card-s .sb-link{margin-left:8px}
  .sb-card{margin-top:12px;border:1px solid var(--border);border-radius:12px;padding:12px 14px;background:var(--card);border-left-width:3px}
  .sb-card-t{font-size:14px;font-weight:800;color:var(--ink);line-height:1.6;word-break:break-word}
  .sb-card-t .sb-i-ok{color:#2d7a3a}.sb-card-t .sb-i-warn{color:#e67e22}.sb-card-t .sb-i-err{color:#c0392b}
  .sb-card-ok{border-left-color:#2d7a3a}
  .sb-card-err{border-left-color:#c0392b}
  .sb-card-warn{border-left-color:rgba(230,126,34,.6)}
  .sb-card-tint{background:var(--tint)}
  .sb-card-dashed{background:var(--tint);border-style:dashed}
  .sb-card-s{margin-top:5px;font-size:12.5px;color:var(--ink);line-height:1.7;word-break:break-word}
  .sb-card-s.ink{color:var(--ink)}
  .sb-h{margin-top:10px;font-size:12.5px;font-weight:800;color:var(--ink)}
  .sb-h-inline{font-weight:700}
  .sb-facts{margin-top:4px;font-size:12.5px;line-height:1.7}
  .sb-facts div{display:flex;gap:8px}
  .sb-facts .sb-k{flex:0 0 300px;color:var(--ink);word-break:break-all}
  .sb-facts .sb-v{flex:1;min-width:0;color:var(--ink);word-break:break-all}
  .sb-acts{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px}
  .sb-acts button,.sb-risk .sb-acts button{border:0;background:var(--pink);color:var(--on-primary);border-radius:9px;padding:8px 18px;font-size:13px;font-weight:700;cursor:pointer;font-family:inherit}
  .sb-acts button.ghost{background:var(--tint);color:var(--ink);border:1px solid var(--border-soft)}
  .sb-risk{margin-top:8px;display:flex;flex-direction:column;gap:8px}
  .sb-risk label{display:flex;align-items:flex-start;gap:8px;font-size:13px;font-weight:700;color:var(--ink);cursor:pointer}
  .sb-risk input{width:17px;height:17px;margin-top:2px;flex:none;accent-color:var(--pink)}
  .sb-risk p{margin:0 0 0 25px;font-size:12.5px;line-height:1.7;color:var(--ink);word-break:break-word}
  .sb-line{margin:4px 0;border:1px dashed var(--border-soft);border-radius:8px;background:var(--card)}
  .sb-line>summary{cursor:pointer;padding:5px 10px;font-size:12px;font-weight:700;color:var(--ink);user-select:none;list-style:none;word-break:break-all}
  .sb-line>summary::before{content:'▸ '}
  .sb-line[open]>summary::before{content:'▾ '}
  .sb-line.rej>summary{font-weight:400;color:var(--ink)}
  .sb-line details{margin:0 10px 8px}
  .sb-line details summary{cursor:pointer;font-size:12px;color:var(--ink)}
  .sb-line>pre{margin:0 10px 8px}
  .sb-line pre{margin:4px 0 0;white-space:pre-wrap;word-break:break-all;font-family:Consolas,Menlo,monospace;font-size:11.5px;line-height:1.6;color:var(--ink);max-height:320px;overflow:auto;background:var(--tint);border:1px solid var(--border);border-radius:8px;padding:8px 10px}
  /* 四个折叠面板的标题是 details.think(上面那套给所有折叠块用的样式把字设成 --muted),这里单独提成 --ink */
  #sbRaw>summary,#sbErr>summary,#sbHistory>summary,#sbService>summary{color:var(--ink)}
  /* 二期·运行历史:内容区不用 .tbody(它限高 260 像素,会把列表塞进一个滚动框),只留和标题对齐的内边距;
     每条记录复用原始事件流的小折叠块(.sb-line),点开的字段清单(.sb-hist 里)离折叠块的边一点距离 */
  #sbHistoryBody{padding:2px 12px 10px}
  .sb-hist{margin:0 10px 8px}
  /* 二期·两次对比:历史里每条记录的摘要行最前面的勾选框「用来对比」。文字照摘要行用正文色;勾选框和这四个字不跟着摘要行断行
     (摘要行是 word-break:break-all,会把「用来对比」拆到两行)。对比表用的是公共件的表格和「变了」标记,只多一条:
     标了「变了」的那一格,标记和后面的值之间留一点距离 */
  .sb-pick{margin-right:8px;white-space:nowrap;color:var(--ink);cursor:pointer}
  .sb-pick input{margin:0 5px 0 0;vertical-align:-2px;accent-color:var(--pink)}
  .sb-tbl td.sb-chg-cell .sb-chg{margin-right:6px}
  /* 二期公共件:预览框(.sb-preview,复现包、「让 AI 帮我修」的正文先在这儿看一眼)、表格(.sb-tbl)、状态药丸(.sb-pill)、「变了」标记(.sb-chg)。
     文字一律 --ink;状态色(绿 #2d7a3a / 橙 #e67e22 / 红 #c0392b,和上面准备动作标签用的是同一组)只落在药丸和「变了」标记的图标 span 上 */
  .sb-preview{margin-top:12px;border:1px solid var(--border);border-radius:12px;padding:12px 14px;background:var(--card)}
  .sb-preview-t{font-size:14px;font-weight:800;color:var(--ink)}
  .sb-preview pre{margin:8px 0 0;white-space:pre-wrap;word-break:break-all;font-family:Consolas,Menlo,monospace;font-size:12px;line-height:1.6;color:var(--ink);max-height:420px;overflow:auto;background:var(--tint);border:1px solid var(--border);border-radius:8px;padding:8px 10px}
  .sb-preview label{display:flex;align-items:flex-start;gap:8px;font-size:13px;color:var(--ink);cursor:pointer;margin-top:8px}
  .sb-preview input[type=checkbox]{width:17px;height:17px;margin-top:2px;flex:none;accent-color:var(--pink)}
  .sb-tbl{width:100%;border-collapse:collapse;font-size:12.5px;margin-top:6px}
  .sb-tbl th,.sb-tbl td{border:1px solid var(--border);padding:5px 8px;text-align:left;vertical-align:top;word-break:break-all;color:var(--ink)}
  .sb-tbl th{font-weight:800}
  .sb-pill{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--border);border-radius:999px;padding:2px 10px;color:var(--ink);font-size:12.5px}
  .sb-pill.dashed{border-style:dashed}
  .sb-pill .sb-i-ok{color:#2d7a3a}.sb-pill .sb-i-warn{color:#e67e22}.sb-pill .sb-i-err{color:#c0392b}
  .sb-chg{display:inline-flex;align-items:center;gap:4px;border:1px dashed var(--border-soft);border-radius:8px;padding:1px 8px;font-weight:800;color:var(--ink)}
  .sb-chg .sb-i-warn{color:#e67e22}
  .sb-foot{margin-top:14px;border-top:1px dashed var(--border);padding-top:10px;font-size:12px;line-height:1.8;color:var(--ink);word-break:break-word}
  @media (prefers-reduced-motion: reduce){.sb-st-running .sb-step-i{animation:none}}
</style></head>
<body>
<script>try{var wbT=localStorage.getItem('wb_theme');if(wbT==='blue'||wbT==='white'||wbT==='black')document.body.classList.add('theme-'+wbT)}catch(e){}</script>
<header><span class="logo">🐱</span><div><h1>N.E.K.O. 插件工坊</h1><small>说一句话,哈基米帮你做好插件</small></div>
  <div class="tools">
    <div id="modeswitch" title="直接做=哈基米立刻生成插件;先出方案=只给思路和计划,不动手">
      <button type="button" id="modeBuild" class="mbtn on">🛠 直接做</button>
      <button type="button" id="modePlan" class="mbtn">📋 先出方案</button>
    </div>
    <button type="button" id="stopbtn" style="display:none;background:#e2517f" title="立即停下:已完成的部分会保留在会话里">⏹ 停止</button>
    <button type="button" id="exportbtn" title="导出当前对话为 Markdown">📤 导出</button>
    <label for="importfile" id="importbtn" title="导入 Markdown,自动新建会话">📥 导入</label>
    <input type="file" id="importfile" accept=".md,.markdown,.txt" style="display:none">
    <button type="button" id="helpbtn" title="使用帮助">❓</button>
    <button type="button" id="setbtn" title="设置:API 服务与外观主题">⚙ 设置</button>
  </div>
</header>
<div id="setpanel">
  <div class="sp-tabs">
    <button type="button" class="sptab on" data-tab="api">🔌 API</button>
    <button type="button" class="sptab" data-tab="look">🎨 外观</button>
    <button type="button" class="sptab" data-tab="base">🧩 底座</button>
    <button type="button" class="sptab" data-tab="run">🔁 重试</button>
    <button type="button" class="sptab" data-tab="mem">🧠 记忆</button>
    <button type="button" class="sptab" data-tab="expert">👥 专家会诊</button>
    <button type="button" class="sptab" data-tab="update">⬆️ 更新</button>
    <button type="button" class="sptab" data-tab="sandbox">🐾 试运行沙箱</button>
    <button type="button" id="setclose" class="sp-close">收起 ▴</button>
  </div>
  <div class="sp-body" id="tab-api">
    <div class="sp-head">API 配置 <span class="sp-tip">可添加多套,点击「启用」切换;密钥只显示尾 4 位</span></div>
    <div id="apilist"></div>
    <div class="sp-form">
      <h4>添加新 API</h4>
      <div class="sp-tip" style="margin:0 0 6px">💡 点一下自动填好服务地址(密钥和模型名称去官网查):</div>
      <div id="apiPresets" style="display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px"></div>
      <div class="frow"><label>接口类型</label><select id="apiProto">
        <option value="openai">OpenAI 兼容(通用)</option>
        <option value="anthropic">Anthropic / Claude</option>
        <option value="google">Google Gemini</option>
        <option value="openrouter">OpenRouter</option>
        <option value="groq">Groq</option>
        <option value="mistral">Mistral</option>
        <option value="xai">xAI (Grok)</option>
        <option value="openai_official">OpenAI 官方</option>
      </select></div>
      <div class="frow"><label>备注名</label><input id="apiName" placeholder="例如:主力号 / 备用号"></div>
      <div class="frow"><label>Base URL</label><input id="apiURL" placeholder="https://…/v1" title="服务商的接口地址;OpenAI 官方 / OpenRouter / Groq / Mistral / xAI / Anthropic / Gemini 这些官方协议留空自动用官方端点(探测/测试也生效),用代理/中转才需要填"></div>
      <div class="frow"><label>API Key *</label><input id="apiKey" type="password" placeholder="粘贴密钥"></div>
      <details style="margin:0 0 8px"><summary style="cursor:pointer;color:var(--muted-2);font-size:12.5px">这是什么?怎么获得 API Key?</summary>
        <div class="sp-tip" style="margin-top:6px">API Key 是模型服务商发给你的「进门钥匙」,一串以 sk- 开头的字符。获得步骤:① 注册服务商账号(点上面的常用服务商可自动填服务地址)→ ② 完成实名认证,充值或使用免费额度 → ③ 到控制台的「API Key / 密钥管理」页面创建一个 → ④ 复制粘贴到上面的输入框。密钥只保存在本机的 runtime 文件夹里,不会上传。</div>
      </details>
      <div class="frow"><label>模型名称 *</label><span style="display:flex;gap:8px;flex:1"><input id="apiModel" placeholder="填模型名,点「＋ 添加」可加多个;或点「探测」自动获取"><button type="button" id="apiProbeBtn" class="ghost" style="white-space:nowrap;flex-shrink:0">🔍 探测可用模型</button><button type="button" id="apiModelAdd" style="border:1px solid var(--border-soft);background:var(--tint);color:var(--pink-d);border-radius:9px;padding:8px 12px;font-size:12.5px;font-weight:700;cursor:pointer;font-family:inherit;flex-shrink:0">＋ 添加</button></span></div>
      <div class="frow" id="apiModelSelRow" style="display:none"><label></label><select id="apiModelSelect" style="flex:1"></select></div>
      <div class="frow" style="align-items:flex-start"><label style="padding-top:6px">已加模型</label><div id="apiModelList" style="display:flex;flex-wrap:wrap;gap:6px;flex:1;min-height:24px"></div></div>
      <div class="frow"><label>上下文窗口</label><input id="apiCtx" type="number" min="1" step="1" placeholder="留空 = 跟随全局;填 K 数,如 128" title="上下文窗口=AI 一次能记住的对话长度,单位 K tokens(千字);不确定就留空用默认"></div>
      <div class="frow2">
        <button type="button" id="apiSave">保存并启用</button>
        <button type="button" id="apiSaveOnly" class="ghost">仅保存</button>
        <button type="button" id="apiTest" class="ghost">🔌 测试连接</button>
        <button type="button" id="apiCancelEdit" class="ghost" style="display:none">取消编辑</button>
        <span id="apiMsg"></span>
      </div>
    </div>
  </div>
  <div class="sp-body" id="tab-base" style="display:none">
    <div class="sp-head">Agent 底座 <span class="sp-tip">决定「谁来干活」;切换后从下一个任务开始生效,不用重启,也不影响已有会话</span></div>
    <div id="baselist" style="display:flex;gap:12px;margin-top:12px;flex-wrap:wrap">
      <div class="baseopt" data-m="opencode"><span style="font-size:22px">🐱</span>OpenCode(内置)</div>
      <div class="baseopt" data-m="zcode" id="baseZcode"><span style="font-size:22px">⚡</span><span id="baseZcodeLabel">ZCode(外部 CLI)</span></div>
    </div>
    <div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <label style="font-size:12.5px;color:var(--muted-2)">N.E.K.O 安装路径
        <input id="nekoRepo" placeholder="留空 = 自动探测;装在工坊旁边会自动识别" title="N.E.K.O 主程序安装目录(留空=自动探测);装在工坊旁边会自动识别" style="width:320px;margin-left:6px;padding:6px 8px;border-radius:8px;border:1px solid var(--border);background:var(--tint);color:var(--ink);font-size:12.5px">
      </label>
    </div>
    <div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      <label style="font-size:12.5px;color:var(--muted-2)">zcode 命令
        <input id="zcodeCmd" placeholder="留空 = PATH 里的 zcode;也可填绝对路径" style="width:320px;margin-left:6px;padding:6px 8px;border-radius:8px;border:1px solid var(--border);background:var(--tint);color:var(--ink);font-size:12.5px">
      </label>
      <button type="button" id="baseSave" style="border:0;background:var(--pink);color:var(--on-primary);border-radius:8px;padding:6px 14px;font-size:12.5px;font-weight:700;cursor:pointer">保存</button>
      <span id="baseMsg" style="font-size:12px;color:var(--muted)"></span>
    </div>
    <div id="baseStatus" style="margin-top:8px;font-size:12px;color:var(--muted-2);line-height:1.7"></div>
    <div id="gateNote" style="margin-top:10px;font-size:12px;line-height:1.7;border-left:3px solid rgba(230,126,34,.6);padding:8px 10px;background:rgba(230,126,34,.07);border-radius:0 8px 8px 0"></div>
  </div>
  <div class="sp-body" id="tab-run" style="display:none">
    <div class="sp-head">超时与重试 <span class="sp-tip">保存后从下一个任务开始生效;任务总超时是整轮上限,无响应超时是连续多久没收到输出就判卡死</span></div>
    <div>
      <div style="font-size:13.5px;color:var(--ink)"><b>运行参数</b> <span style="color:var(--muted-2);font-size:12px">(超时与自动重试)</span></div>
      <div style="margin-top:10px;display:grid;grid-template-columns:1fr 1fr;gap:10px 14px">
        <label style="font-size:12.5px;color:var(--muted-2)">任务总超时(秒)
          <input id="timeoutSec" type="number" min="60" max="7200" step="10" style="margin-top:4px;width:100%;padding:6px 8px;border-radius:8px;border:1px solid var(--border);background:var(--tint);color:var(--ink);font-size:12.5px">
        </label>
        <label style="font-size:12.5px;color:var(--muted-2)">无响应超时(秒)
          <input id="stallTimeoutSec" type="number" min="30" max="1800" step="10" style="margin-top:4px;width:100%;padding:6px 8px;border-radius:8px;border:1px solid var(--border);background:var(--tint);color:var(--ink);font-size:12.5px">
        </label>
        <label style="font-size:12.5px;color:var(--muted-2)">自动重试次数
          <input id="retryMax" type="number" min="0" max="5" step="1" style="margin-top:4px;width:100%;padding:6px 8px;border-radius:8px;border:1px solid var(--border);background:var(--tint);color:var(--ink);font-size:12.5px">
        </label>
        <label style="font-size:12.5px;color:var(--muted-2)">首次重试间隔(秒)
          <input id="retryDelaySec" type="number" min="1" max="60" step="1" style="margin-top:4px;width:100%;padding:6px 8px;border-radius:8px;border:1px solid var(--border);background:var(--tint);color:var(--ink);font-size:12.5px">
        </label>
      </div>
      <div style="margin-top:10px;display:flex;gap:8px;align-items:center">
        <button type="button" id="tuneSave" style="border:0;background:var(--pink);color:var(--on-primary);border-radius:8px;padding:6px 14px;font-size:12.5px;font-weight:700;cursor:pointer">保存</button>
        <button type="button" id="tuneReset" style="border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:8px;padding:6px 12px;font-size:12.5px;cursor:pointer">恢复默认</button>
        <span id="tuneMsg" style="font-size:12px;color:var(--muted)"></span>
      </div>
      <div style="margin-top:8px;color:var(--muted-2);font-size:11.5px">默认 1500 / 360 / 2 次 / 3 秒。任务总超时是整轮上限;无响应超时是"连续多久没收到任何输出就判卡死",必须小于总超时。重试只在本轮还没有任何产出时发生(间隔 3s、6s、12s…翻倍,上限 30s)。</div>
    </div>
  </div>
  <div class="sp-body" id="tab-mem" style="display:none">
    <div class="sp-head">长期记忆 <span class="sp-tip">记住你的个性化设计偏好,新开对话也照做;存在 runtime,升级安装包不丢</span></div>
    <label style="display:flex;align-items:center;gap:10px;cursor:pointer;font-size:13.5px;color:var(--ink)">
      <input type="checkbox" id="memOn" style="width:17px;height:17px;accent-color:var(--pink)">
      <span>启用记忆 <span style="color:var(--muted-2);font-size:12px">(关掉只是不再注入,记录仍保留)</span></span>
    </label>
    <div style="margin-top:12px;display:flex;gap:8px;align-items:stretch">
      <input id="memInput" maxlength="500" placeholder="例如:配色统一用低饱和莫兰迪色;插件名优先用中文;默认带设置面板" style="flex:1;padding:8px 10px;border-radius:10px;border:1px solid var(--border);background:var(--tint);color:var(--ink);font-size:13px">
      <button type="button" id="memAdd" style="border:0;background:var(--pink);color:var(--on-primary);border-radius:10px;padding:0 18px;font-size:13px;font-weight:700;cursor:pointer">添加</button>
    </div>
    <div id="memList" style="margin-top:12px"></div>
    <div style="margin-top:8px;color:var(--muted-2);font-size:11.5px">最多 30 条、单条 500 字;每轮任务都会带上,和本轮需求冲突时以本轮需求为准</div>
  </div>
  <div class="sp-body" id="tab-look" style="display:none">
    <div class="sp-head">外观 <span class="sp-tip">选择工坊的主题配色,立即生效并自动记住</span></div>
    <div id="themelist">
      <div class="themeopt cur" data-t="pink"><span class="sw sw-pink"></span>樱花粉</div>
      <div class="themeopt" data-t="blue"><span class="sw sw-blue"></span>天空蓝</div>
      <div class="themeopt" data-t="white"><span class="sw sw-white"></span>纯净白</div>
      <div class="themeopt" data-t="black"><span class="sw sw-black"></span>暗夜黑</div>
    </div>
    <div style="margin-top:16px;border-top:1px dashed var(--border);padding-top:12px">
      <div style="font-size:13.5px;color:var(--ink)"><b>界面字体</b> <span style="color:var(--muted-2);font-size:12px">(点了立即生效;系统没装这个名字会自动落到相近的中文字体)</span></div>
      <div id="fontlist" style="margin-top:10px;display:flex;flex-wrap:wrap;gap:8px">
        <div class="fontopt cur" data-f="default">默认</div>
        <div class="fontopt" data-f="nailao" style="font-family:'奶酪体','幼圆',YouYuan,'Microsoft YaHei',sans-serif">奶酪体</div>
        <div class="fontopt" data-f="cute" style="font-family:'可爱体','幼圆',YouYuan,'Comic Sans MS',sans-serif">可爱体</div>
        <div class="fontopt" data-f="hengshui" style="font-family:'衡水体','楷体',KaiTi,STKaiti,serif">衡水体</div>
        <div class="fontopt" data-f="song" style="font-family:'宋体',SimSun,serif">宋体</div>
      </div>
      <div style="margin-top:14px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <span style="font-size:13px;color:var(--ink)"><b>字号</b></span>
        <input id="fontSize" type="range" min="85" max="130" step="5" value="100" style="width:220px;accent-color:var(--pink)">
        <span id="fontSizeVal" style="font-size:12.5px;color:var(--muted-2);min-width:52px">100%</span>
        <button type="button" id="fontSizeReset" style="border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer">恢复 100%</button>
      </div>
      <div style="margin-top:6px;color:var(--muted-2);font-size:11.5px">字号是整体缩放(85% ~ 130%),按钮和间距一起变;系统里没装"奶酪体/可爱体/衡水体"时会用幼圆、楷体这些相近字体顶上</div>
    </div>
    <div style="margin-top:16px;border-top:1px dashed var(--border);padding-top:12px">
      <label style="display:flex;align-items:center;gap:10px;cursor:pointer;font-size:13.5px;color:var(--ink)">
        <input type="checkbox" id="strictToggle" style="width:17px;height:17px;accent-color:var(--pink)">
        <span><b>严格校验</b> <span style="color:var(--muted-2);font-size:12px">(warning 也算失败,必须修到零警告才打包)</span></span>
      </label>
    </div>
    <div style="margin-top:16px;border-top:1px dashed var(--border);padding-top:12px">
      <div style="font-size:13.5px;color:var(--ink)"><b>默认上下文容量</b> <span style="color:var(--muted-2);font-size:12px">(没单独设置的 API 都用这个;容量环的满格刻度)</span></div>
      <div style="margin-top:8px;display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <button type="button" class="ctxpreset" data-ctx="32000" style="border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:8px;padding:5px 12px;font-size:12.5px;cursor:pointer">32K</button>
        <button type="button" class="ctxpreset" data-ctx="128000" style="border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:8px;padding:5px 12px;font-size:12.5px;cursor:pointer">128K</button>
        <button type="button" class="ctxpreset" data-ctx="200000" style="border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:8px;padding:5px 12px;font-size:12.5px;cursor:pointer">200K</button>
        <button type="button" class="ctxpreset" data-ctx="1000000" style="border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:8px;padding:5px 12px;font-size:12.5px;cursor:pointer">1M</button>
        <input id="ctxInput" type="number" min="1" step="1" style="width:92px;padding:5px 8px;border-radius:8px;border:1px solid var(--border);background:var(--tint);color:var(--ink);font-size:12.5px" placeholder="自定义 K">
        <button type="button" id="ctxSave" style="border:0;background:var(--pink);color:var(--on-primary);border-radius:8px;padding:6px 14px;font-size:12.5px;font-weight:700;cursor:pointer">保存</button>
      </div>
      <div style="margin-top:6px;color:var(--muted-2);font-size:11.5px">填 K 数(128 = 128K tokens),改完即生效;占用为估算值(最近一轮输入+输出)</div>
    </div>
  </div>
  <div class="sp-body" id="tab-expert" style="display:none">
    <div class="sp-head">专家会诊 <span class="sp-tip">开启后首轮任务自动让最多 5 位专家并行会诊(聊天区实时显示谁在干活),之后可在输入区点「🧠 手动会诊」按需触发;意见由主 Agent 汇总后交付;成员卡片可逐个开关</span></div>
    <div style="margin-top:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      <button type="button" id="expertToggle" style="border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:8px;padding:6px 14px;font-size:12.5px;font-weight:700;cursor:pointer">加载中…</button>
      <span id="expertMsg" style="font-size:12px;color:var(--muted)"></span>
    </div>
    <div id="expertList" style="margin-top:14px"></div>
    <div style="margin-top:14px;color:var(--muted-2);font-size:11.5px">专家包来自本机 experts/ 目录;只改变回答的工作方式与严谨度,工坊的交付规则(验收、全中文、verify 全绿)不变。开启后从下一个任务开始生效。</div>
  </div>
  <div class="sp-body" id="tab-update" style="display:none">
    <div class="sp-head">版本更新 <span class="sp-tip">${process.platform === "win32" ? "检查与下载自动选更快的通道(GitHub / 码云镜像)" : "只检查是否有新版本;Linux 版已暂停更新,不下载、不安装"}</span></div>
    <div style="margin-top:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      <span style="font-size:13px;color:var(--ink)">当前版本 <b id="updCur">-</b></span>
      <span style="font-size:13px;color:var(--ink)">最新版本 <b id="updLatest">未检查</b><span id="updLatestAt" style="font-size:11.5px;color:var(--muted-2);margin-left:6px"></span></span>
      <button type="button" id="updCheck" style="border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:8px;padding:6px 14px;font-size:12.5px;font-weight:700;cursor:pointer">检查更新</button>
      <span id="updMsg" style="font-size:12px;color:var(--muted)"></span>
    </div>
    <div id="updBox" style="display:none;margin-top:14px">
      <div style="display:flex;justify-content:space-between;font-size:12.5px;color:var(--muted-2)">
        <span id="updPhase">准备中…</span><span id="updPct"></span>
      </div>
      <div style="margin-top:6px;height:10px;background:var(--tint);border:1px solid var(--border);border-radius:999px;overflow:hidden">
        <div id="updBar" style="height:100%;width:0;background:var(--pink);transition:width .2s"></div>
      </div>
      <div id="updDetail" style="margin-top:6px;font-size:11.5px;color:var(--muted-2)"></div>
      <button type="button" id="updCancelBox" style="display:none;margin-top:8px;border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:8px;padding:5px 12px;font-size:12px;font-weight:700;cursor:pointer">✕ 取消下载</button>
    </div>
    <div style="margin-top:14px;color:var(--muted-2);font-size:11.5px">${process.platform === "win32" ? "下载完成后工坊会退出,安装器接管并自动重新启动;安装完成后临时文件自动删除。更新不会动 runtime/(密钥、会话、记忆)与 workspace/(插件项目)。" : "Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。runtime/(密钥、会话、记忆)与 workspace/(插件项目)都不要删。"}</div>
  </div>
  <!-- 试运行沙箱(一期):固定骨架;所有动态内容都由本页脚本用纯文本接口生成,不拼 HTML -->
  <div class="sp-body" id="tab-sandbox" style="display:none">
    <div class="sp-head">试运行沙箱 <span class="sp-tip">在独立的小环境里真的调用一次插件入口,看它跑不跑得通;用的是另一套端口和数据目录,和平时的 N.E.K.O 分开</span></div>
    <div id="sbGate" style="display:none"></div>
    <!-- 二期·一键安装部署:未准备或只差运行环境时的一键入口、进行中的分步进度与结束后的结果卡。动态内容由本页脚本用纯文本接口画,不拼 HTML -->
    <div id="sbSetup" style="display:none"></div>
    <div class="sb-form" id="sbForm">
      <div class="frow"><label>插件</label><select id="sbPlugin"></select></div>
      <div class="sb-info" id="sbPluginInfo"></div>
      <div class="frow"><label>入口</label><select id="sbEntry"></select></div>
      <div class="frow" id="sbEntryManualRow" style="display:none"><label>手动填写</label><input id="sbEntryManual" placeholder="入口 id,比如 demo.echo" spellcheck="false"></div>
      <div class="sb-err" id="sbEntryErr" style="display:none"></div>
      <div class="sb-info" id="sbEntryInfo"></div>
      <div class="frow" style="align-items:flex-start"><label>入口参数</label><textarea id="sbArgs" class="sb-args" placeholder='{"text": "你好"}' spellcheck="false"></textarea></div>
      <div class="sb-err" id="sbArgsErr" style="display:none"></div>
      <!-- 二期·参数预设:按「插件 + 入口」存几套参数。下拉、三个按钮、名字框,下面一行常驻提醒(预设连参数值一起明文存在工坊文件夹里)。
           由本页脚本用纯文本接口画,不拼 HTML -->
      <div class="frow"><label>参数预设</label><select id="sbPreset"></select><button type="button" id="sbPresetApply" class="sb-copy">填入参数框</button><button type="button" id="sbPresetDel" class="sb-copy">删除</button></div>
      <div class="frow"><label>预设名字</label><input id="sbPresetName" placeholder="新预设的名字,最多 40 个字" maxlength="40" spellcheck="false"><button type="button" id="sbPresetSave" class="sb-copy">保存为预设</button></div>
      <div class="sb-info" id="sbPresetNote"></div>
      <div class="frow"><label>最长等待(秒)</label><input id="sbTimeout" type="number" min="5" max="300" step="1" value="60"></div>
      <div class="sb-err" id="sbTimeoutErr" style="display:none"></div>
      <div class="frow2">
        <button type="button" id="sbRun">▶ 开始试运行</button>
        <button type="button" id="sbRefresh" class="ghost">🔄 刷新</button>
        <span class="sb-msg" id="sbMsg"></span>
      </div>
      <div id="sbModeNote" style="display:none"></div>
    </div>
    <div id="sbProgress" style="display:none"></div>
    <div id="sbCard" style="display:none"></div>
    <!-- 二期公共件:预览框(复现包、「让 AI 帮我修」先在这儿看一眼再复制、再放进输入框)。默认藏着,内容由本页脚本用纯文本接口画 -->
    <div id="sbPreview" style="display:none"></div>
    <details class="think" id="sbRaw"><summary id="sbRawTitle">原始事件流(stdout,一行一条)</summary><div class="tbody" id="sbRawBody"></div></details>
    <details class="think" id="sbErr"><summary id="sbErrTitle">stderr(给排查用的人读的日志,不参与判断)</summary><div class="tbody" id="sbErrBody"></div></details>
    <!-- 二期·运行历史:每跑完一次试运行多一条摘要,只在内存里。默认收着;内容由本页脚本用纯文本接口画。两次对比的表也画在这一块里(末尾) -->
    <details class="think" id="sbHistory"><summary id="sbHistoryTitle">🕘 运行历史 · 只存在内存里</summary><div id="sbHistoryBody"></div></details>
    <!-- 二期·服务状态(方案 9.4):沙箱服务现在在不在。数据是工坊读沙箱文件夹里的 sandbox.json、按端口探宿主得来的,都不是事件。
         默认收着;摘要行收着也看得见状态。内容由本页脚本用纯文本接口画;状态药丸和三列表用的是公共件的 sbPill、sbTable -->
    <details class="think" id="sbService"><summary id="sbServiceTitle">🔁 服务状态</summary><div id="sbServiceBody" style="padding:0 12px 10px 12px"></div></details>
    <div class="sb-foot" id="sbFoot"></div>
  </div>
</div>
<div id="usageModal">
  <div class="ucard" role="dialog" aria-label="用量统计">
    <div class="uhead"><b>▦ 用量统计</b><button type="button" class="uclose" id="usageClose" title="关闭(Esc)">✕</button></div>
    <div id="usageBody"></div>
  </div>
</div>
<div id="updModal" style="display:none;position:fixed;inset:0;z-index:200;background:rgba(0,0,0,.45);align-items:center;justify-content:center">
  <div style="width:min(430px,90vw);background:var(--card);border:1px solid var(--border);border-radius:16px;padding:22px 24px;box-shadow:0 12px 40px var(--shadow)">
    <div id="updTitle" style="font-size:16px;font-weight:800;color:var(--ink)">发现新版本</div>
    <div id="updModalBody" style="margin-top:10px;font-size:13px;color:var(--muted);line-height:1.8"></div>
    <div id="updProg" style="display:none;margin-top:10px">
      <div id="updMPhase" style="font-size:13px;font-weight:700;color:var(--ink)"></div>
      <div id="updMSpeed" style="display:none;margin-top:4px;font-size:11.5px;color:var(--muted-2)"></div>
      <div style="margin-top:12px;height:12px;background:var(--tint);border:1px solid var(--border);border-radius:999px;overflow:hidden">
        <div id="updMBar" style="height:100%;width:0;background:var(--pink);border-radius:999px"></div>
      </div>
      <div style="margin-top:8px;display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted-2)"><span id="updMDetail"></span><span id="updMPct"></span></div>
      <div style="margin-top:10px;font-size:11.5px;color:var(--muted-2)">${process.platform === "win32" ? "下载完成后会自动安装并重启;runtime(密钥/会话/记忆)与 workspace(插件项目)都会保留。" : "Linux 版已暂停更新:当前版本可以照常使用,无需下载或安装更新。"}</div>
    </div>
    <div style="margin-top:18px;display:flex;gap:10px;justify-content:flex-end">
      <button type="button" id="updCancel" style="border:1px solid var(--border);background:var(--tint);color:var(--ink);border-radius:9px;padding:7px 16px;font-size:12.5px;font-weight:700;cursor:pointer">以后再说</button>
      <button type="button" id="updGo" style="border:0;background:var(--pink);color:var(--on-primary);border-radius:9px;padding:7px 18px;font-size:12.5px;font-weight:700;cursor:pointer">立即更新</button>
    </div>
  </div>
</div>
<div id="helpModal" style="display:none;position:fixed;inset:0;z-index:200;background:rgba(0,0,0,.45);align-items:center;justify-content:center">
  <div style="width:min(430px,90vw);max-height:82vh;display:flex;flex-direction:column;background:var(--card);border:1px solid var(--border);border-radius:16px;padding:22px 24px;box-shadow:0 12px 40px var(--shadow)">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
      <div style="font-size:16px;font-weight:800;color:var(--ink)">❓ 使用帮助</div>
      <button type="button" id="helpClose" title="关闭(Esc)" style="border:0;background:transparent;color:var(--muted);font-size:18px;cursor:pointer;padding:2px 8px;border-radius:9px;font-family:inherit">✕</button>
    </div>
    <div id="helpBody" style="margin-top:10px;font-size:13px;color:var(--muted);line-height:1.8;overflow-y:auto"></div>
  </div>
</div>
<div id="projectsModal">
  <div class="pmodal" role="dialog" aria-modal="true" aria-label="已有插件 / 项目">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
      <div style="font-size:16px;font-weight:800;color:var(--ink)">📂 已有插件 / 项目</div>
      <button type="button" id="projClose" title="关闭(Esc)" style="border:0;background:transparent;color:var(--muted);font-size:18px;cursor:pointer;padding:2px 8px;border-radius:9px;font-family:inherit">✕</button>
    </div>
    <div class="pform">
      <input id="projDirInput" placeholder="粘贴本机插件目录的绝对路径(需包含 plugin.toml)…" autocomplete="off" spellcheck="false">
      <button type="button" id="projPickBtn" class="ghost" title="调用系统目录选择窗口">浏览…</button>
      <button type="button" id="projLinkBtn" class="pri">关联目录</button>
    </div>
    <div class="ptip">原位关联本机已有半成品插件目录,不改写原目录文件;取消关联只移除工坊记录,绝不删除磁盘文件。</div>
    <div class="ptip">只下载现成的包。支持插件目录旁的「目录名.neko-plugin」和目录内的「dist/插件ID.neko-plugin」。其他 --out 位置不显示。</div>
    <div id="projMsg" aria-live="polite"></div>
    <div id="projList" aria-live="polite"></div>
  </div>
</div>
<div id="wrap">
  <aside id="side">
    <h3>对话列表</h3>
    <input id="sessSearch" placeholder="搜索会话(含已归档)" autocomplete="off" spellcheck="false" title="按标题/条数搜索全部会话,含已归档;Esc 清空">
    <button id="newbtn">+ 新对话</button>
    <div id="slist"></div>
    <button id="projectsbtn" title="原位关联本机已有半成品插件目录,随时体检、带入对话或去试运行">📂 已有插件<span id="projBadge" class="pbadge" style="display:none"></span></button>
    <button id="archbtn" title="在会话列表和已归档对话之间切换">🗂 查看已归档</button>
    <button id="compactSide" title="把当前会话的上下文压成摘要(平时不用点:任务开始/结束都会自动压缩;会话很长又想马上腾空间时用)">🗜 压缩上下文</button>
    <button id="usagebtn" title="查看 API 用量统计:总用量,按对话/日期/模型,近 7/30 天趋势">▦ 用量统计</button>
  </aside>
  <main>
  <div id="chat">
    <div class="msg bot">你好呀!我是哈基米 🐾 把愿望告诉我,我把它做成插件。不知道说什么?点一个试试:<br><div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px"><span class="chip" style="cursor:pointer" data-wish="做一个每日提醒喝水的插件,每 45 分钟提醒一次">💧 喝水提醒</span><span class="chip" style="cursor:pointer" data-wish="做一个记事本插件,能存笔记还能搜索">📝 记事本</span><span class="chip" style="cursor:pointer" data-wish="做一个番茄钟插件,每 25 分钟提醒我休息一次">🍅 番茄钟</span><span class="chip" style="cursor:pointer" data-wish="做一个每日诗词插件,每天早上给我推一首诗">📜 每日诗词</span></div></div>
  </div>
  <div id="attachChips" style="display:none"></div>
  <form id="f"><span id="attachWrap" style="position:relative;flex:1;display:flex"><textarea id="t" placeholder="说出你的愿望,比如:每天早上 8 点提醒我喝水…" required></textarea><button type="button" id="attachBtn" title="添加附件文件发给 AI(也可直接拖文件进输入框)">＋</button></span><button id="b">开工!</button></form>
  <input type="file" id="attachFile" multiple style="display:none">
  <div id="thinkrow" title="思考强度:档位越高想得越久、越费 token;自动=交给模型自己决定">
    <span class="thinklab">思考强度</span>
    <span id="thinkbar"><span id="thinkfill"></span><span id="thinkmeteor"></span><input id="thinkRange" type="range" min="0" max="5" step="1" value="0" aria-label="思考强度"></span>
    <span id="thinkVal">自动</span>
    <button type="button" id="projChip" title="管理已关联的已有插件目录">📂 已有插件</button>
    <button type="button" id="modelChip" title="点击切换模型" aria-haspopup="menu" aria-expanded="false"></button>
    <div id="modelPop" role="menu" aria-label="切换模型"></div>
    <button type="button" id="consultChip" title="让专家为本条消息会诊一次(首轮自动会诊,之后点这里手动触发)" aria-pressed="false" style="display:none">🧠 手动会诊</button>
  </div>
  <div class="hint"><span id="tokbar"></span><span id="ctxbar"></span><span> · 回车发送,Shift+回车换行;完成后可下载 .neko-plugin 导入 N.E.K.O.</span></div>
  </main>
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
const chat=document.getElementById('chat'),form=document.getElementById('f'),t=document.getElementById('t'),b=document.getElementById('b');
const slist=document.getElementById('slist'),newbtn=document.getElementById('newbtn');
const sessSearch=document.getElementById('sessSearch');
let curSession=null;
// 专家会诊的手动会诊:首轮自动会诊,之后默认不自动;consultNext=下一次发送是否手动会诊;curFirstRound=当前会话是否还是首轮
let consultNext=false,curFirstRound=true,expertOn=false;
// 当前启用 API 的协议与密钥申请入口:errHtml 渲染 401/403 类错误时挂「去申请/管理密钥」链接。
// 声明在 errHtml 之前(errHtml 会在初始 loadCurrent 渲染历史错误时被调用,晚声明的 let 会撞 TDZ);
// 值由 noteApiMeta 维护(loadApis / syncModelChip 调用,都在脚本求值完成后才跑)
let curApiProtocol='openai',curApiKeyUrl='',curApiKeyHost='';
// 打字气泡的 30 秒耗时计时器:任务结束/会话切换都要清,防泄漏(renderMessages 开头兜底清一次)
let tyTimer=null;
// 上下文容量:环状指示(占用≈最近一轮 usage.input+output),刻度来自「当前 API 自己的设置」或全局默认
let ctxLimit=128000,ctxUsed=0,ctxSource='global',ctxApiName='';
function fmtCtx(n){return n>=1000000?(n/1000000).toFixed(n%1000000?1:0)+'M':n>=1000?(n/1000).toFixed(n%1000?1:0)+'K':''+n}
// 自动重试提示:说清「为什么重试」和「试了几次」,别让用户以为程序卡住
function retryText(list){
  if(!list||!list.length)return '';
  const k={ 'no-response':'无响应','connection':'连接中断','error':'出错' };
  const label=k[list[0].kind]||'出错';
  return '🔄 模型'+label+',已自动重试 '+list.length+' 次';
}
function apText(list){
  if(!list||!list.length)return '';
  // 试运行沙箱被判定层拦下的那类单独说:它不是「写到仓库外」,也不用用户确认,只是让用户看见这条没执行
  const sb=list.filter(function(x){return x.sandbox}),ow=list.filter(function(x){return !x.sandbox});
  let out='';
  if(ow.length){
    const okN=ow.filter(function(x){return x.reply==='once'||x.reply==='always'||x.reply==='user'}).length;
    const noN=ow.length-okN;
    const what=ow.map(function(x){return (x.what||'外发动作')+(x.reply==='reject'?'(已拒)':okN&&x.reply!=='reject'?'(已放行)':'')}).slice(0,3).join('、');
    out='🛡 有 '+ow.length+' 个「写到仓库外」的动作要你确认:'+what+(noN?',其中 '+noN+' 个按拒绝处理(没执行)':'');
  }
  if(sb.length)out+=(out?'。':'')+'🛡 有 '+sb.length+' 个试运行命令被拦下(没执行):'+sb.map(function(x){return x.what||'试运行沙箱的脚本'}).slice(0,3).join('、')+'。试运行请在设置里的『试运行沙箱』面板点按钮触发';
  return out;
}
function updateCtxBar(){
  const el=document.getElementById('ctxbar');if(!el)return;
  el.title='上下文容量:当前对话已用 / 这套 API 的上限,满了会自动压缩';
  const pct=ctxLimit>0?Math.min(100,ctxUsed/ctxLimit*100):0;
  const col=pct>=90?'#e53935':pct>=70?'#fb8c00':'#43a047';
  const R=7.5, C=2*Math.PI*R, off=(C*(1-pct/100)).toFixed(2);
  const who=ctxSource==='api'?('本套 API 单独设置'+(ctxApiName?'('+ctxApiName+')':'')):'跟随全局默认';
  const tip='上下文 '+fmtCtx(ctxUsed)+' / '+fmtCtx(ctxLimit)+' · '+Math.round(pct)+'% · '+who;
  el.innerHTML=' · <span class="ctxring" title="'+esc(tip)+'">'
    +'<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">'
    +'<circle class="bg" cx="10" cy="10" r="'+R+'" fill="none" stroke-width="3"></circle>'
    +'<circle cx="10" cy="10" r="'+R+'" fill="none" stroke="'+col+'" stroke-width="3" stroke-linecap="round"'
    +' stroke-dasharray="'+C.toFixed(2)+'" stroke-dashoffset="'+off+'" transform="rotate(-90 10 10)"'
    +' style="transition:stroke-dashoffset .45s ease,stroke .3s"></circle>'
    +'</svg></span>'
    +'<span class="ctxtxt">'+fmtCtx(ctxUsed)+'/<b>'+fmtCtx(ctxLimit)+'</b></span>';
}
// 从后端同步容量刻度(切 API / 改设置 / 首次加载都走这里)
async function loadCtxLimit(){
  try{
    const j=await(await fetch('/api/context')).json();
    if(j&&j.ok){
      ctxLimit=j.effectiveLimit||j.contextLimit||128000;
      ctxSource=j.source||'global';
      ctxApiName=j.apiName||'';
      updateCtxBar();
      const inp=document.getElementById('ctxInput');
      if(inp&&document.activeElement!==inp)inp.value=Math.round((j.contextLimit||128000)/1000);
    }
  }catch(e){}
}
// ---------- 错误解释:识别状态码/关键字,给出最可能的原因,原文折叠保留 ----------
const ERR_HINTS=[
  [/\\b404\\b|not found|model_not_found|model .* not found/i,'接口或模型不存在:检查模型名拼写、地址是否要带 /v1、服务商是否已下架该模型'],
  [/\\b409\\b|conflict/i,'资源冲突:通常是重复创建或并发写入(同一会话被另一个窗口同时改),刷新后重试'],
  [/\\b400\\b|bad request|invalid_request_error|invalid_request/i,'请求参数不合法:模型名、上下文长度或消息格式不符合服务商要求'],
  [/\\b401\\b|unauthorized|invalid.*api.?key|incorrect api key/i,'密钥无效或过期:到设置里重新粘贴 Key'],
  [/\\b403\\b|forbidden|permission|not available in the current token plan/i,'没权限或套餐不含该模型:换套餐内的模型,或去服务商申请权限'],
  [/\\b413\\b|payload too large|请求体过大/i,'请求体太大:单次输入过长,拆成几段再发'],
  [/\\b429\\b|rate.?limit|quota|tpm|rpm/i,'限流或额度不足:等几分钟再试,或换一个 API/模型'],
  [/\\b50[024]\\b|internal server error|bad gateway|service unavailable|gateway timeout/i,'服务端异常:对方服务的问题,稍后重试或换 API'],
  [/ECONNREFUSED|Unable to connect|fetch failed/i,'连不上服务:多半是网络或代理问题,检查网络(或加速器)后重试;服务地址写错也会这样,反复失败再考虑重启工坊'],
  [/ETIMEDOUT|timed? ?out|超时/i,'超时:网络慢或模型长时间没响应,重试或换个模型'],
  [/ENOENT|no such file/i,'找不到文件或命令:检查路径是否正确、程序是否装上'],
  [/ENOTFOUND|getaddrinfo/i,'域名解析失败:检查网络/DNS,或服务地址是否写错'],
  [/ENOSPC|no space left/i,'磁盘空间不足:清点空间后重试'],
  [/EACCES|EPERM|access denied/i,'权限不足:文件被占用或目录只读'],
];
function errHint(text){const s=String(text||'');for(const r of ERR_HINTS){if(r[0].test(s))return r[1]}return ''}
function errHtml(msg,raw){
  const hint=errHint(String(raw||'')+' '+String(msg||''));
  let h='😢 咪呀,没成功:<br>'+esc(msg||'未知错误');
  if(hint)h+='<div class="errhint">💡 可能原因:'+esc(hint)+'</div>';
  // 文案里点名「到设置里…」(401/403/429/400 的服务端人话文案多带这句)时给一键入口:
  // 点按钮 = 复用 setbtn 点击逻辑打开设置面板,再点 API 页签(事件委托见下方 data-wberrset)
  const mixed=String(msg||'')+' '+hint;
  if(/到设置|设置页|设置里|重新配置/.test(mixed))h+='<div style="margin-top:8px"><button type="button" class="chip" data-wberrset="1" style="cursor:pointer;border:0;background:var(--tint);color:var(--pink-d);font-weight:700">⚙ 打开设置改 API/密钥</button></div>';
  // 密钥类错误(401/403/密钥无效):当前协议有申请入口就附「去申请/管理密钥」链接(新窗口打开)
  if(curApiKeyUrl&&/拒绝访问|密钥(无效|不对|失效|过期)|invalid[\\s_-]*api[\\s_-]?key|\\b40[13]\\b/i.test(mixed))h+='<div style="margin-top:6px;font-size:12.5px">🔑 去申请/管理密钥:<a href="'+esc(curApiKeyUrl)+'" target="_blank" rel="noopener" style="color:var(--pink-d)">'+esc(curApiKeyHost||curApiKeyUrl)+'</a></div>';
  const rawTxt=String(raw==null?'':raw).trim();
  if(rawTxt&&rawTxt!==String(msg||'').trim())h+='<details class="errraw"><summary>原始报错</summary><div class="tbody">'+esc(rawTxt.slice(0,3000))+'</div></details>';
  return h;
}
function add(cls,html){const d=document.createElement('div');d.className='msg '+cls;d.innerHTML=html;chat.appendChild(d);chat.scrollTop=chat.scrollHeight;return d}
function esc(s){return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
function fmtTok(n){n=n||0;if(n>=10000)return (n/10000).toFixed(1)+'万';if(n>=1000)return (n/1000).toFixed(1)+'k';return ''+n}
function usageLine(u){if(!u)return'';const out=(u.output||0)+(u.reasoning||0);let s='Token ↑'+fmtTok(u.input)+' ↓'+fmtTok(out);if(u.reasoning)s+=' (含思考 '+fmtTok(u.reasoning)+')';return '<div class="tusage">'+s+'</div>'}
// 专家会诊摘要行(历史消息/最终回复渲染用):按会诊结局 status 区分 没选专家/全部失败/限流/部分成功/用户停止
function panelSelMembers(p){return ((p&&p.members)||[]).filter(function(m){return m.status!=='unselected'})}
function panelWhy(p){
  if(p&&p.reason)return String(p.reason);
  const sel=panelSelMembers(p),errs=[];
  for(let i=0;i < sel.length;i++){const m=sel[i];if((m.status==='error'||m.status==='skipped')&&m.err){const e=String(m.err).replace(/,已跳过$/,'');if(e&&errs.indexOf(e)<0)errs.push(e)}}
  return errs.slice(0,2).join('、');
}
function panelStatusText(p){
  const ms=(p&&p.members)||[];
  const sel=panelSelMembers(p);
  const done=ms.filter(function(m){return m.status==='done'});
  const failN=Math.max(0,sel.length-done.length);
  const known={ok:1,partial:1,no_experts:1,all_failed:1,rate_limited:1,deadline:1,stopped:1,no_api:1};
  let st=(p&&p.status)||'';
  if(!known[st]){
    if(!ms.length)st='no_experts';
    else if(done.length)st=failN>0?'partial':'ok';
    else if(!sel.length)st='no_experts';
    else if(p&&p.skipped)st='rate_limited';
    else st='all_failed';
  }
  const why=panelWhy(p);
  const names=done.map(function(m){return m.name}).slice(0,4).join('、');
  const who=done.length?('('+names+(done.length>4?'…':'')+')'):'';
  if(st==='ok')return '专家会诊: '+done.length+' 位参与'+who;
  if(st==='partial'){
    if(why==='已到总时限')return '专家会诊已到总时限,用已有 '+done.length+' 位意见继续'+(who?' '+who:'');
    return '专家会诊: '+done.length+' 位参与'+who+', '+failN+' 位失败'+(why?'('+why+')':'');
  }
  if(st==='no_experts')return '专家会诊:'+(why&&why!=='主脑判断本轮无需会诊'?why:'主脑判断本轮无需会诊');
  if(st==='stopped')return '专家会诊:用户已停止';
  if(st==='rate_limited')return '专家会诊未完成('+(why||'上游限流')+'),主理人直接回答';
  if(st==='deadline')return '专家会诊未完成(已到总时限),主理人直接回答';
  if(st==='no_api')return '专家会诊未完成('+(why||'未配置可用的模型服务')+'),主理人直接回答';
  if(st==='all_failed')return '专家会诊未完成(全部失败'+(why?':'+why:'')+'),主理人直接回答';
  return '专家会诊未完成'+(why?'('+why+')':'')+',主理人直接回答';
}
// 会诊 Token 单列:usage 为 null 表示拿不到用量 → 写「未统计」,合计时按 0 加而不是显示成真的用了 0
function panelUsageText(u){
  if(!u)return '会诊 Token 未统计';
  const out=(u.output||0)+(u.reasoning||0);
  let s='会诊 Token ↑'+fmtTok(u.input||0)+' ↓'+fmtTok(out);
  if(u.reasoning)s+=' (含思考 '+fmtTok(u.reasoning)+')';
  if(u.unknown)s+=' · 另有 '+u.unknown+' 次未统计';
  return s;
}
function panelLine(p){
  if(!p)return '';
  const ms=p.members||[];
  const uTxt=Object.prototype.hasOwnProperty.call(p,'usage')?(' · '+esc(panelUsageText(p.usage))):'';
  if(!ms.length){
    // 空成员表也可能是会诊自身异常/未完成:失败/停止/限流等结局同样要显示,不能静默留空
    if(p.status==='no_experts'||p.status==='no_api'||p.status==='all_failed'||p.status==='rate_limited'||p.status==='deadline'||p.status==='stopped')return '<div style="margin-top:6px;font-size:11.5px;color:var(--muted-2)">🧠 '+esc(panelStatusText(p))+uTxt+'</div>';
    return '';
  }
  return '<div style="margin-top:6px;font-size:11.5px;color:var(--muted-2)">🧠 '+esc(panelStatusText(p))+' · 用时 '+Math.round((p.ms||0)/1000)+'s'+uTxt+'</div>';
}
// 实时会诊卡:标题与成员列表按进度状态渲染(与 panelLine 共用同一套 status 文案)
function epHeadText(p){
  if(!p||p.phase!=='done')return '🧠 专家会诊中…';
  const sec=Math.round(((p.finishedAt||0)-(p.startedAt||0))/1000);
  return '🧠 '+panelStatusText(p)+' · '+sec+'s';
}
function epListHtml(p){
  const ic={queued:'⏳',running:'🔄',done:'✅',error:'⚠️',skipped:'⏭',unselected:'·'};
  const nm={queued:'排队',running:'进行中',done:'完成',error:'失败',skipped:'跳过',unselected:'未召集'};
  return ((p&&p.members)||[]).map(function(m){return '<span style="display:inline-block;margin:2px 10px 2px 0'+(m.status==='unselected'?';opacity:.5':'')+'">'+ic[m.status]+' '+esc(m.name)+(m.role?'('+esc(m.role)+')':'')+' · '+nm[m.status]+(m.status==='done'&&m.ms?' '+Math.round(m.ms/1000)+'s':'')+((m.status==='error'||m.status==='skipped')&&m.err?'('+esc(m.err)+')':'')+(m.via&&m.status!=='unselected'?'<span style="opacity:.6">['+esc(m.via)+']</span>':'')+'</span>'}).join('');
}
// Build 模式任务收尾:本次已修改的文件(相对路径,时间序;产物另有下载 chip)
// 改动文件 = 一块列表(不是一堆气泡);每行可点,点名字在资源管理器里定位该文件
function fBase(p){const s=String(p||'');const i=Math.max(s.lastIndexOf('/'),s.lastIndexOf('\\\\'));return i>=0?s.slice(i+1):s}
function fDir(p){const s=String(p||'');const i=Math.max(s.lastIndexOf('/'),s.lastIndexOf('\\\\'));return i>0?s.slice(0,i):''}
function modFilesHtml(fs){
  if(!fs||!fs.length)return '';
  const rows=fs.map(f=>'<li><button type="button" class="fchg-row" data-reveal="'+esca(f)+'" title="在资源管理器中定位:'+esc(f)+'">'
    +'<span class="fchg-n">'+esc(fBase(f))+'</span>'
    +(fDir(f)?'<span class="fchg-d">'+esc(fDir(f))+'</span>':'')
    +'<span class="fchg-go">↗</span></button></li>').join('');
  return '<div class="fchg"><div class="fchg-h">✏️ 本次改动 <b>'+fs.length+'</b> 个文件 · 点文件名定位</div><ul class="fchg-list">'+rows+'</ul></div>';
}
// ---------- Plan 模式引导提问/方案 标记解析 ----------
// 约定:[[WB-Q]]…[[/WB-Q]] = 可点候选答案(点一下即作为回答发送);[[WB-PLAN]] = 方案(带开工按钮)
function esca(s){return esc(s).replace(/"/g,'&quot;')}
function parseExtras(content){
  let text=String(content==null?'':content),qOpts=null,isPlan=false;
  const qm=text.match(/\\[\\[WB-Q\\]\\]([\\s\\S]*?)\\[\\[\\/WB-Q\\]\\]/);
  if(qm){
    qOpts=qm[1].split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean).slice(0,6);
    text=text.replace(qm[0],'').replace(/\\n{3,}/g,'\\n\\n').trim();
  }
  if(/\\[\\[WB-PLAN\\]\\]/.test(text)){isPlan=true;text=text.replace(/\\[\\[WB-PLAN\\]\\]/g,'').replace(/\\n{3,}/g,'\\n\\n').trim();}
  return {text:text,qOpts:qOpts,isPlan:isPlan};
}
function extrasHtml(x){
  let h='';
  if(x.qOpts&&x.qOpts.length){
    // 预选项统一竖向排列:每项独占一行,左对齐(其他+输入框也在列内成一行)
    h+='<div class="wbqlist" style="display:flex;flex-direction:column;gap:6px;margin-top:8px;align-items:flex-start">';
    for(const o of x.qOpts){
      if(/其他|自己|自定义/.test(o))continue; // 「其他」统一渲染成后面带输入框的控件
      h+='<span class="chip" style="cursor:pointer" data-wbq="'+esca(o)+'">'+esc(o)+'</span>';
    }
    // 每个提问都留「其他」:卡片 + 内联输入框 + 发送(输入后回车/点发送即作为回答发出)
    h+='<span style="display:inline-flex;align-items:center;gap:6px;vertical-align:middle">'
      +'<span class="chip" data-wbqother="1" style="cursor:pointer;border-style:dashed">其他</span>'
      +'<input data-wbotherin="1" placeholder="直接输入你的想法,回车发送" style="width:200px;padding:5px 12px;border-radius:999px;border:1px dashed var(--border-soft);background:var(--card);color:var(--ink);font-size:12.5px;font-family:inherit">'
      +'<span class="chip" data-wbothersend="1" style="cursor:pointer;border-style:dashed">发送</span>'
      +'</span>';
    h+='</div>';
  }
  if(x.isPlan)h+='<div style="margin-top:8px"><button type="button" class="chip" data-wbplan="'+esca(x.text)+'" style="cursor:pointer;border:0;background:var(--pink);color:#fff;font-weight:700;padding:8px 14px;font-size:13px">🛠 开工,按这个方案做</button></div>';
  return h;
}

// ---------- 会话列表 ----------
let showArchived=false;
try{showArchived=localStorage.getItem('wb_showarch')==='1'}catch(e){}
const archbtn=document.getElementById('archbtn');
function renderArchBtn(){archbtn.textContent=showArchived?'← 返回对话列表':'🗂 查看已归档';archbtn.classList.toggle('on',showArchived);archbtn.title=showArchived?'返回未归档的对话列表':'查看已归档的对话';}
// 搜索激活时点视图切换:顺带清空搜索词再刷新——否则列表恒走文本过滤分支,
// 切换前后的内容都一样,按钮看起来像失灵(评审 v1.2.75 指出)
archbtn.onclick=()=>{showArchived=!showArchived;try{localStorage.setItem('wb_showarch',showArchived?'1':'0')}catch(e){};renderArchBtn();sessSearch.value='';refreshList();};
renderArchBtn();
// 会话搜索:数据源与列表同一条 GET /api/sessions(它一次就回全部会话、含 archived 标记,
// 归档与否只是前端按 showArchived 过滤),所以这里存整份全量缓存——搜索天然覆盖已归档,
// 不用另拉接口/加后端路由;聚焦搜索框时再刷新一次缓存,防别的窗口改过会话。
let sessCache={current:null,items:[]};
async function refreshList(){
  const j=await(await fetch('/api/sessions')).json();
  sessCache=j;
  // 底部状态栏:当前会话的 token 累计(随会话切换/任务完成更新)
  const cur=j.items.find(s=>s.id===j.current);
  const tokbar=document.getElementById('tokbar');
  if(tokbar){tokbar.textContent='本会话 Token 累计:'+fmtTok(cur?cur.tokens||0:0)+(cur&&cur.expertTokens?'(其中会诊 '+fmtTok(cur.expertTokens)+')':'')+' · 消息 '+(cur?cur.count||0:0)+' 条';tokbar.title='Token 是 AI 的计费字数:输入+输出都算(含专家会诊)';}
  renderSessList();
}
// 渲染侧栏会话列表:有搜索词时在全量(含已归档)里按行文本过滤,命中已归档的加「已归档」徽标;
// 没有搜索词时维持原行为(按 showArchived 过滤)。行文本 = 标题 + 行悬停摘要(消息条数/累计 token)。
function sessRowText(s){return (s.title||'新对话')+' 消息 '+(s.count||0)+' 条 · 累计 '+fmtTok(s.tokens||0)+' tokens'}
function renderSessList(){
  const q=(sessSearch.value||'').trim().toLowerCase(),searching=!!q;
  const items=searching
    ?sessCache.items.filter(s=>sessRowText(s).toLowerCase().indexOf(q)>=0)
    :sessCache.items.filter(s=>showArchived? s.archived : !s.archived);
  slist.innerHTML='';
  if(!items.length){
    const empty=document.createElement('div');
    empty.className='sitem';
    empty.innerHTML='<span class="sempty">'+(searching?'无匹配':(showArchived?'没有已归档的对话':'暂无对话'))+'</span>';
    slist.appendChild(empty);
  }
  for(const s of items){
    const d=document.createElement('div');
    d.className='sitem'+(s.id===sessCache.current?' cur':'');
    d.title='消息 '+(s.count||0)+' 条 · 累计 '+fmtTok(s.tokens)+' tokens';
    d.innerHTML='<span class="t">'+esc(s.title||'新对话')+'</span>'
      +(searching&&s.archived?'<span class="stag" title="该会话已归档">已归档</span>':'')
      +'<span class="n">'+(s.count||'')+'</span>'
      +(s.archived
        ?'<button class="un" title="取消归档">📤</button><button class="del" title="删除">🗑</button>'
        :'<button class="ren" title="重命名">✏️</button><button class="arc" title="归档">📥</button><button class="del" title="删除">🗑</button>');
    d.onclick=e=>{if(e.target.closest('button'))return;switchTo(s.id);};
    d.ondblclick=()=>{const r=d.querySelector('.ren');if(r)r.click();};
    d.querySelector('.ren')?.addEventListener('click',async e=>{
      e.stopPropagation();
      const name=prompt('重命名这个对话:',s.title||'新对话');
      if(name===null)return;
      const t=name.trim();
      if(!t){alert('会话名不能为空');return;}
      try{
        const r=await fetch('/api/sessions/'+s.id+'/rename',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:t})});
        const jj=await r.json();
        if(jj.ok)refreshList();
        else alert(jj.error||'重命名失败');
      }catch(err){alert('重命名失败:'+err)}
    });
    d.querySelector('.arc')?.addEventListener('click',async e=>{
      e.stopPropagation();
      await fetch('/api/sessions/'+s.id+'/archive',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({archived:true})});
      refreshList();loadCurrent();
    });
    d.querySelector('.un')?.addEventListener('click',async e=>{
      e.stopPropagation();
      await fetch('/api/sessions/'+s.id+'/archive',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({archived:false})});
      refreshList();
    });
    d.querySelector('.del').onclick=async e=>{e.stopPropagation();
      if(!confirm('删除对话「'+(s.title||'新对话')+'」?其记忆将一并删除。'))return;
      await fetch('/api/sessions/'+s.id,{method:'DELETE'});delete sessionDrafts[s.id];refreshList();loadCurrent();
    };
    slist.appendChild(d);
  }
}
// 搜索框交互:输入即过滤;Esc 清空并恢复原列表;聚焦时静默同步一次最新全量缓存
sessSearch.addEventListener('input',renderSessList);
sessSearch.addEventListener('keydown',e=>{if(e.key==='Escape'){sessSearch.value='';renderSessList();}});
sessSearch.addEventListener('focus',()=>{refreshList().catch(()=>{})});
async function switchTo(id){
  const j=await(await fetch('/api/sessions/'+id)).json();
  if(!j.ok)return;
  curSession=j.current;
  renderMessages(j.session);
  refreshList();
}
async function newChat(){
  const j=await(await fetch('/api/sessions',{method:'POST'})).json();
  curSession=j.current;
  renderMessages(j.session);
  refreshList();t.focus();
}
function restoreSessionDraft(sid){
  const d=sessionDrafts[sid];
  if(!d)return;
  if(t.value.trim()||pendingFiles.length)return; // 输入框或附件区已有新内容:不覆盖,草稿留着
  if(d.text)t.value=d.text;
  if(d.files&&d.files.length){pendingFiles=d.files.slice();renderAttach();}
  delete sessionDrafts[sid];
}
function renderMessages(s){
  // 会话切换/重开:旧任务的耗时计时器一并停掉(气泡已被 innerHTML 冲掉,计时器不清就成泄漏)
  if(tyTimer){clearInterval(tyTimer);tyTimer=null}
  chat.innerHTML='<div class="msg bot">你好呀!我是哈基米 🐾 把愿望告诉我,我把它做成插件。不知道说什么?点一个试试:<br><div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px"><span class="chip" style="cursor:pointer" data-wish="做一个每日提醒喝水的插件,每 45 分钟提醒一次">💧 喝水提醒</span><span class="chip" style="cursor:pointer" data-wish="做一个记事本插件,能存笔记还能搜索">📝 记事本</span><span class="chip" style="cursor:pointer" data-wish="做一个番茄钟插件,每 25 分钟提醒我休息一次">🍅 番茄钟</span><span class="chip" style="cursor:pointer" data-wish="做一个每日诗词插件,每天早上给我推一首诗">📜 每日诗词</span></div></div>';
  if(s.title&&s.title!=='新对话'){const h=document.createElement('div');h.className='typing';h.style.fontWeight='700';h.textContent=s.title;chat.appendChild(h);}
  // 首轮判定与后端一致:没有历史 user 消息且会话没写过「已过首轮」标记(压缩可能清掉旧消息,标记更可靠)
  curFirstRound=!s.expertRoundDone&&!((s.messages||[]).some(function(m){return m&&m.role==='user'}));
  for(const m of s.messages||[]){
    if(m.notice==='compact'){
      const c=m.compact||{};
      add('notice','🗜 上下文已压缩'+(c.before?'('+fmtCtx(c.before)+' → ~'+fmtCtx(c.after)+' tokens)':'')+' · 摘要已保留,对话可继续');
      continue;
    }
    if(m.notice==='approvals'){
      add('notice',apText(m.approvals));
    }
    if(m.notice==='retry'){
      add('notice',retryText(m.retries));
      continue;
    }
    if(m.role==='user')add('user',esc(m.content));
    else{
      if(m.error&&!m.content)add('err',errHtml(m.error,m.rawError));
      else{let html='';if(m.thinking)html+='<details class="think"><summary>💭 思考过程</summary><div class="tbody">'+esc(m.thinking)+'</div></details>';const _x=parseExtras(m.content);html+=esc(_x.text);html+=modFilesHtml(m.modifiedFiles);if(m.artifacts&&m.artifacts.length){html+='<br>';for(const a of m.artifacts){const name=a.split('\\\\').pop();html+='<a class="chip" href="/api/download?f='+encodeURIComponent(name)+'">⬇ 下载 '+esc(name)+'</a>';}}html+=extrasHtml(_x);html+=panelLine(m.expertPanel);html+=usageLine(m.usage);add(m.error?'bot err':'bot ok',html);}
    }
  }
  // 会话切换/重开:用最近一轮的 usage 恢复上下文占用估算
  ctxUsed=0;
  for(let i=(s.messages||[]).length-1;i>=0;i--){const u=s.messages[i].usage;if(u){ctxUsed=(u.input||0)+(u.output||0);break;}}
  updateCtxBar();
  restoreSessionDraft(curSession);
}
async function loadCurrent(){
  const j=await(await fetch('/api/sessions')).json();
  curSession=j.current;
  const d=await(await fetch('/api/sessions/'+j.current)).json();
  if(d.ok)renderMessages(d.session);
  refreshList();
}
newbtn.onclick=newChat;
loadCurrent();
// 引擎异常横幅:解压不完整/杀软误删时给用户看得懂的指引
// N.E.K.O 缺失横幅:check/build 插件都靠它,只在 console 里说等于没说
// 任务进行中(刷新页面后):恢复停止键并禁用发送,免得「停止键消失、再发消息 429」
(async()=>{try{const h=await(await fetch('/api/health')).json();
  if(h.engineError){const d=document.createElement('div');d.className='msg bot err';d.style.maxWidth='100%';d.textContent='⚠ '+h.engineError;chat.insertBefore(d,chat.firstChild);}
  if(h.neko===null||h.neko===undefined||h.neko===''){const d=document.createElement('div');d.className='msg bot err';d.style.maxWidth='100%';d.textContent='⚠ 未找到 N.E.K.O(插件的 check/build 需要它):到 设置 → 🧩 底座 里填 N.E.K.O 的安装路径(用 Setup.exe 安装的工坊放在原处就行,不用挪)';chat.insertBefore(d,chat.firstChild);}
  if(h.busy){
    stopbtn.style.display='';
    b.disabled=true;
    const ty=document.createElement('div');ty.className='typing';ty.innerHTML='上一条任务还在进行…<span>🐱…</span>';chat.appendChild(ty);chat.scrollTop=chat.scrollHeight;
    const bk=setInterval(async()=>{
      try{const p=await(await fetch('/api/health')).json();
        if(p&&!p.busy){clearInterval(bk);ty.remove();stopbtn.style.display='none';b.disabled=false;if(typeof sbFixRefresh==='function')sbFixRefresh();loadCurrent();t.focus();}
      }catch(e){}
    },1200);
  }
}catch(e){}})();

// ---------- 附件:发消息时顺带把文件交给 AI(经 /api/upload 落到工作区 uploads/) ----------
const attachBtn=document.getElementById('attachBtn'),attachFile=document.getElementById('attachFile'),attachChips=document.getElementById('attachChips'),attachWrap=document.getElementById('attachWrap');
let pendingFiles=[]; // 待发附件 [{name:展示名(带序号去重), file:File}]
let sessionDrafts={}; // 按会话暂存的停止草稿 {sid:{text,files}}:切走会话后停止时留给原会话,切回时恢复(仅页面内存,刷新即失)
function seqName(name,seq){const d=name.lastIndexOf('.');return d>0?name.slice(0,d)+'('+seq+')'+name.slice(d):name+'('+seq+')'}
function addAttach(list){
  let n=0;
  for(const f of (list||[])){
    if(!f)continue;
    const base=String(f.name||'未命名');let nm=base,seq=1;
    while(pendingFiles.some(x=>x.name===nm)){seq++;nm=seqName(base,seq)} // 同名文件加序号区分
    pendingFiles.push({name:nm,file:f});n++;
  }
  if(n)renderAttach();
}
function renderAttach(){
  if(!pendingFiles.length){attachChips.style.display='none';attachChips.innerHTML='';return}
  attachChips.style.display='flex';
  attachChips.innerHTML='';
  pendingFiles.forEach(function(p,i){
    const c=document.createElement('span');c.className='chip';c.title=p.name;
    c.textContent='📎 '+p.name;
    const x=document.createElement('button');x.type='button';x.textContent='✕';
    x.title='移除该附件';
    x.style.cssText='border:0;background:transparent;color:var(--pink-d);font:inherit;font-weight:700;cursor:pointer;padding:0 0 0 4px';
    x.onclick=function(){pendingFiles.splice(i,1);renderAttach()};
    c.appendChild(x);
    attachChips.appendChild(c);
  });
}
attachBtn.onclick=function(){attachFile.click()};
attachFile.onchange=function(){addAttach(attachFile.files);attachFile.value=''};
// 拖拽入列:dragover 必须 preventDefault 浏览器才允许 drop;drop 也 preventDefault,别让浏览器直接打开文件
let dragDepth=0; // dragleave 在子元素间移动时也会触发,按深度计数防止高亮闪烁
form.addEventListener('dragenter',function(e){e.preventDefault();dragDepth++;attachWrap.classList.add('drag')});
form.addEventListener('dragover',function(e){e.preventDefault();attachWrap.classList.add('drag')});
form.addEventListener('dragleave',function(){dragDepth=Math.max(0,dragDepth-1);if(!dragDepth)attachWrap.classList.remove('drag')});
form.addEventListener('drop',function(e){e.preventDefault();dragDepth=0;attachWrap.classList.remove('drag');if(e.dataTransfer&&e.dataTransfer.files&&e.dataTransfer.files.length)addAttach(e.dataTransfer.files)});

// ---------- 发送 ----------
let workMode = 'build';
const stopbtn=document.getElementById('stopbtn');
// 手动会诊入口:仅专家会诊开启时显示;点一下=下一次发送带 consult:true(首轮由后端自动会诊)
const consultChip=document.getElementById('consultChip');
function paintConsultChip(){
  if(!consultChip)return;
  consultChip.style.display=expertOn?'':'none';
  consultChip.disabled=!expertOn;
  consultChip.classList.toggle('on',!!consultNext);
  consultChip.setAttribute('aria-pressed',consultNext?'true':'false');
  consultChip.textContent=consultNext?'🧠 手动会诊 ✓':'🧠 手动会诊';
}
function refreshExpertChip(){
  fetch('/api/experts').then(function(r){return r.json()}).then(function(j){
    expertOn=!!(j&&j.enabled);
    if(!expertOn)consultNext=false;
    paintConsultChip();
  }).catch(function(){});
}
if(consultChip)consultChip.onclick=function(){if(!expertOn)return;consultNext=!consultNext;paintConsultChip();};
paintConsultChip();
refreshExpertChip();
document.getElementById('modeBuild').onclick=()=>{workMode='build';document.getElementById('modeBuild').classList.add('on');document.getElementById('modePlan').classList.remove('on');};
document.getElementById('modePlan').onclick=()=>{workMode='plan';document.getElementById('modePlan').classList.add('on');document.getElementById('modeBuild').classList.remove('on');};
form.onsubmit=async e=>{e.preventDefault();const text=t.value.trim();if(!text)return;
  const sentTo=curSession; // 本条任务归属的会话;期间用户可能切走
  delete sessionDrafts[sentTo]; // 该会话发出新消息:旧草稿作废
  const taskId='t'+Date.now().toString(36)+Math.random().toString(36).slice(2,10); // 本次任务 id:发送与轮询共用,旧任务进度不串台
  const manualConsult=!!consultNext; // 用户是否点了「手动会诊」:只作用于下一条
  const wantConsult=!!(manualConsult||curFirstRound); // 首轮自动会诊;之后仅手动触发
  b.disabled=true;t.disabled=true; // 上传期间发送与输入框都禁用(失败路径都复原):串行上传大文件可达数秒,期间放人打字,完成后 t.value='' 会把补打的字静默吞掉
  // 整个发送流程放进 try/finally:不管任务正常结束、请求出错,还是任务进行中切走会话(下面提前 return,结果不渲染进当前聊天区),
  // 收尾都要复原发送按钮、收起停止键、恢复焦点 —— 以前清理写在 try/catch 之后,切走会话时提前 return 会把页面卡死在不能发送状态
  try{
  // 附件上传:逐个读 base64 传到 workspace/uploads;任一失败→错误气泡、复原按钮,
  // 直接中止且**不丢用户输入**(输入框、待发附件 chips 都原样保留,改完再点「开工!」重试)
  let uploads=[]; // [{path:"uploads/新名", orig:用户看到的名字}]
  if(pendingFiles.length){
    try{
      for(const p of pendingFiles){
        // 前端预检大小上限:6MB(=6000000 字节)base64 后约 8.0MB,稳在全局 8MB 体上限内;
        // 不预检的话大文件会先撞后端 413,用户看到的是「请求体过大(上限 8MB)」而不是附件上限
        if(p.file.size>6*1000*1000)throw new Error('附件 '+p.name+' 太大:单个附件最大 6MB,压缩后再发吧');
        const b64=await new Promise(function(res,rej){
          const fr=new FileReader();
          fr.onload=function(){res(String(fr.result||'').split(',')[1]||'')};
          fr.onerror=function(){rej(new Error('读取附件 '+p.name+' 失败'))};
          fr.readAsDataURL(p.file);
        });
        const r=await fetch('/api/upload',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:p.name,b64:b64})});
        const j=await r.json().catch(function(){return {}});
        if(!r.ok||!j.ok)throw new Error('上传附件 '+p.name+' 失败:'+(j.error||('HTTP '+r.status)));
        uploads.push({path:j.path,orig:p.name});
      }
    }catch(upErr){
      add('err','📎 '+esc(String(upErr&&upErr.message||upErr))+'<div style="margin-top:4px;opacity:.8">这条没发出去:输入内容和待发附件都保留着,处理完再点「开工!」即可。</div>');
      return; // 按钮/输入框由外层 finally 统一复原
    }
  }
  t.disabled=false;
  // 全部上传成功:附加段拼到末尾,告诉 AI 文件在工作区的哪个位置
  let sendText=text;
  if(uploads.length){
    // 注意:PAGE 是模板字面量,JS 串里的换行转义必须双写反斜杠(否则被外层模板
    // 转义成真实换行,服务出去的脚本直接 SyntaxError,整页 JS 全灭——回归门禁见 surface 测试)
    sendText+='\\n\\n[附件文件(相对工作区)]\\n'+uploads.map(function(u){return '- '+u.path+'(原名:'+u.orig+')'}).join('\\n');
  }
  add('user',esc(text)+(uploads.length?'<br>'+uploads.map(function(u){return '📎 '+esc(u.orig)}).join('<br>'):'')+(workMode==='plan'?' <span style="opacity:.75;font-size:11px">[先出方案]</span>':''));t.value='';stopbtn.style.display='';
  const sentFiles=pendingFiles.slice(); // 停止且消息未保存时用于恢复附件(发送在即,先快照再清空)
  pendingFiles=[];renderAttach(); // 发送在即,清空待发附件(发送失败也不回填:文件已落盘,重新附上即可)
  const ty=document.createElement('div');ty.className='typing';ty.innerHTML='哈基米正在'+(workMode==='plan'?'思考方案':'写插件')+'<span>🐱…</span>';chat.appendChild(ty);chat.scrollTop=chat.scrollHeight;
  // 任务已耗时:每 30 秒把气泡文本刷成「已进行 X 分 Y 秒」,让「到底卡没卡」看得见(大任务常见几分钟)。
  // tyTimer 是页面级变量:任务结束(成功/异常)与 renderMessages(切会话/重开)都会清,防止泄漏
  const tyStart=Date.now();
  if(tyTimer){clearInterval(tyTimer);tyTimer=null}
  tyTimer=setInterval(function(){
    const sec=Math.floor((Date.now()-tyStart)/1000);
    ty.innerHTML='正在'+(workMode==='plan'?'思考方案':'写插件')+' · 已进行 '+Math.floor(sec/60)+' 分 '+(sec%60)+' 秒(大任务通常要几分钟,可以放心等)<span>🐱…</span>';
  },30000);
  // 专家会诊模式:实时展示哪些子 Agent 在干活(轮询会诊进度)
  // 注意:专家会诊状态检查必须与任务提交并行,不能 await 前置——否则冷启动时
  // 读专家包会拖慢每次发送(400ms 内提交测试会误判成没发请求)
  let epCard=null,epTimer=null,taskFinished=false;
  const epTaskStart=Date.now();
  // 只在本次确实会诊(首轮自动 / 手动触发)且专家会诊开启时建实时卡
  if(wantConsult) fetch('/api/experts').then(function(r){return r.json()}).then(function(ex){
    if(!ex||!ex.enabled||taskFinished||!wantConsult)return;
    epCard=document.createElement('div');epCard.className='msg bot';epCard.style.maxWidth='100%';
    epCard.innerHTML='<div class="ephead" style="font-weight:700">🧠 专家会诊中…</div><div class="eplist" style="margin-top:6px;font-size:12.5px;color:var(--muted)">正在召集专家…</div>';
    chat.appendChild(epCard);chat.scrollTop=chat.scrollHeight;
    epTimer=setInterval(async function(){
      try{
        const p=await(await fetch('/api/expert-progress?taskId='+encodeURIComponent(taskId))).json();
        if(taskFinished||!epCard||!p||p.taskId!==taskId||!p.members||p.phase==='idle')return; // 不匹配的旧任务进度直接忽略
        // 上一次任务留下的 done 进度(结束时间早于本次提交):不要当成这一轮的结果
        if(p.phase==='done'&&p.finishedAt&&p.finishedAt < epTaskStart)return;
        const list=epCard.querySelector('.eplist');
        if(list)list.innerHTML=epListHtml(p);
        const head=epCard.querySelector('.ephead');
        if(head)head.textContent=epHeadText(p);
        if(p.phase==='done'){clearInterval(epTimer);epTimer=null;}
        chat.scrollTop=chat.scrollHeight;
      }catch(e){}
    },700);
  }).catch(function(){});
  // 实时思考过程:任务期间每 0.5s 轮询引擎(2s 会明显滞后),思考流式展开;任务结束后移除(由最终消息里的折叠版接管)
  const taskStart=Date.now();
  let liveThink=null,liveBody=null;
  // 外发写确认卡(issue #9):Agent 要 push/建 issue/开 PR/往外网 POST 时,由用户点,不点=拒绝
  const apCards={};
  function apAnswer(id,patch){try{return fetch('/api/approvals',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({id:id},patch))})}catch(e){return Promise.resolve()}}
  function apSettled(id,txt){const c=apCards[id];if(c){c.innerHTML='<div style="opacity:.8">'+txt+'</div>';delete apCards[id]}}
  function apRender(items){
    const seen={};
    for(const it of items){
      seen[it.id]=1;
      if(apCards[it.id])continue;
      const card=document.createElement('div');card.className='msg bot';card.style.maxWidth='100%';card.style.borderColor='rgba(230,126,34,.55)';
      const h=document.createElement('div');
      h.innerHTML='<b>⚠️ '+esc(it.title||'需要你确认')+'</b>'+(it.reason?'<div style="margin-top:4px">为什么要问:'+esc(it.reason)+'</div>':'');
      card.appendChild(h);
      if(it.detail){const pre=document.createElement('pre');pre.style.cssText='white-space:pre-wrap;word-break:break-all;font-size:11.5px;margin:6px 0;padding:6px 8px;background:rgba(127,127,127,.12);border-radius:6px;max-height:130px;overflow:auto';pre.textContent=it.detail;card.appendChild(pre)}
      const btns=document.createElement('div');btns.style.cssText='margin-top:8px;display:flex;gap:8px;flex-wrap:wrap';
      if(it.kind==='question'&&it.questions&&it.questions.length){
        ((it.questions[0]||{}).options||[]).forEach(function(op){
          const b=document.createElement('button');b.type='button';b.textContent=op;
          b.onclick=()=>{apAnswer(it.id,{answers:[[op]]});apSettled(it.id,'✔️ 已选:'+esc(op))};
          btns.appendChild(b);
        });
      }else{
        [['✅ 允许这一次',{reply:'once'},'✔️ 已允许这一次'],['🔓 这一路都放行',{reply:'always'},'✔️ 已允许(本任务内不再问)'],['🚫 不要',{reply:'reject'},'🚫 已拒绝']].forEach(function(p){
          const b=document.createElement('button');b.type='button';b.textContent=p[0];
          b.onclick=()=>{apAnswer(it.id,p[1]);apSettled(it.id,p[2])};
          btns.appendChild(b);
        });
      }
      card.appendChild(btns);
      const tip=document.createElement('div');tip.style.cssText='margin-top:6px;font-size:11.5px;opacity:.65';
      tip.textContent='这类动作会把内容交到仓库外面、事后撤不回,所以必须你点头;不点(或 5 分钟没看到)一律按拒绝。';
      card.appendChild(tip);
      chat.insertBefore(card,ty);
      apCards[it.id]=card;
      chat.scrollTop=chat.scrollHeight;
    }
    for(const id in apCards){if(!seen[id]){apCards[id].remove();delete apCards[id]}}
  }
  const pollTimer=setInterval(async()=>{
    try{
      const ap=await fetch('/api/approvals');
      const apj=await ap.json();
      if(apj&&apj.items)apRender(apj.items);
    }catch(e){}
    try{
      const r=await fetch('/api/thinking?sid='+encodeURIComponent(sentTo)+'&since='+taskStart);
      const j=await r.json();
      if(j.thinking){
        if(!liveThink){
          liveThink=document.createElement('details');liveThink.className='think live';liveThink.open=true;
          liveThink.innerHTML='<summary>💭 思考中…</summary><div class="tbody"></div>';
          chat.insertBefore(liveThink,ty);
          liveBody=liveThink.querySelector('.tbody');
        }
        if(liveBody.textContent!==j.thinking){
          liveBody.textContent=j.thinking;
          liveBody.scrollTop=liveBody.scrollHeight;
          chat.scrollTop=chat.scrollHeight;
        }
      }
    }catch(err){}
  },500);
  try{
    if(manualConsult){consultNext=false;if(typeof paintConsultChip==='function')paintConsultChip();} // 手动会诊只作用于这一条
    const taskPayload={text:sendText,sessionId:sentTo,mode:workMode,taskId:taskId,consult:manualConsult};
    const r=await fetch('/api/task',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(taskPayload)});
    const j=await r.json();
    taskFinished=true;
    clearInterval(pollTimer);ty.remove();
    if(tyTimer){clearInterval(tyTimer);tyTimer=null}
    // 任务已结束却还没点的确认卡:说明服务端已按拒绝兜底,留个明确说法而不是凭空消失
    for(const id in apCards){apSettled(id,'🚫 未确认,已按拒绝处理')}
    if(epTimer){clearInterval(epTimer);epTimer=null;}
    if(epCard){epCard.remove();epCard=null;} // 任务结束收起实时会诊卡(结果行由 panelLine 渲染,不留「会诊中」残留)
    if(liveThink){liveThink.remove();liveThink=null;}
    refreshList();
    // 只有用户仍停留在发起任务的会话时才把结果渲染进当前聊天区;
    // 若已切走,结果服务端早已存进归属会话,切回时自然可见——绝不能拽回 curSession 或串台渲染(实战踩过:侧边栏与聊天区错位,像"切换失灵")
    if(curSession!==sentTo){
      // 切走会话后停止且消息未保存:原话和附件留给归属会话(切回时由 restoreSessionDraft 恢复),不填进当前会话
      if(j&&j.stopped&&!j.messageSaved&&sentTo&&(text||sentFiles.length))sessionDrafts[sentTo]={text:text,files:sentFiles.slice()};
      return;
    }
    // 以后端为准:停在中途没写入 user 消息时仍算首轮。必须放在会话检查之后:切走会话时 A 的结果不能改写 B 的首轮标记
    if(j&&typeof j.expertRoundDone==='boolean')curFirstRound=!j.expertRoundDone;
    if(j.compact){const c=j.compact;add('notice','🗜 上下文接近上限,已自动压缩('+fmtCtx(c.before)+' → ~'+fmtCtx(c.after)+' tokens) · 摘要已保留(就是把前面聊过的总结成一页纸,任务不受影响)');}
    if(j.compactAfter){const c=j.compactAfter;add('notice','🗜 本轮结束后上下文已自动压缩('+fmtCtx(c.before)+' → ~'+fmtCtx(c.after)+' tokens) · 摘要已保留(就是把前面聊过的总结成一页纸,任务不受影响)');}
    if(j.retries&&j.retries.length){add('notice',retryText(j.retries)+(j.ok?'并恢复':'仍未成功'));}
    if(j.approvals&&j.approvals.length){add('notice',apText(j.approvals));}
    if(j.stopped){
      // 停止响应单独返回 messageSaved(本轮 user 消息是否已写入会话):只按它决定回填,不再借用 expertRoundDone;
      // 缺省按未保存处理。输入框/附件区各自判空,已有新内容不覆盖;本段在会话检查之后,切走会话不会填错地方
      if(!j.messageSaved){
        if(!t.value.trim()){
          t.value=text;
          // 输入框已有新字时文字与旧附件都不恢复,避免旧附件挂到新草稿上
          if(!pendingFiles.length&&sentFiles.length){pendingFiles=sentFiles.slice();renderAttach();}
        }
      }
      add('err','⏹ 已停止'+(j.expertPanel?panelLine(j.expertPanel):''));
    }
    else if(!j.ok){add('err',errHtml(j.error,j.rawError||j.detail)+(j.expertPanel?panelLine(j.expertPanel):''));if(j.reply)add('bot err',esc(j.reply));}
    else{
      let html='';
      if(j.thinking)html+='<details class="think"><summary>💭 思考过程</summary><div class="tbody">'+esc(j.thinking)+'</div></details>';
      const _x=parseExtras(j.reply||'完成!');
      html+=esc(_x.text);
      html+=modFilesHtml(workMode==='build'?j.modifiedFiles:null);
      if(j.artifacts&&j.artifacts.length){html+='<br>';for(const a of j.artifacts){const name=a.split('\\\\').pop();html+='<a class="chip" href="/api/download?f='+encodeURIComponent(name)+'">⬇ 下载 '+esc(name)+'</a>';}
        html+='<div style="margin-top:8px;font-size:12.5px;background:var(--tint);border-radius:10px;padding:8px 10px;line-height:1.8">📦 <b>装进 N.E.K.O. 三步:</b>① 点上面下载 .neko-plugin → ② 打开 N.E.K.O. 插件管理器,用「导入安装包」选中它 → ③ 启动插件,完成!</div>';}
      html+=extrasHtml(_x);
      html+=panelLine(j.expertPanel);
      html+=usageLine(j.usage);
      add('ok',html);
    }
    if(j&&j.usage){ctxUsed=(j.usage.input||0)+(j.usage.output||0);updateCtxBar();}
  }catch(err){
    taskFinished=true;clearInterval(pollTimer);if(epTimer){clearInterval(epTimer);epTimer=null;}if(epCard){epCard.remove();epCard=null;}if(tyTimer){clearInterval(tyTimer);tyTimer=null}
    ty.remove();if(liveThink)liveThink.remove();
    // 断网优先说人话:fetch 的网络层失败抛 TypeError(「Failed to fetch」),navigator.onLine=false 也是断网铁证
    if((err&&err instanceof TypeError)||navigator.onLine===false){add('err',errHtml('网络连接断了:检查 Wi-Fi 或代理后点重试',''))}
    else{add('err',errHtml('连接出错:'+String(err),String(err)))}
  }
  }finally{
    // 无论任务是否正常结束、请求是否出错,还是任务期间切走了会话(上面提前 return),收尾都要复原发送按钮、收起停止键并恢复焦点;
    // 输入框也兜底恢复可用(上传失败那条提前 return 同样走到这里),否则页面会卡在发不出消息的状态,只能刷新
    t.disabled=false;
    b.disabled=false;stopbtn.style.display='none';
    // 发送按钮恢复后刷新「让 AI 帮我修」相关按钮(试运行/部署结果卡与预览),避免任务期间灰着的按钮一直灰着
    if(typeof sbFixRefresh==='function')sbFixRefresh();
    t.focus();
  }
};
// 回车发送(Shift+回车换行;中文输入法选词的回车不发送)
t.addEventListener('keydown',e=>{
  if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){
    e.preventDefault();
    if(!b.disabled)form.requestSubmit();
  }
});
stopbtn.onclick=async()=>{const old=stopbtn.textContent;stopbtn.disabled=true;stopbtn.textContent='⏹ 正在停止…';try{await fetch('/api/stop',{method:'POST'})}catch(e){}setTimeout(()=>{stopbtn.disabled=false;stopbtn.textContent=old},1500)};
// 愿望卡片:点击即作为愿望直接发送(事件委托,重新渲染的欢迎语里同样生效)。
// chip 点击是明确的用户动作(不像回车要防输入法选词),直接发不与输入法组合冲突
chat.addEventListener('click',e=>{const c=e.target.closest('[data-wish]');if(!c||b.disabled)return;t.value=c.getAttribute('data-wish');if(!t.value.trim())return;form.requestSubmit();});
// 错误气泡里的「⚙ 打开设置改 API/密钥」:无条件打开设置面板(不复用 setbtn 的 toggle——
// 面板已开着时 toggle 会把它关掉,按钮承诺「打开」却变成关闭),新开时才拉一次列表;再切到 API 页签
chat.addEventListener('click',e=>{
  const c=e.target.closest('[data-wberrset]');if(!c)return;e.preventDefault();
  const sp=document.getElementById('setpanel');
  if(sp){const wasOpen=sp.classList.contains('open');sp.classList.add('open');if(!wasOpen)loadApis();}
  const tab=document.querySelector('.sptab[data-tab="api"]');if(tab)tab.click();
});
// 改动文件列表:点一行 → 后端在资源管理器里定位该文件(不执行、不打开内容,只跳转)
chat.addEventListener('click',async e=>{
  const row=e.target.closest('[data-reveal]');if(!row)return;
  e.preventDefault();
  row.classList.add('opening');
  try{
    const r=await fetch('/api/reveal',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path:row.getAttribute('data-reveal')})});
    const j=await r.json();
    if(!j.ok)alert('定位失败:'+(j.error||'未知错误'));
  }catch(err){alert('定位失败:'+err)}
  setTimeout(()=>row.classList.remove('opening'),600);
});
// 「其他(自己说)」:不直接发送,把光标送回输入框让用户自己写
chat.addEventListener('click',e=>{const c=e.target.closest('[data-wbqother]');if(!c||b.disabled)return;const inp=c.parentElement.querySelector('[data-wbotherin]');if(inp)inp.focus();});
chat.addEventListener('click',e=>{const c=e.target.closest('[data-wbothersend]');if(!c||b.disabled)return;const inp=c.parentElement.querySelector('[data-wbotherin]');const v=inp&&inp.value.trim();if(!v)return;t.value=v;form.requestSubmit();});
chat.addEventListener('keydown',e=>{const inp=e.target&&e.target.closest?e.target.closest('[data-wbotherin]'):null;if(!inp)return;if(e.key!=='Enter')return;if(e.isComposing||e.keyCode===229)return;e.preventDefault();const v=inp.value.trim();if(!v||b.disabled)return;t.value=v;form.requestSubmit();});
// Plan 追问候选答案:点一下即作为这一轮的回答发送
chat.addEventListener('click',e=>{const c=e.target.closest('[data-wbq]');if(!c||b.disabled)return;t.value=c.getAttribute('data-wbq')||'';if(!t.value.trim())return;form.requestSubmit();});
// 方案「开工」按钮:切到直接做模式,把方案正文作为任务提交
chat.addEventListener('click',e=>{
  const c=e.target.closest('[data-wbplan]');if(!c||b.disabled)return;
  workMode='build';document.getElementById('modeBuild').classList.add('on');document.getElementById('modePlan').classList.remove('on');
  t.value=c.getAttribute('data-wbplan')||'';
  if(!t.value.trim())return;
  form.requestSubmit();
});

// ---------- 设置面板 ----------
const PRESETS=${JSON.stringify(PROVIDER_PRESETS)};
// 官方协议默认端点(小白免抄文档):协议命中且 Base URL 留空时,保存/测试/探测自动回填官方端点——
// 前端填进请求体即可,服务端不用动(服务端对空 baseURL 一律 400,回填让「官方接口留空」真正可用)。
// keyUrl/keyHost 是该协议的密钥申请入口(与 PRESETS 的 keyUrl 同源口径),
// 供 errHtml 在 401/403 类错误文案旁挂「去申请/管理密钥」链接。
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
// 记住当前启用 API 的协议与密钥申请入口(errHtml 用)。只允许在脚本求值完成后被调
// (loadApis / syncModelChip 都满足);否则会撞上 PRESETS 的暂时性死区
function noteApiMeta(protocol,baseURL){
  curApiProtocol=protocol||'openai';
  curApiKeyUrl='';curApiKeyHost='';
  const d=PROTOCOL_DEFAULT_BASE[curApiProtocol];
  if(d&&d.keyUrl){curApiKeyUrl=d.keyUrl;curApiKeyHost=d.keyHost;return}
  const norm=String(baseURL||'').replace(/\\/+$/,'');
  for(const p of PRESETS){if(norm&&p.baseURL===norm){curApiKeyUrl=p.keyUrl||'';curApiKeyHost=p.keyHost||'';return}}
}
const setpanel=document.getElementById('setpanel'),apilist=document.getElementById('apilist');
document.getElementById('setbtn').onclick=()=>{setpanel.classList.toggle('open');if(setpanel.classList.contains('open'))loadApis();};
document.getElementById('setclose').onclick=()=>setpanel.classList.remove('open');
// ---------- 使用帮助(顶栏 ❓):使用说明.txt 的精华,内嵌常量 + 纯静态渲染(esc+拼接),无交互按钮 ----------
const HELP_DOC=[
  {t:'三步上手',ls:[
    '① 配 API:第一次打开会弹「首次配置」,点常用服务商(DeepSeek / 智谱 / Kimi / 通义 / 硅基流动 / OpenRouter)自动填服务地址;再去该服务商官网领 API 密钥、查模型名,点「保存并进入工坊」——以后不用再填。',
    '② 说愿望:在下方输入框用大白话说,比如「做一个每天提醒喝水的插件」;不知道说什么就点 💧 喝水提醒 / 📝 记事本 / 🍅 番茄钟 / 📜 每日诗词。怕说不清就先用「📋 先出方案」:它一次只问一个小问题,点候选答案即可,答完点「开工」。',
    '③ 下载插件:等哈基米做完,点 ⬇ 下载拿到 .neko-plugin 文件,在 N.E.K.O 的插件管理器里「导入安装包」选中它,再启动插件,完成!'
  ]},
  {t:'常见问题',ls:[
    '任务要多久?大任务通常要几分钟,气泡上会显示已进行时间,可以放心等;点「⏹ 停止」后已完成的部分会保留在会话里。',
    '卡住了怎么办?点右上角「⏹ 停止」,改改愿望再发一次;整页没反应就刷新,任务状态不会丢。',
    '密钥去哪申请?到模型服务商控制台创建(一般以 sk- 开头),步骤见设置里密钥输入框旁的「这是什么?」。',
    '断网了怎么办?检查 Wi-Fi 或代理后重试;提示「模型服务拒绝访问」多半是密钥失效,到「⚙ 设置」里换密钥或换一套 API。',
    '更新失败怎么办?重试一次;反复失败就按下面的排查指引看日志。',
    '想先试试插件能不能跑通?点右上角「⚙ 设置」→ 最后一个页签「🐾 试运行沙箱」:选插件、选入口、填参数,点「▶ 开始试运行」,七步进度和结果都在那里看。第一次用要在命令行里跑一遍面板里列的几条命令(取 forge、取源码、装依赖这几条都要联网);试运行会真的执行插件代码。'
  ]},
  {t:'试运行沙箱',ls:[
    '「⚙ 设置」的最后一个页签「🐾 试运行沙箱」:在一个独立的小环境(叫沙箱,在工坊文件夹的 runtime\\\\sandbox 里)真的调用一次插件入口,看它跑不跑得通;沙箱用的是另一套端口和数据目录,和平时的 N.E.K.O 分开。沙箱不是权限隔离:插件以用户权限运行,能读到本机文件,只试运行信得过的插件。',
    '几个词:哈基米就是工坊里的 AI 助手(按钮上写的「AI」、规则里写的 Agent 都是它);沙箱服务是沙箱里替你跑插件的程序,面板上说的宿主就是它;forge 是试运行用的工具(开源项目 plugin-forge 里的脚本 sandbox.py),每一步都是它在做;入口是插件能被调用的一项功能(名字叫入口 id,下拉里列的是从插件源码里扫出来的);参数是调用入口时给的内容,形如 {"text": "你好"},用不到就留空;退出码是跑完留下的一个数字,0 是跑通了,别的各代表一种没跑通的原因;原因标签是没跑通时宿主或 forge 给的一个简短代号(英文大写),面板在后面附中文名;导出(export)是入口被调用后插件交回来的数据;原始事件流是 forge 每做完一步吐出的一行行记录;占位是用一句固定的字代替原来的内容,比如 <参数已略去>、<用户>。',
    '一键安装部署:沙箱还没准备过、或者只差装依赖的运行环境时,面板最上面有「🚀 一键安装部署」或「🧩 一键补齐环境」按钮:点它并确认后,工坊会按顺序自动做五步:取 forge、环境检查、取源码、同步源码、装依赖(已经就位的步骤会自动跳过)。要联网,克隆模式会下载几百 MB 的 N.E.K.O 源码,装依赖大约 200 个包、300 MB(有 uv 大约 2 分钟,只有 pip 十几分钟);进行中面板显示每一步的状态和当前阶段,可以随时点「⏹ 按 PID 停止」;哪一步没成都会停下来并显示原因,可以点「重试」接着来(已经完成的步骤会跳过),什么时候失败都不会自动删掉沙箱文件夹。第一次点一键之前可以在下拉里选模式:克隆模式把 N.E.K.O 源码下载一份进沙箱文件夹(推荐);外部模式要填你自己的 N.E.K.O 源码文件夹的完整路径(里面有 plugin/user_plugin_server.py 和 requirements.txt),它不会改你的源码文件,但装依赖会在那个目录里执行依赖安装(可能运行源码里的构建脚本),也不会同步你的源码目录(需要更新请自己 git pull)。沙箱配置读不动、源码目录不完整或者 forge 修不了(对不上、多出文件、版本不对)时不会给一键按钮,按面板上的提示处理。一键安装部署和试运行一样只由你在面板上点按钮触发;不想用一键,下面列出的整行命令照旧可以手动跑。部署没成功时(结论是「没成功」「安装脚本没起来」「等太久了」),结果卡上还有「🛠 让 AI 帮我修（部署）」按钮:点了先出预览(预览里写明这段话会进入对话记录、发给模型服务商,不会自动发送),点「放进输入框(不发送)」才进输入框;里面是结果卡上的模式、失败步骤、退出码和每一步的状态,加上工坊记下的脱敏诊断(沙箱文件夹和源码目录的真实路径、每一步的说明最多 500 字、stderr 末尾最多 8192 字、部署开始时的环境预检);能认出来的密钥类内容已换成 <已隐去>,说明、stderr 和环境预检里用户文件夹下的用户名已换成 <用户>(环境预检里解释器那一行也换),沙箱文件夹和源码目录两行保留真实路径,所以这段话不能往公开的地方贴;工坊没有附上入口参数值(部署没有)、原始事件行和插件返回的数据;刷新页面后只要工坊还留着这次诊断,结果卡和按钮照常恢复;部署进行中、已经完成或者你自己点停止的卡上没有这个按钮。',
    '第一次用要先准备沙箱:可以点面板上的「🚀 一键安装部署」自动准备(要联网,按顺序自动做取 forge、环境检查、取源码、同步源码、装依赖,进行中显示每一步的状态,失败可以重试);也可以按下面列出的几条整行命令手动跑(取 forge、环境检查、取源码、同步源码、装依赖),每条右边有「📋 复制」。打开命令行(Windows 上按 Win+R、输入 cmd、回车),把命令贴进去(按 Ctrl+V 或者点鼠标右键)按回车跑,一条跑完再跑下一条;全部跑完点「🔄 刷新」,上面的提示消失就是准备好了。几条各是干什么的:取 forge 是把 forge 下载到工坊文件夹的 market-corpus 里(只是一批脚本文件),要联网(电脑上没装 Git 也行:v1.2.89 起 Windows 安装包自带便携版 git,更早装的工坊要先装 Git);环境检查只看不改;取源码、同步源码是把 N.E.K.O 源码弄进沙箱、更新到最新,要联网;装依赖是把沙箱里那套 N.E.K.O 要用的库装齐(大约 200 个包、300 MB),要联网,有 uv 大约 2 分钟,只有 pip 十几分钟。装依赖需要 uv,或者带 venv 的 Python(装 Python 库用的部件)。${process.platform === "win32" ? "工坊自带的 Python 能不能用来装依赖,以面板为准(v1.2.87 起新安装的工坊能;更早安装、后来只升级的工坊不一定能):面板在「装依赖」那一行的位置写明原因、不给这条命令时,装一个完整版的 Python(带 venv)或者 uv;用完整版 Python 的话,在工坊文件夹里新建 wb-studio.config.json,写 {\"sandboxPython\": \"C:/完整版 Python 的安装文件夹/python.exe\"}(路径换成你的),保存后重新打开工坊。" : "Linux 首装包自带的 Python 带 venv,可以直接用;万一不能用,面板会在「装依赖」那一行的位置写明原因、不给这条命令,这时在工坊文件夹里新建或打开 wb-studio.config.json,在 sandboxPython 里填一个带 venv 的 Python 的路径。"}',
    '「取源码」有两条,只能跑其中一条,跑哪一条决定沙箱是哪种模式:不带 --repo 是克隆模式(推荐),N.E.K.O 源码下载一份进沙箱文件夹(runtime\\\\sandbox,几百 MB),以后试运行工作区里的插件会自动复制进沙箱;带 --repo 是外部模式,直接用你自己的 N.E.K.O 源码目录(手里要有源码文件夹),命令里尖括号括着的那一段换成那个文件夹的路径;这种模式下工坊不会自动复制,要按面板给的 plugin-add 命令(「手动放入插件」,命令里的尖括号换成插件文件夹的路径)自己放,再从「沙箱里已有的插件」里选。',
    '跑完之后插件副本会留在沙箱里,不会自动撤掉:结果卡上「放进沙箱的副本」那一段写着副本在哪,并有「📋 复制撤掉插件的命令」(就是 forge 的 plugin-rm 命令)。试运行的产物(导出、入口参数值这些,在沙箱文件夹的 runs 子文件夹里)按 forge 的默认值保留 7 天,之后每跑一次试运行顺手清掉过期的;沙箱服务的日志在沙箱文件夹的 logs 子文件夹里,每启动一次沙箱服务多一个,forge 不会自动清,想删要自己删(logs 这个文件夹本身别删,forge 启动沙箱服务时要往里写)。',
    '没跑通时看退出码:10 插件代码有问题(找插件作者)、11 缺依赖(你或插件作者)、12 宿主不允许这个能力(平台的限制,不是插件的 bug)、13 沙箱或环境没配好、14 宿主接口版本对不上(先同步沙箱里的源码,别改插件)、16 没跑完(等太久或者被取消);卡上「谁能修 / 下一步」是照它给的建议。20 是试运行保护拦下了、还没有执行(确认前连干装载都没跑,插件代码没有导入、没有执行):卡上列出这个入口会做的事,逐项勾选后点「确认并重跑(带 --yes)」才跑(--yes 就是「我确认过了」的开关),勾完不会自己重跑;确认只对这一次有效,换了参数、换了入口或改了插件代码都要重新确认。能力扫描失败或未完成时也会拦下来先让你确认:卡上写明扫描状态和原因,不当作没事;vendor/、js、ts、vue 这类脚本文件等没分析到的部分会列在确认卡上,扫描结论只覆盖已分析部分。',
    '参数预设:参数框旁可以按「插件 + 入口」存几套参数,下次从下拉里选一套点「填入参数框」。预设连参数值一起原样存(不加密)在工坊文件夹的 runtime 文件夹里(sandbox-presets.json),参数里别放密码;试运行的参数也一样,forge 每次都把入口参数值原样写进沙箱文件夹里的结果目录(默认留 7 天)。填入只会填参数,不会运行。要改一套预设:先在下拉里选中它(名字框会跟着显示这套的名字;你自己在名字框里敲过字的不跟着变),改好参数再点「保存为预设」,会先问你一句,确定后换掉它原来的参数;想另存一套,就把名字换成别的。「删除」删掉下拉里选中的那套,会先问你一句。',
    '运行历史:面板下方的「🕘 运行历史」每跑完一次试运行多一条,记时间、结论、退出码和七步各自的状态;参数只记名字(键名,最多列前 50 个)、不记值,不含插件返回的数据和事件原文。原因标签是宿主回的一个代号,面板在后面附中文名:里面和这次参数值相同的片段换成 <参数已略去>再记,认得出是长参数值的半截时,原因标签这一项不记(换成一句占位);插件只把参数的一小段拼进去的,工坊认不出来。历史只在内存里,工坊重启就没有了;最多留 50 条,满了挤掉最旧的。',
    '两次对比:展开「运行历史」,在两条记录前面勾上「用来对比」,点「对比选中的两条」,两条并排成一张表,不一样的格子标着「变了」(一次只比两条:勾第三条时最早勾的那条自动取消)。比的是退出码、七步各自的状态、原因标签这些,不比插件返回的数据。',
    '服务状态:面板最下面的「🔁 服务状态」显示沙箱服务现在在不在。沙箱服务就是那个独立小环境(沙箱)里替你跑插件的程序,平时不用管:试运行自己会启动它,用完留着。这一块默认收着,点标题展开;里面的数据是工坊读沙箱文件夹里的 sandbox.json、按端口探出来的,不是试运行的事件;打开页签、一次试运行结束时、一次启动或停止沙箱服务结束时,或者点「🔄 刷新状态」时,会重新探一次;别的时候不会自己刷新。',
    '启动、停止、重启沙箱服务:要先点开「🔁 服务状态」这一块,才看得见这三个按钮;想让它停下来、或者它卡住了才用,只由你点了才执行(点了会先问你一句,确定才执行)。除了你点「▶ 开始试运行」时试运行自己会动沙箱服务(试运行工作区插件会先停止它、再启动;服务没在跑就启动)之外,工坊不会背着你启动或停止沙箱服务。启动会让沙箱里 auto_start = true 的插件跟着跑起来,这一步不经过试运行保护的扫描。停止被 forge 拒绝时(它读不到进程的命令行),面板会给出一条带 --force 的整行停止命令:先核对端口归属、确认那个进程号还是沙箱服务的,再自己复制到工坊文件夹里的命令行里跑(面板只给文字,不给按钮)。试运行进行中不能启动、停止沙箱服务;启动、停止进行中也不能试运行、不能更新工坊。',
    '复现包:结果卡上点「复制复现包」,先出预览再复制;它只进剪贴板,工坊不存,贴到公开的地方之前看一眼。里面是复现命令(让别人照着再跑一次的命令)、退出码、七步这些,不含插件返回的数据和事件原文。复现命令里的参数值默认略去(要带就勾「带上参数值」;刷新页面之后带不了,命令里只写占位)。forge 的报错原文(就是「让 AI 帮我修」那里说的说明原文):页面手里还有这次的参数原文时,其中和参数值逐字相同的片段换成 <参数已略去>,留着长参数值半截的整段不带(只提到同一个目录、或同一个网址前缀下另一条路径的不算);刷新页面之后没法核,报错原文整段不带。插件只打印了参数的一小段、改了大小写或者做了运算的,工坊认不出来,照录。路径里用户文件夹下的用户名换成 <用户>(用户名换到空白、分隔符、引号或 , ; : = + * ? < > | [ ] ( ) { } 为止,英文名遇到汉字这类宽字符就停;汉字名遇到常见的中文标点(，。：；！？、（）【】「」《》这些)也停,名字里真带着这些标点的只换到标点前;带空格的用户名只换到空格前;汉字名后面不隔空格、也不隔标点直接接别的字的,那些字跟着一起换),别的路径里带着的名字换不了。',
    '「📋 复制失败摘要」(没跑通的结果卡上)是精简的一份,贴给别人看用,规矩和复现包一样:参数值不进(只写键名),说明原文和原因标签里的参数内容换成 <参数已略去>、没法核或者留着半截的整段不带,用户文件夹下的用户名换成 <用户>。它只进剪贴板,工坊不存。',
    '让 AI 帮我修:工作区插件与已关联外部插件的、退出码 10、11、14 或事件流没走完的结果卡上点「让 AI 帮我修」,先出预览;点「放进输入框(不发送)」它才进输入框,不自动发送(输入框里按回车就会发送),发不发由你定。放进输入框以后不用再补别的话:关掉设置面板就能看到它,点「开工!」或者按回车就发出去了。只有工作区插件和已关联的外部插件有这个按钮:沙箱里已有的插件,源码不在工作区,哈基米改不到。里面有什么:退出码、原因标签、forge 记下的说明原文(多半是插件出错时打出来的报错,也可能是 forge 或沙箱服务写的,可能带着本机路径)和日志路径;工坊没有附上参数值、插件返回的数据和事件原文。说明原文:和参数值逐字相同的片段换得掉的换掉;里面留着长参数值的一大段(连续十几个字)时整段不带;刷新页面之后没法核,说明原文整段不带(工坊不认识的原因标签也不带)。路径里的用户名这里不换(哈基米要照真路径去读日志),所以这段话不能往公开的地方贴。已关联外部插件的任务文本里,插件那一行还写着本机已关联目录的完整路径(可能带着系统用户名,同样不替换)。输入框里已经有一段这样的话时不再追加,只提示。发出去就会进对话记录、发给模型服务商;哈基米还会去读宿主日志的末尾,读到的内容也进对话。',
    '试运行会真的执行插件代码,所以只由你在面板上点按钮触发;启动、停止沙箱服务也一样,而且点了会先问你一句。哈基米的规矩是试运行脚本只由面板执行、它不自己跑;这条规矩工坊拦不拦得住它,看当前的底座(哈基米背后干活的引擎,这个页签最下面写着是哪种;想换,到「⚙ 设置」的「🧩 底座」里换):OpenCode 内置引擎下,哈基米自己要跑试运行脚本会被工坊拒绝,并提示它把这一步交还给你;ZCode(安装包自带,默认)或 CLI 底座下,工坊看不到它每一步要做什么,拦不住,只有规则文字在约束;启动、停止沙箱服务的命令,哪种底座下工坊都不拦哈基米跑,只有规则文字在约束。试运行进行中不能更新工坊(点「检查更新」照常能查,只是不能开始更新),等它结束,或点「⏹ 按 PID 停止」;启动、停止沙箱服务进行中也是。',
    '沙箱不能放在带中文的路径下(装好的运行环境在这种路径下起不来,面板现在不会提示这个原因):Windows 用户名是中文时,先在工坊文件夹里新建 wb-studio.config.json,写 {"sandboxRoot": "C:/neko-sandbox"}(纯英文路径,路径随你定),保存后重新打开工坊,再准备沙箱。'
  ]},
  {t:'已有插件',ls:[
    '已有半成品插件目录:手头已经有写了一半的 N.E.K.O. 插件文件夹(里面有 plugin.toml)?不用搬进 workspace,点左侧边栏底部的「📂 已有插件」(或输入框下方思考强度行右侧的「📂 已有插件」胶囊),粘贴插件目录的绝对路径,或点「浏览…」调用系统目录选择窗口选好文件夹,再点「关联目录」即可原位关联,不修改原目录里的文件。',
    '关联后卡片上可以做四件事:「💬 带入对话」把插件目录、id、版本与最近一次体检摘要填入输入框(不会自动发送);「🩺 体检 check」只读运行 neko_plugin_cli check 列出错误与警告,不改动原目录文件;「🐾 去试运行」打开试运行沙箱面板(克隆模式下会自动选中该外部插件,运行前先复制副本到沙箱;外部模式不会列出或自动选中已关联项目,要按沙箱面板给的整行命令手动放入);「✕ 取消关联」只从工坊记录(runtime 文件夹里的 projects.json)里移除,绝不删除磁盘上的任何文件。'
  ]},
  {t:'排查指引',ls:[
    ${process.platform === "win32" ? "'双击后窗口一闪而过 / 没出现:用记事本打开工坊文件夹里的 runtime\\\\studio.log,翻到最后几行——有报错就照着改(常见:杀毒软件拦截、N.E.K.O 路径不对);连 studio.log 都没有,多半被杀毒软件拦了,把整个工坊文件夹加入白名单再试一次。'" : "'运行 ./start.sh 之后窗口没出现:在终端里再运行一次 ./start.sh,看它打印什么;日志在工坊文件夹里的 runtime/studio.log,翻到最后几行——有报错就照着改(常见:这台机器没有图形桌面、或桌面没设默认浏览器;N.E.K.O 路径不对)。'"},
    '没看到工坊窗口,或者工坊是在你平时的浏览器里以一个标签页打开的:这台电脑上没找到能开工坊窗口的浏览器,工坊就改用系统浏览器打开了,照常能用;这时工坊在后台运行,关掉标签页不会退出。',
    '想再打开工坊页面:在浏览器地址栏输入 http://'+location.host+' 。想用工坊自己的窗口:在工坊文件夹里新建 wb-studio.config.json,内容写 {"browserExe": "浏览器的完整路径"}(路径里的 \\\\ 要写成 /),保存后重新打开工坊。',
    '想看完整说明:打开工坊文件夹里的「使用说明.txt」。'
  ]}
];
const helpModal=document.getElementById('helpModal');
function helpRender(){
  const bd=document.getElementById('helpBody');if(!bd)return;
  let h='';
  // 用 forEach 而不是带下标的 for 循环:页面 JS 里「小于号紧跟字母」会被 static_check 的 HTML 配对扫描误认成开标签
  HELP_DOC.forEach(function(s,i){
    h+='<div style="font-weight:800;color:var(--ink);margin-top:'+(i?14:0)+'px">'+esc(s.t)+'</div>';
    s.ls.forEach(function(x){h+='<div style="margin-top:6px">'+esc(x)+'</div>'});
  });
  bd.innerHTML=h;
}
function closeHelp(){if(helpModal)helpModal.style.display='none'}
document.getElementById('helpbtn').onclick=function(){helpRender();helpModal.style.display='flex'};
document.getElementById('helpClose').onclick=closeHelp;
helpModal.onclick=function(e){if(e.target===helpModal)closeHelp()};
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&helpModal&&helpModal.style.display==='flex')closeHelp()});
// ---------- 已有插件 / 项目(独立弹窗,不放进设置面板;Phase 1,Issue #55) ----------
const projModal=document.getElementById('projectsModal');
const projDirInput=document.getElementById('projDirInput');
const projPickBtn=document.getElementById('projPickBtn');
const projLinkBtn=document.getElementById('projLinkBtn');
const projMsg=document.getElementById('projMsg');
const projList=document.getElementById('projList');
const projBadge=document.getElementById('projBadge');
const projChip=document.getElementById('projChip');
let projState={linked:[],workspace:[],broken:''};
let projChecks={};
let projCheckGen={};
let projPending={};    // 按 linkId 记「体检请求在途」:重绘时不丢,按钮保持灰着,防重复点
let projLoadSeq=0;     // GET /api/projects 的请求代次:晚到的旧应答不覆盖较新的列表
let projLoading=false; // 打开弹窗刷新列表期间标出「正在刷新…」并锁住卡片按钮(旧列表先留着)
let projFocusWanted=''; // 点了卡片按钮(按钮随即变灰会把焦点弹到 BODY)后记下要还回去的焦点目标
let projTriggerEl=null;
function projKeyOf(item){return (item&&item.linkId)||item.ref}
function projFocusTokOf(el){
  if(!el)return '';
  if(typeof el.getAttribute==='function')return el.getAttribute('data-proj-focus')||'';
  return (el.attrs&&el.attrs['data-proj-focus'])||'';
}
function projFindByFocusTok(tok){
  if(!tok||!projList)return null;
  const walk=function(nodes){
    for(const el of nodes){
      if(projFocusTokOf(el)===tok)return el;
      const hit=walk(el.childNodes||[]);
      if(hit)return hit;
    }
    return null;
  };
  return walk(projList.childNodes||[]);
}
function projSetBgInert(on){
  [document.querySelector('header'),document.getElementById('wrap'),document.getElementById('setpanel')].forEach(function(el){
    if(!el)return;
    if(on)el.setAttribute('inert','');
    else el.removeAttribute('inert');
  });
}
function projSay(text,bad){
  if(!projMsg)return;
  projMsg.textContent=text||'';
  projMsg.className=bad?'bad':'';
}
function projSyncChips(){
  const n=(projState.linked||[]).length;
  if(projBadge){
    projBadge.textContent=n?String(n):'';
    projBadge.style.display=n?'':'none';
  }
  if(projChip){
    projChip.textContent=n?('📂 已关联 '+n+' 个插件'):'📂 已有插件';
    projChip.classList.toggle('has',n>0);
  }
}
function projBringToChat(item){
  const box=document.getElementById('t');
  if(!box)return;
  const lines=[
    '【已有半成品插件上下文】',
    '插件目录:'+item.dir,
    '插件 id:'+(item.id||'(未解析)')+(item.name?(' · 名称:'+item.name):'')+(item.version?(' · 版本:'+item.version):''),
  ];
  if(item.warnings&&item.warnings.length){
    lines.push('当前提醒:'+item.warnings.join(';'));
  }
  const chk=projChecks[projKeyOf(item)];
  if(chk){
    lines.push('最近体检(neko_plugin_cli check):'+(chk.passed?'通过':'未通过')+'('+chk.errors+' 个错误,'+chk.warnings+' 个警告)');
    (chk.issues||[]).slice(0,8).forEach(function(iss){
      const loc=iss.file?('['+iss.file+(iss.line?(':'+iss.line):'')+'] '):'';
      lines.push('- ['+iss.severity+'] '+loc+iss.message+(iss.hint?(' (建议:'+iss.hint+')'):''));
    });
  }
  lines.push('请先读取该目录的源码与 plugin.toml,帮我继续开发或修复上述问题(请勿覆盖我的无关文件)。');
  const block=lines.join('\\n');
  const cur=String(box.value||'').replace(/[\\r\\n]+$/,'');
  box.value=cur===''?block:(cur+'\\n\\n'+block);
  closeProjects(true);
  box.focus();
}
function projOpenSandbox(ref){
  closeProjects(true);
  sbPendingRef=ref||'';
  const sp=document.getElementById('setpanel');
  if(sp)sp.classList.add('open');
  const sbTab=document.querySelector('.sptab[data-tab="sandbox"]');
  if(sbTab){sbTab.click();if(typeof sbTab.focus==='function')sbTab.focus();}
}
function renderProjects(){
  projSyncChips();
  if(!projList)return;
  // 重绘会销毁旧卡片:先记下焦点在哪个卡片按钮上(含刚点了按钮、按钮变灰把焦点弹到 BODY 的情形),画完再还回去
  const modalOpen=!!(projModal&&projModal.classList&&projModal.classList.contains('open'));
  const active=document.activeElement;
  let focusTok=modalOpen?((active&&active!==projList&&projList.contains&&projList.contains(active))?projFocusTokOf(active):''):'';
  const wanted=modalOpen?projFocusWanted:'';
  projFocusWanted='';
  if(!focusTok)focusTok=wanted;
  projList.innerHTML='';
  if(projLoading){
    const ld=document.createElement('div');
    ld.className='pempty';
    ld.textContent='正在刷新列表…';
    projList.appendChild(ld);
  }
  if(projState.broken){
    const w=document.createElement('div');
    w.className='pcard-warn';
    w.textContent='⚠ 关联项目配置读取异常:'+projState.broken;
    projList.appendChild(w);
  }
  const items=projState.linked||[];
  if(!items.length){
    if(!projLoading){
      const empty=document.createElement('div');
      empty.className='pempty';
      empty.textContent='还没有关联外部插件目录。在上方粘贴本机插件目录路径(或点「浏览…」选择),即可随时体检、带入对话或进沙箱试运行。';
      projList.appendChild(empty);
    }
  }else items.forEach(function(item){
    const key=projKeyOf(item);
    const pending=!!projPending[key];
    const card=document.createElement('div');
    card.className='pcard'+(item.missing?' missing':'');
    const head=document.createElement('div');
    head.className='pcard-h';
    const nm=document.createElement('span');
    nm.className='pcard-name';
    nm.textContent=item.name||item.id||item.slug;
    head.appendChild(nm);
    const meta=document.createElement('span');
    meta.className='pcard-meta';
    meta.textContent=item.missing?'目录不可用':('id:'+(item.id||'(未写)')+(item.version?(' · v'+item.version):'')+' · '+item.ref);
    head.appendChild(meta);
    card.appendChild(head);
    const p=document.createElement('div');
    p.className='pcard-path';
    p.textContent=item.dir;
    card.appendChild(p);
    (item.warnings||[]).forEach(function(wText){
      const w=document.createElement('div');
      w.className='pcard-warn';
      w.textContent='⚠ '+wText;
      card.appendChild(w);
    });
    if(!item.missing&&item.validId){
      const files=item.artifacts||[];
      if(!files.length){
        const hint=document.createElement('div');
        hint.className='pcard-meta';
        hint.textContent=item.linkId?'未找到产物。可让 AI 用 wb-plugin verify 打包,再重新打开列表。':'请重新关联目录以启用下载。';
        card.appendChild(hint);
      }
      files.forEach(function(file){
        const row=document.createElement('div');
        row.className='pcard-artifact';
        const link=document.createElement('a');
        link.setAttribute('href','/api/projects/artifact?linkId='+encodeURIComponent(item.linkId)+'&which='+encodeURIComponent(file.which));
        link.setAttribute('download',file.name);
        link.setAttribute('data-proj-focus','download:'+key+':'+file.which);
        link.textContent='⬇ 下载 '+(file.which==='dist'?'dist/':'')+file.name;
        row.appendChild(link);
        const info=document.createElement('span');
        info.className='pcard-meta';
        info.textContent=file.size.toLocaleString()+' 字节 · '+new Date(file.mtime).toLocaleString();
        row.appendChild(info);
        card.appendChild(row);
      });
    }
    const acts=document.createElement('div');
    acts.className='pcard-acts';
    const bChat=document.createElement('button');
    bChat.type='button';
    bChat.textContent='💬 带入对话';
    bChat.disabled=!!item.missing||projLoading;
    bChat.title='把插件路径、元信息与最近体检摘要填入输入框(不自动发送)';
    bChat.setAttribute('data-proj-focus','chat:'+key);
    bChat.onclick=function(){projBringToChat(item)};
    acts.appendChild(bChat);
    const bChk=document.createElement('button');
    bChk.type='button';
    bChk.textContent=pending?'🩺 体检中…':'🩺 体检 check';
    bChk.disabled=!!item.missing||pending||projLoading;
    bChk.setAttribute('data-proj-focus','chk:'+key);
    bChk.onclick=async function(){
      if(projPending[key]||projLoading)return;
      const gen=(projCheckGen[key]||0)+1;
      projCheckGen[key]=gen;projPending[key]=true;
      projFocusWanted='chk:'+key;
      bChk.disabled=true;bChk.textContent='🩺 体检中…';projSay('');
      let stillSame=false;
      try{
        const r=await fetch('/api/projects/check',{method:'POST',body:JSON.stringify({ref:item.ref})});
        const j=await r.json();
        stillSame=projCheckGen[key]===gen&&(projState.linked||[]).some(function(x){return projKeyOf(x)===key});
        if(!stillSame)return;
        if(!r.ok||!j||!j.ok){projSay('体检失败:'+((j&&j.error)||('HTTP '+r.status)),true)}
        else{projChecks[key]=j;projSay('体检完成:'+(j.passed?'✅ 通过':'⚠ 未通过')+'('+j.errors+' 错误,'+j.warnings+' 警告)',!j.passed)}
      }catch(e){
        stillSame=projCheckGen[key]===gen&&(projState.linked||[]).some(function(x){return projKeyOf(x)===key});
        if(!stillSame)return;
        projSay('体检请求失败:'+(e&&e.message?e.message:e),true);
      }finally{
        if(projCheckGen[key]===gen)delete projPending[key];
        if(stillSame)renderProjects();
      }
    };
    acts.appendChild(bChk);
    const bRun=document.createElement('button');
    bRun.type='button';
    bRun.textContent='🐾 去试运行';
    const cantRun=!!item.missing||item.validId===false;
    bRun.disabled=cantRun||projLoading;
    bRun.setAttribute('data-proj-focus','run:'+key);
    if(!item.missing&&item.validId===false)bRun.title='plugin.toml 缺少合法的 [plugin].id,请修复后再试运行';
    bRun.onclick=function(){projOpenSandbox(item.ref)};
    acts.appendChild(bRun);
    const bDel=document.createElement('button');
    bDel.type='button';
    bDel.className='del';
    bDel.textContent='✕ 取消关联';
    bDel.title='仅从工坊列表移除,不删除磁盘文件';
    bDel.disabled=projLoading;
    bDel.setAttribute('data-proj-focus','del:'+key);
    bDel.onclick=async function(){
      if(projLoading)return;
      projFocusWanted='del:'+key;
      bDel.disabled=true;
      try{
        const r=await fetch('/api/projects/unlink',{method:'POST',body:JSON.stringify({slug:item.slug})});
        const j=await r.json();
        if(!r.ok||!j||!j.ok){projSay('取消关联失败:'+((j&&j.error)||('HTTP '+r.status)),true);bDel.disabled=false;if(typeof bDel.focus==='function')bDel.focus();projFocusWanted='';return}
        delete projChecks[key];
        delete projPending[key];
        projCheckGen[key]=(projCheckGen[key]||0)+1;
        // 解绑写盘成功后先立即更新本地列表与角标,再异步同步;刷新失败只提示未同步,不报解绑失败
        projState.linked=(projState.linked||[]).filter(function(x){return projKeyOf(x)!==key});
        renderProjects();
        projSay('已取消关联(原目录文件未改动):'+item.dir);
        const synced=await loadProjects(true);
        if(!synced)projSay('已取消关联(原目录文件未改动),但列表未同步,请稍后重开弹窗刷新',true);
      }catch(e){projSay('取消关联失败:'+(e&&e.message?e.message:e),true);bDel.disabled=false;if(typeof bDel.focus==='function')bDel.focus();projFocusWanted=''}
    };
    acts.appendChild(bDel);
    card.appendChild(acts);
    const chk=projChecks[projKeyOf(item)];
    if(chk){
      const box=document.createElement('div');
      box.className='pcard-chk';
      const title=document.createElement('div');
      title.textContent=(chk.passed?'✅ 体检通过':'❌ 体检未通过')+' · '+chk.errors+' 个错误,'+chk.warnings+' 个警告';
      box.appendChild(title);
      if(chk.issues&&chk.issues.length){
        const ul=document.createElement('ul');
        chk.issues.slice(0,12).forEach(function(iss){
          const li=document.createElement('li');
          const loc=iss.file?('['+iss.file+(iss.line?(':'+iss.line):'')+'] '):'';
          li.textContent='['+iss.severity+'] '+loc+iss.message+(iss.hint?(' — '+iss.hint):'');
          ul.appendChild(li);
        });
        box.appendChild(ul);
      }
      card.appendChild(box);
    }
    projList.appendChild(card);
  });
  if(focusTok){
    const hit=projFindByFocusTok(focusTok);
    if(hit&&!hit.disabled){if(typeof hit.focus==='function')hit.focus();}
    else if(!hit){if(projDirInput&&typeof projDirInput.focus==='function')projDirInput.focus();}
    else projFocusWanted=focusTok; // 目标还在但暂时灰着(体检中/刷新中):等它恢复可点再还焦点
  }
}
/** 打开弹窗时那次列表刷新结束了(不管成没成):去掉「正在刷新」标注并重画一次,把卡片按钮放回可点 */
function projEndLoading(){
  if(!projLoading)return false;
  projLoading=false;
  if(projList&&projList.removeAttribute)projList.removeAttribute('aria-busy');
  return true;
}
async function loadProjects(silent){
  const seq=++projLoadSeq;
  try{
    const r=await fetch('/api/projects');
    const j=await r.json();
    // 晚到的旧应答直接丢掉:期间可能已经取消了关联或又发起了新的读取,不能让旧列表把新状态覆盖回去
    if(seq!==projLoadSeq)return true;
    if(j&&j.ok){
      projEndLoading();
      projState={linked:j.linked||[],workspace:j.workspace||[],broken:j.broken||''};
      renderProjects();
      return true;
    }else{
      if(projEndLoading())renderProjects();
      if(!silent)projSay('读取已有插件列表失败:'+((j&&j.error)||'未知错误'),true);
    }
    return false;
  }catch(e){
    if(seq!==projLoadSeq)return true;
    if(projEndLoading())renderProjects();
    if(!silent)projSay('无法连接工坊服务',true);
    return false;
  }
}
function openProjects(trigger){
  if(!projModal)return;
  projTriggerEl=(trigger&&trigger.currentTarget)||document.activeElement||null;
  projModal.classList.add('open');
  projSetBgInert(true);
  projSay('');
  // 加载期间旧列表先留着,但标出「正在刷新列表…」并把卡片按钮灰着,免得对着旧状态点操作;loadProjects 结束时由 projEndLoading 收掉
  projLoading=true;
  if(projList&&projList.setAttribute)projList.setAttribute('aria-busy','true');
  renderProjects();
  if(projDirInput)projDirInput.focus();
  loadProjects(false);
}
function closeProjects(skipRestore){
  if(!projModal)return;
  projModal.classList.remove('open');
  projSetBgInert(false);
  projFocusWanted='';
  const back=projTriggerEl;
  projTriggerEl=null;
  if(!skipRestore&&back&&typeof back.focus==='function')back.focus();
}
async function doLinkProject(){
  if(!projDirInput||!projLinkBtn)return;
  if(projLinkBtn.disabled)return; // 关联请求在途:连按回车/重复点不再并发第二次
  const dir=projDirInput.value.trim();
  if(!dir){projSay('请先输入或选择插件目录的绝对路径',true);projDirInput.focus();return}
  projLinkBtn.disabled=true;projSay('正在校验并关联…');
  try{
    const r=await fetch('/api/projects/link',{method:'POST',body:JSON.stringify({dir:dir})});
    const j=await r.json();
    if(!r.ok||!j||!j.ok){
      projSay(((j&&j.error)||('关联失败(HTTP '+r.status+')')),true);
    }else{
      projDirInput.value='';
      const okMsg=j.alreadyLinked?('该目录已在关联列表中('+j.item.slug+')'):('已关联:'+j.item.dir);
      projSay(okMsg);
      const synced=await loadProjects(true);
      if(!synced)projSay(okMsg+',但列表未同步,请稍后重开弹窗刷新',true);
    }
  }catch(e){
    projSay('关联失败:'+(e&&e.message?e.message:e),true);
  }finally{
    projLinkBtn.disabled=false;
  }
}
if(document.getElementById('projectsbtn'))document.getElementById('projectsbtn').onclick=openProjects;
if(projChip)projChip.onclick=openProjects;
if(document.getElementById('projClose'))document.getElementById('projClose').onclick=function(){closeProjects()};
if(projModal)projModal.onclick=function(e){if(e.target===projModal)closeProjects()};
if(projModal)projModal.addEventListener('keydown',function(e){
  if(e.key!=='Tab'||!projModal.classList.contains('open'))return;
  const focusables=Array.prototype.slice.call(projModal.querySelectorAll('button:not(:disabled),input:not(:disabled),[tabindex]:not([tabindex="-1"])'));
  if(!focusables.length)return;
  const first=focusables[0],last=focusables[focusables.length-1];
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
});
if(projLinkBtn)projLinkBtn.onclick=doLinkProject;
if(projDirInput)projDirInput.addEventListener('keydown',function(e){if(e.isComposing||e.keyCode===229)return;if(e.key==='Enter'){e.preventDefault();doLinkProject()}});
if(projPickBtn)projPickBtn.onclick=async function(){
  projPickBtn.disabled=true;projSay('正在打开系统目录选择窗口…');
  try{
    const r=await fetch('/api/projects/pick-dir',{method:'POST',body:'{}'});
    const j=await r.json();
    if(j&&j.ok&&j.dir){
      projDirInput.value=j.dir;
      projSay('已选择目录,点击「关联目录」完成关联');
    }else if(j&&j.ok&&j.canceled){
      projSay('');
    }else{
      projSay((j&&j.error)||'当前环境无法打开系统目录窗口,请直接粘贴路径',true);
      if(projDirInput)projDirInput.focus();
    }
  }catch(e){
    projSay('打开目录选择窗口失败,请直接粘贴路径',true);
  }finally{
    projPickBtn.disabled=false;
  }
};
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&projModal&&projModal.classList.contains('open'))closeProjects()});
loadProjects(true);
// ---------- Agent 底座:OpenCode(内置引擎) / ZCode(外部 CLI) ----------
let baseState={mode:'opencode',zcodeCmd:[],zcode:{found:false,path:''},zcodeBundled:false,nekoRepo:''};
// 用户改过选择/命令还没保存时置脏:晚到的 loadBackend 响应不允许整体覆写(会吃掉用户刚点的底座)
let baseDirty=false;
function renderBackend(){
  document.querySelectorAll('#baselist .baseopt').forEach(el=>el.classList.toggle('cur',el.dataset.m===baseState.mode));
  const inp=document.getElementById('zcodeCmd');
  if(inp&&document.activeElement!==inp)inp.value=(baseState.zcodeCmd||[]).join(' ');
  // N.E.K.O 路径输入框:焦点不在里面才回填,别吃掉用户正在打的字
  const nr=document.getElementById('nekoRepo');
  if(nr&&document.activeElement!==nr)nr.value=baseState.nekoRepo||'';
  const st=document.getElementById('baseStatus');
  if(!st)return;
  // 门禁能力随底座不同,必须如实标出来(issue #5):ZCode 是外部 CLI,权限由它自己管,
  // 工坊的「外发写要你点头」在这条路径上拦不住,只有规则文本在约束
  const gn=document.getElementById('gateNote');
  if(gn){
    if(baseState.mode==='zcode'){
      gn.innerHTML='<b>🛡 外发写确认:当前底座拦不住</b><br>'+
        'ZCode 由它自己的权限系统决定要不要问,工坊收不到询问事件 —— '+
        '「git push / 发 issue / 往外网 POST」这类动作此刻只靠任务书里的规则约束 Agent,不是硬闸。<br>'+
        '要真拦:切到 OpenCode(内置)底座,外发写会弹窗等你点。';
    } else {
      gn.innerHTML='<b>🛡 外发写确认:已生效</b><br>'+
        'OpenCode 引擎下,git push、gh 写操作、发布、往外网 POST 等都会先进确认队列,由你在对话区点「允许/不要」;不点=不执行。';
    }
  }
  // N.E.K.O 探测结果一并亮出来:填没填、找没找到一目了然(check/build 插件都靠它)
  const nekoLine=baseState.nekoRepo
    ?'✅ N.E.K.O:'+esc(baseState.nekoRepo)
    :'⚠️ 未找到 N.E.K.O(插件的 check/build 需要它):在上面的「N.E.K.O 安装路径」里填好,点「保存」(用 Setup.exe 安装的工坊不用挪动文件夹)';
  if(baseState.mode!=='zcode'){st.innerHTML='当前使用内置 OpenCode 引擎,与之前完全一致。<br>'+nekoLine;return}
  const z=baseState.zcode||{};
  const lbl=document.getElementById('baseZcodeLabel');
  if(lbl)lbl.textContent=baseState.zcodeBundled?'ZCode(内置)':'ZCode(外部 CLI)';
  if(baseState.zcodeBundled){st.innerHTML='✅ 使用安装包内置的 ZCode(免安装),模型沿用当前启用的 API;也可在上面填自己的 zcode 命令覆盖。<br>'+nekoLine;return}
  st.innerHTML=z.found
    ? '✅ 已检测到 zcode:'+esc(z.path||'')+'<br>切到 ZCode 后,任务由它执行;模型与密钥在 ZCode 自己的配置里。<br>'+nekoLine
    : '⚠️ 没找到 zcode 命令。先安装 ZCode 命令行版(或把绝对路径填到上面),否则发任务会直接报「找不到文件或命令」。<br>'+nekoLine;
}
async function loadBackend(){
  try{
    const j=await(await fetch('/api/backend')).json();
    if(j&&j.ok){
      if(baseDirty){
        // 已有未保存的用户改动:只补探测信息,保住 mode/zcodeCmd/nekoRepo
        baseState.zcode=j.zcode||{};baseState.zcodeBundled=!!j.zcodeBundled;
      }else{
        baseState={mode:j.mode,zcodeCmd:j.zcodeCmd||[],zcode:j.zcode||{},zcodeBundled:!!j.zcodeBundled,nekoRepo:j.nekoRepo||''};
      }
      renderBackend();
    }
  }catch(e){}
}
document.querySelectorAll('#baselist .baseopt').forEach(el=>{el.onclick=()=>{baseState.mode=el.dataset.m;baseDirty=true;renderBackend();}});
const baseCmdInput=document.getElementById('zcodeCmd');
if(baseCmdInput)baseCmdInput.addEventListener('input',()=>{baseDirty=true});
// N.E.K.O 路径单独记脏:只有用户真的敲过这个输入框,保存才带 nekoRepo 字段。
// 否则初始 GET /api/backend 失败/未返回时输入框是空的,恒发 nekoRepo:'' 会让服务端
// 把 settings.json 里已存的手填路径清掉(回落自动探测)= 用户没碰过却静默丢配置
let nekoRepoDirty=false;
const nekoRepoInput=document.getElementById('nekoRepo');
if(nekoRepoInput)nekoRepoInput.addEventListener('input',()=>{baseDirty=true;nekoRepoDirty=true});
document.getElementById('baseSave').onclick=async()=>{
  const msg=document.getElementById('baseMsg');msg.className='';msg.textContent='保存中…';
  const cmd=document.getElementById('zcodeCmd').value.trim();
  const body={mode:baseState.mode,zcodeCmd:cmd?cmd.split(/\s+/):[]};
  if(nekoRepoDirty&&nekoRepoInput)body.nekoRepo=nekoRepoInput.value.trim();
  try{
    const r=await fetch('/api/backend',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const j=await r.json();
    if(j.ok){
      baseState={mode:j.mode,zcodeCmd:j.zcodeCmd||[],zcode:j.zcode||{},zcodeBundled:!!j.zcodeBundled,nekoRepo:j.nekoRepo||''};
      baseDirty=false;nekoRepoDirty=false;
      renderBackend();
      msg.textContent='✅ 已切换:'+(j.mode==='zcode'?'ZCode':'OpenCode')+(j.warning?' · '+j.warning:'')+(j.mode==='zcode'?'':'');
      if(j.warning)msg.className='bad';
    }else{msg.className='bad';msg.textContent=j.error||'保存失败'}
  }catch(e){msg.className='bad';msg.textContent='保存失败:'+e}
};
loadBackend();

// 分类标签:API / 外观
document.querySelectorAll('.sptab').forEach(tb=>{tb.onclick=()=>{
  document.querySelectorAll('.sptab').forEach(x=>x.classList.remove('on'));
  tb.classList.add('on');
  document.getElementById('tab-api').style.display=tb.dataset.tab==='api'?'':'none';
  document.getElementById('tab-look').style.display=tb.dataset.tab==='look'?'':'none';
  document.getElementById('tab-run').style.display=tb.dataset.tab==='run'?'':'none';
  document.getElementById('tab-base').style.display=tb.dataset.tab==='base'?'':'none';
  if(tb.dataset.tab==='base')loadBackend();
  document.getElementById('tab-mem').style.display=tb.dataset.tab==='mem'?'':'none';
  if(tb.dataset.tab==='mem')loadMem();
  if(tb.dataset.tab==='run')loadTuning();
  document.getElementById('tab-expert').style.display=tb.dataset.tab==='expert'?'':'none';
  if(tb.dataset.tab==='expert')loadExpertsUi();
  document.getElementById('tab-update').style.display=tb.dataset.tab==='update'?'':'none';
  if(tb.dataset.tab==='update')updLoad();
  document.getElementById('tab-sandbox').style.display=tb.dataset.tab==='sandbox'?'':'none';
  if(tb.dataset.tab==='sandbox')sbOpen();
};});
// 专家会诊:读快照 → 画开关与成员名单;开关走 POST /api/experts(开启前服务端会校验确有可用包)
async function loadExpertsUi(){
  const msg=document.getElementById('expertMsg'),list=document.getElementById('expertList'),btn=document.getElementById('expertToggle');
  if(!btn)return;
  btn.disabled=true;btn.textContent='加载中…';
  try{
    const j=await(await fetch('/api/experts')).json();
    expertOn=!!j.enabled;
    if(!expertOn)consultNext=false;
    if(typeof paintConsultChip==='function')paintConsultChip();
    const pack=(j.packs||[])[0];
    btn.textContent=j.enabled?'🟢 已开启,点此关闭':'⚪ 未开启,点此开启';
    btn.disabled=false;
    msg.style.color='';
    msg.textContent=!pack?'没有可用的专家包(experts/ 为空)':(pack.problems&&pack.problems.length?('⚠️ 清单有问题:'+pack.problems[0]):('专家会诊:'+((pack.members||[]).length)+' 名专家'+(j.enabled?' · 已接管任务':'')));
    if(pack&&list){
      const opts=j.apiOptions||[];
      // 每位成员一行:名字/职责 + 开关卡片 + 调用来源选单(数据来自 API 设置)
      const rows=(pack.members||[]).map(function(x){
        const on=x.on!==false;
        let sel='';
        if(opts.length){
          const cur=x.bind?(x.bind.apiId+'::'+x.bind.model):'';
          const groups=opts.map(function(o){
            const ms=(o.models||[]).map(function(m){
              const v=o.id+'::'+m;
              return '<option value="'+esca(v)+'"'+(v===cur?' selected':'')+'>'+esc(o.name)+' · '+esc(m)+(o.enabled?'(当前启用)':'')+'</option>';
            }).join('');
            return '<optgroup label="'+esca(o.name)+' · '+(o.protocol||'openai')+'">'+ms+'</optgroup>';
          }).join('');
          sel='<select class="memapi" data-mem="'+esca(x.id)+'" title="这位专家用哪个 API 的哪个模型出意见" style="max-width:260px;padding:4px 6px;border-radius:8px;border:1px solid var(--border-soft);background:var(--card);color:var(--ink);font-size:12px;font-family:inherit">'+
            '<option value=""'+(cur?'':' selected')+'>跟随当前启用的 API</option>'+groups+'</select>';
        }
        return '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">'+
          '<span class="chip memb" data-mem="'+esca(x.id)+'" data-on="'+(on?'1':'0')+'" title="点一下'+(on?'关闭':'开启')+'这位专家" style="cursor:pointer'+(on?'':';opacity:.45;text-decoration:line-through')+'">'+esc(x.name)+(x.role?' · '+esc(x.role):'')+'</span>'+sel+'</div>';
      }).join('');
      list.innerHTML='<div style="font-size:12.5px;color:var(--ink);font-weight:700;margin-bottom:8px">'+esc(pack.desc||'')+'</div>'+rows+
        '<div style="margin-top:8px;color:var(--muted-2);font-size:11.5px">意见由主 Agent 汇总</div>'+
        '<div style="margin-top:6px;color:var(--muted-2);font-size:11.5px">点成员卡片可单独开启/关闭(划掉的=已关闭);下拉可给每位成员指定用哪套 API 的哪个模型出意见(选项来自 API 设置),不选就跟随当前启用的 API</div>';
    }
  }catch(e){btn.disabled=false;btn.textContent='加载失败,点此重试';msg.textContent=''+e;}
}
document.getElementById('expertToggle').onclick=async()=>{
  const btn=document.getElementById('expertToggle'),msg=document.getElementById('expertMsg');
  btn.disabled=true;const oldTxt=btn.textContent;btn.textContent='切换中…';
  try{
    const j0=await(await fetch('/api/experts')).json();
    const r=await fetch('/api/experts',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:!j0.enabled})});
    const j=await r.json();
    if(j.ok){await loadExpertsUi();}
    else{btn.disabled=false;btn.textContent=oldTxt;msg.style.color='#c0392b';msg.textContent=j.error||'切换失败';}
  }catch(e){btn.disabled=false;btn.textContent=oldTxt;msg.textContent=''+e;}
};
// 单个专家开关:点成员卡片 → POST {member, on} → 重绘
const exListEl=document.getElementById('expertList');
if(exListEl){
  exListEl.addEventListener('click',async function(ev){
    const chip=ev.target&&ev.target.closest?ev.target.closest('.memb'):null;
    if(!chip)return;
    const id=chip.dataset.mem,want=chip.dataset.on!=='1';
    chip.style.pointerEvents='none';
    try{
      const r=await fetch('/api/experts',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({member:id,on:want})});
      const j=await r.json();
      if(!j.ok){const m=document.getElementById('expertMsg');m.style.color='#c0392b';m.textContent=j.error||'切换失败';}
    }catch(e){}
    await loadExpertsUi();
  });
  // 调用来源选单:change → POST /api/experts/model(value="apiId::model",空=跟随默认)
  exListEl.addEventListener('change',async function(ev){
    const sel=ev.target&&ev.target.closest?ev.target.closest('.memapi'):null;
    if(!sel)return;
    const msg=document.getElementById('expertMsg');
    const v=sel.value||'';
    const i=v.indexOf('::');
    const payload={member:sel.dataset.mem,apiId:i<0?'':v.slice(0,i),model:i<0?'':v.slice(i+2)};
    sel.disabled=true;
    try{
      const r=await fetch('/api/experts/model',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
      const j=await r.json();
      if(j.ok){msg.style.color='';msg.textContent=payload.apiId?('✅ 已为该专家指定 '+payload.model):'✅ 已恢复跟随默认';}
      else{msg.style.color='#c0392b';msg.textContent=j.error||'设置失败';}
    }catch(e){msg.style.color='#c0392b';msg.textContent=''+e;}
    await loadExpertsUi();
  });
}
// 长期记忆:读 → 渲染 → 增 / 删 / 启用开关(存服务端 runtime/user-memory.json)
let memState={enabled:true,items:[]};
async function loadMem(){
  try{
    const j=await(await fetch('/api/memory')).json();
    if(j&&j.ok){memState.enabled=j.enabled!==false;memState.items=j.items||[];renderMem();const on=document.getElementById('memOn');if(on)on.checked=memState.enabled;}
  }catch(e){}
}
function renderMem(){
  const box=document.getElementById('memList');if(!box)return;
  if(!memState.items.length){
    box.innerHTML='<div style="padding:10px 12px;border:1px dashed var(--border);border-radius:10px;color:var(--muted-2);font-size:12.5px">还没有记录。把希望长期遵守的偏好写在上面的框里,比如配色、命名、交互习惯。</div>';
    return;
  }
  box.innerHTML=memState.items.map(it=>'<div class="memrow"><div class="memtxt">'+esc(it.text)+'</div><button type="button" class="memdel" data-memdel="'+esca(it.id)+'">删除</button></div>').join('');
}
async function memPost(payload){
  try{
    const r=await fetch('/api/memory',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
    const j=await r.json();
    if(j&&j.ok){memState.enabled=j.enabled!==false;memState.items=j.items||[];renderMem();}
    else if(j&&j.error)alert(j.error);
    return j;
  }catch(err){alert('保存失败:'+err);return null;}
}
document.getElementById('memAdd').onclick=async()=>{
  const inp=document.getElementById('memInput');const v=(inp.value||'').trim();if(!v)return;
  const j=await memPost({action:'add',text:v});if(j&&j.ok)inp.value='';
};
document.getElementById('memInput').addEventListener('keydown',e=>{
  if(e.key==='Enter'&&!e.isComposing){e.preventDefault();document.getElementById('memAdd').click();}
});
document.getElementById('memOn').onchange=e=>memPost({action:'toggle',enabled:e.target.checked});
document.getElementById('memList').addEventListener('click',e=>{
  const d=e.target.closest('[data-memdel]');if(!d)return;
  memPost({action:'delete',id:d.getAttribute('data-memdel')});
});
// 外观:主题切换(立即生效,localStorage 记住;pink 为主题基线,其余挂 theme-* 类)
function applyTheme(t){
  document.body.classList.remove('theme-blue','theme-white','theme-black');
  if(t==='blue'||t==='white'||t==='black')document.body.classList.add('theme-'+t);
  try{localStorage.setItem('wb_theme',t)}catch(e){}
  document.querySelectorAll('.themeopt').forEach(o=>o.classList.toggle('cur',o.dataset.t===t));
}
document.querySelectorAll('.themeopt').forEach(o=>{o.onclick=()=>applyTheme(o.dataset.t);});
// 界面字体与字号:本地先应用(避免闪烁),再从服务端取真值;改动即存 runtime/settings.json
const FONT_PRESETS={
  default:{css:'"Microsoft YaHei",system-ui,sans-serif'},
  nailao:{css:'"奶酪体","NaiLao","幼圆",YouYuan,"Microsoft YaHei",sans-serif'},
  cute:{css:'"可爱体","方正卡通","幼圆",YouYuan,"Comic Sans MS",sans-serif'},
  hengshui:{css:'"衡水体","楷体",KaiTi,STKaiti,"Microsoft YaHei",serif'},
  song:{css:'"宋体",SimSun,serif'},
};
let uiFont='default',uiFontSize=100;
function applyUi(font,size,persist){
  uiFont=FONT_PRESETS[font]?font:'default';
  const n=Number(size);
  uiFontSize=Math.min(130,Math.max(85,Number.isFinite(n)&&n>0?Math.round(n/5)*5:100));
  document.body.style.fontFamily=FONT_PRESETS[uiFont].css;
  const z=uiFontSize/100;
  document.body.style.zoom=z.toFixed(2);
  if(uiFontSize===100){
    document.body.style.width='';
    document.body.style.height='';
  }else{
    // zoom 会把布局放大 z 倍,把宽高先除以 z,放大后正好铺满视口 → 不裁切、不横向溢出
    document.body.style.width='calc(100vw / '+z+')';
    document.body.style.height='calc(100vh / '+z+')';
  }
  const sp=document.getElementById('setpanel');
  if(sp) sp.style.maxHeight=uiFontSize===100?'':'calc(60vh / '+z+')';
  document.querySelectorAll('.fontopt').forEach(o=>o.classList.toggle('cur',o.dataset.f===uiFont));
  const sl=document.getElementById('fontSize');if(sl)sl.value=uiFontSize;
  const lab=document.getElementById('fontSizeVal');if(lab)lab.textContent=uiFontSize+'%';
  try{localStorage.setItem('wb_ui',JSON.stringify({font:uiFont,size:uiFontSize}))}catch(e){}
  if(persist){
    fetch('/api/ui',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({font:uiFont,size:uiFontSize})}).catch(()=>{});
  }
}
(function initUi(){
  try{const c=JSON.parse(localStorage.getItem('wb_ui')||'null');if(c)applyUi(c.font,c.size,false);}catch(e){}
  fetch('/api/ui').then(r=>r.json()).then(j=>{if(j&&j.ok)applyUi(j.font,j.size,false)}).catch(()=>{});
})();
document.querySelectorAll('.fontopt').forEach(o=>{o.onclick=()=>applyUi(o.dataset.f,uiFontSize,true)});
(function(){
  const sl=document.getElementById('fontSize');
  if(!sl)return;
  sl.addEventListener('input',()=>applyUi(uiFont,Number(sl.value),false));
  sl.addEventListener('change',()=>applyUi(uiFont,Number(sl.value),true));
})();
const fsReset=document.getElementById('fontSizeReset');
if(fsReset)fsReset.onclick=()=>applyUi(uiFont,100,true);
// 版本更新:点击 → 弹窗检查(无论结果如何都有反馈) → Windows:问「是/否」→ 是=自动测速选通道 → 弹窗进度条下载 → 自动退出安装;
// Linux 版已暂停更新:只告知发现新版本/暂停更新,不提供安装入口、不引导下载(autoUpdate===false 走这条)
const UPD={timer:null,onOk:null,busy:false,last:null,autoUpdate:null};
const UPD_CACHE_KEY='wb_upd_last';
function updReadCache(){try{return JSON.parse(localStorage.getItem(UPD_CACHE_KEY)||'null')}catch(e){return null}}
function updWriteCache(o){try{localStorage.setItem(UPD_CACHE_KEY,JSON.stringify(o))}catch(e){}}
// 版本行:当前版本 + 最新版本(检查过才显示;进程重启后从缓存补,标注"上次检查")
function updShowLatest(s){
  const lat=document.getElementById('updLatest'),at=document.getElementById('updLatestAt');
  if(!lat)return;
  let ver=s&&s.latest?String(s.latest):'';
  let ts=s&&s.checkedAt?Number(s.checkedAt):0;
  let cached=false;
  if(!ver){const c=updReadCache();if(c&&c.latest){ver=String(c.latest);ts=Number(c.at)||0;cached=true;}}
  if(ver){
    lat.textContent='v'+ver;
    lat.style.color=s&&s.hasUpdate?'#d6336c':'';
    if(at)at.textContent=(cached?'上次检查 ':'检查于 ')+(ts?new Date(ts).toLocaleString():'');
  }else{
    lat.textContent='未检查';
    lat.style.color='';
    if(at)at.textContent='';
  }
}
function updMB(n){return ((Number(n)||0)/1048576).toFixed(1)+' MB'}
function updShowModal(title,html,okText,onOk,cancelText){
  document.getElementById('updTitle').textContent=title;
  document.getElementById('updModalBody').innerHTML=html;
  document.getElementById('updModalBody').style.display='';
  document.getElementById('updProg').style.display='none';
  const go=document.getElementById('updGo'),cancel=document.getElementById('updCancel');
  go.textContent=okText||'知道了';
  cancel.style.display=cancelText?'':'none';
  if(cancelText)cancel.textContent=cancelText;
  if(cancel.dataset)cancel.dataset.dlcancel=''; // 退出「取消下载」模式,回到普通关闭语义
  UPD.onOk=onOk||null;
  document.getElementById('updModal').style.display='flex';
}
function updCloseModal(){document.getElementById('updModal').style.display='none';UPD.onOk=null;}
// 前端也要有超时:后端最坏 18s,这里给 25s,超时就明确报错,绝不无限"检查中…"
async function updApi(body,timeoutMs){
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(),timeoutMs||25000);
  try{
    const r=await fetch('/api/update',body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:ctrl.signal}:{signal:ctrl.signal});
    if(!r.ok){
      // 带出服务端给的人话错误(如 429「任务进行中,完成后再更新」),别只甩 HTTP 状态码
      let m='HTTP '+r.status;
      try{const j=await r.json();if(j&&j.error)m=String(j.error)}catch(e){}
      throw new Error(m);
    }
    return await r.json();
  }catch(e){
    throw e&&e.name==='AbortError'?new Error('请求超时(网络无响应)'):e;
  }finally{clearTimeout(timer)}
}
const UPD_BUSY=['testing','downloading','merging','verifying','extracting','applying'];
function updSrcName(s){return s==='github'?'GitHub':s==='gitee'?'码云镜像':s==='feed'?'测试源':'下载源'}
function updSpeedTxt(s){
  if(!s||!s.speeds)return '';
  const g=Number(s.speeds.github)||0,e=Number(s.speeds.gitee)||0;
  if(!g&&!e)return '';
  return 'GitHub '+(g?updMB(g)+'/s':'不通')+' · 码云 '+(e?updMB(e)+'/s':'不通');
}
const UPD_PHASE_TXT={testing:'🚦 测速中:正在比较 GitHub 与码云谁更快…',downloading:'⬇️ 下载中',merging:'🧩 合并分卷…',verifying:'🔍 校验安装包…',extracting:'📦 解压安装中,工坊即将重启…',applying:'⚙️ 正在安装,工坊即将重启…'};
function updRender(s){
  if(!s)return;
  if(typeof s.autoUpdate==='boolean')UPD.autoUpdate=s.autoUpdate;
  const cur=document.getElementById('updCur');
  if(cur&&s.current)cur.textContent='v'+s.current;
  updShowLatest(s);
  const box=document.getElementById('updBox'),bar=document.getElementById('updBar'),pct=document.getElementById('updPct'),
        ph=document.getElementById('updPhase'),det=document.getElementById('updDetail'),msg=document.getElementById('updMsg');
  const busy=UPD_BUSY.indexOf(s.phase)>=0;
  box.style.display=busy?'':'none';
  const cbx=document.getElementById('updCancelBox');
  if(cbx)cbx.style.display=(busy&&s.phase==='downloading')?'':'none';
  if(busy){
    if(s.phase==='testing'){bar.style.width='40%';bar.style.animation='updInd 1.1s infinite linear';pct.textContent='';}
    else{bar.style.animation='';bar.style.width=(s.percent||0)+'%';pct.textContent=(s.percent||0)+'%';}
    const phTxt=UPD_PHASE_TXT[s.phase]||'处理中…';
    ph.textContent=(s.phase==='downloading'?phTxt+'('+updSrcName(s.source)+')':phTxt)+(s.verified&&(s.phase==='extracting'||s.phase==='applying')?' · ✅ SHA256 已核对':'');
    det.textContent=s.total?updMB(s.received)+' / '+updMB(s.total)+(s.speed?' · '+updMB(s.speed)+'/s':''):updSpeedTxt(s);
    msg.textContent='';
  }else{bar.style.animation='';}
  if(s.phase==='error'){msg.style.color='#c0392b';msg.textContent=(s.autoUpdate===false?'':'更新失败:')+(s.error||'未知错误');}
  else if(s.phase==='done'){msg.style.color='';msg.textContent='已是最新版本';}
}
async function updLoad(){try{updRender(await updApi(null,8000))}catch(e){}}
function updSetBusy(on){
  UPD.busy=on;
  const btn=document.getElementById('updCheck');
  btn.disabled=on;
  btn.style.opacity=on?'.55':'1';
  btn.style.cursor=on?'default':'pointer';
  btn.textContent=on?'检查中…':'检查更新';
}
async function updCheck(){
  if(UPD.busy)return;
  const msg=document.getElementById('updMsg');msg.style.color='';msg.textContent='检查中…';
  updSetBusy(true);
  try{
    const j=await updApi({action:'check'},25000);
    if(j&&typeof j.autoUpdate==='boolean')UPD.autoUpdate=j.autoUpdate;
    if(j&&j.latest)updWriteCache({latest:j.latest,at:Date.now()});
    updRender(j);
    if(!j.ok||j.phase==='error'){
      const why=j.error||'未知错误';
      msg.style.color='#c0392b';msg.textContent='检查失败:'+why;
      if(j.autoUpdate===false){
        // Linux 版已暂停更新:不给「重试」和“检查网络”副文案,免得诱导一遍遍重试
        updShowModal('检查更新失败','<span style="color:#c0392b">'+esc(String(why))+'</span><br><span style="color:var(--muted-2);font-size:12px">Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。</span>','知道了',null);
        return;
      }
      updShowModal('检查更新失败','<span style="color:#c0392b">'+esc(String(why))+'</span><br><span style="color:var(--muted-2);font-size:12px">常见原因:网络不通、代理拦截、GitHub 与码云都不可达。可以稍后重试。</span>','重试',()=>setTimeout(updCheck,50),'关闭');
      return;
    }
    const srcName=j.source==='github'?'GitHub':j.source==='gitee'?'码云镜像':'本地测试源';
    if(j.hasUpdate){
      UPD.last=j;
      msg.textContent='发现新版本 v'+j.latest;
      // 更新说明(updSnapshot 已带 notes):正文渲染,换行转 <br>;esc 先转义再替换,防止说明里的 HTML 被直接注入
      const notesHtml=j.notes?('<div style="margin-top:8px;max-height:170px;overflow:auto;background:var(--tint);border:1px solid var(--border);border-radius:10px;padding:8px 12px;font-size:12px;line-height:1.7">'+esc(String(j.notes)).replace(/\\r?\\n/g,'<br>')+'</div>'):'';
      // 版本号来自远端清单(j.current / j.latest),同样先转义再拼进弹窗(数据不可信,不能原样当 HTML)
      const curTxt=esc(String(j.current)),latTxt=esc(String(j.latest));
      if(j.autoUpdate===false){
        // Linux 版已暂停更新:只告知发现新版本,不给「是,立即安装」,也不写测速下载/自动退出重启
        updShowModal('发现新版本',
          '当前版本 v'+curTxt+' → 最新版本 <b>v'+latTxt+'</b>'+(notesHtml?'<br><b>更新说明:</b>'+notesHtml:'')+
          '<br>Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。',
          '知道了',null);
      }else{
        updShowModal('发现新版本',
          '当前版本 v'+curTxt+' → 最新版本 <b>v'+latTxt+'</b>,不是最新版哦~'+(notesHtml?'<br><b>更新说明:</b>'+notesHtml:'')+'<br>要现在安装更新吗?<br>来源:'+srcName+
          '<br><span style="color:var(--muted-2);font-size:12px">点「是」会自动测速选更快的通道下载;更新时工坊会自动退出并重启;runtime(密钥/会话/记忆)与 workspace(插件项目)都会保留。</span>',
          '是,立即安装',updStart,'否');
      }
    }else{
      msg.textContent='已是最新版本(v'+j.current+')';
      updShowModal('已是最新版本',
        '当前 v'+esc(String(j.current))+',已是最新。<br>来源:'+srcName+' · 检查时间 '+new Date().toLocaleTimeString()+
        (j.autoUpdate===false
          ?'<br><span style="color:var(--muted-2);font-size:12px">Linux 版已暂停更新,当前版本可以照常使用。</span>'
          :'<br><span style="color:var(--muted-2);font-size:12px">有新版本发布时,这里会提示并可以一键升级。</span>'),
        '知道了',null);
    }
  }catch(e){
    const why=e.message||'检查失败';
    msg.style.color='#c0392b';msg.textContent='检查失败:'+why;
    if(UPD.autoUpdate===false){
      updShowModal('检查更新失败','<span style="color:#c0392b">'+esc(String(why))+'</span><br><span style="color:var(--muted-2);font-size:12px">Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。</span>','知道了',null);
    }else{
      updShowModal('检查更新失败','<span style="color:#c0392b">'+esc(String(why))+'</span><br><span style="color:var(--muted-2);font-size:12px">请检查网络后重试。</span>','重试',()=>setTimeout(updCheck,50),'关闭');
    }
  }finally{
    updSetBusy(false);
  }
}
// 弹窗进度:点「是」后弹窗不关,原地变成进度框(测速 → 下载进度条 → 自动安装)
function updModalBegin(latest){
  document.getElementById('updTitle').textContent='正在更新到 v'+(latest||'');
  document.getElementById('updModalBody').style.display='none';
  document.getElementById('updProg').style.display='';
  document.getElementById('updMPhase').textContent=UPD_PHASE_TXT.testing;
  document.getElementById('updMSpeed').style.display='none';
  const bar=document.getElementById('updMBar');
  bar.style.animation='updInd 1.1s infinite linear';bar.style.width='40%';
  document.getElementById('updMDetail').textContent='';
  document.getElementById('updMPct').textContent='';
  document.getElementById('updGo').style.display='none';
  const mcb=document.getElementById('updCancel');
  mcb.style.display='none';
  if(mcb.dataset)mcb.dataset.dlcancel='';
  document.getElementById('updModal').style.display='flex';
}
function updModalProgress(s){
  const modal=document.getElementById('updModal');
  if(!modal||getComputedStyle(modal).display==='none')return; // 用户中途关掉弹窗就只看页签进度,别强行弹回
  const phTxt=UPD_PHASE_TXT[s.phase]||'处理中…';
  document.getElementById('updMPhase').textContent=(s.phase==='downloading'?phTxt+'('+updSrcName(s.source)+')':phTxt)+(s.verified&&(s.phase==='extracting'||s.phase==='applying')?' · ✅ SHA256 已核对':'');
  // 下载中给出取消键:中止当前下载(换源重试由用户决定,状态复位后可重新点检查更新)
  const mCancel=document.getElementById('updCancel');
  if(mCancel){
    const can=s.phase==='downloading';
    mCancel.style.display=can?'':'none';
    if(can)mCancel.textContent='取消下载';
    if(mCancel.dataset)mCancel.dataset.dlcancel=can?'1':'';
  }
  const spd=document.getElementById('updMSpeed');
  const st=updSpeedTxt(s);
  if(st&&s.phase!=='extracting'&&s.phase!=='applying'){spd.textContent='通道测速:'+st;spd.style.display='';}
  else spd.style.display='none';
  const bar=document.getElementById('updMBar');
  if(s.phase==='testing'){bar.style.animation='updInd 1.1s infinite linear';bar.style.width='40%';}
  else{bar.style.animation='';bar.style.width=(s.percent||0)+'%';}
  document.getElementById('updMDetail').textContent=s.total?updMB(s.received)+' / '+updMB(s.total)+(s.speed?' · '+updMB(s.speed)+'/s':''):'';
  document.getElementById('updMPct').textContent=s.phase==='downloading'?((s.percent||0)+'%'):'';
}
function updRenderModal(s){
  if(!s)return;
  if(UPD_BUSY.indexOf(s.phase)>=0)updModalProgress(s);
  else if(s.phase==='error'){
    const why=s.error||'未知错误';
    if(s.autoUpdate===false){
      // Linux 版已暂停更新:只展示暂停说明与后端原因,不给「重试」和“检查网络”副文案
      updShowModal('Linux 版已暂停更新','<span style="color:#c0392b">'+esc(String(why))+'</span><br><span style="color:var(--muted-2);font-size:12px">当前版本可以照常使用,无需下载或安装更新。</span>','知道了',null);
    }else{
      // 后端 error 文案已带原因与下一步(如更新被沙箱占用挡下:等它结束后再点「重试」);这里不再写「重新测速/检查网络」误导下一步
      updShowModal('更新失败','<span style="color:#c0392b">'+esc(String(why))+'</span><br><span style="color:var(--muted-2);font-size:12px">可以点「重试」再试一次;还是不行请稍后再来。</span>','重试',()=>setTimeout(updStart,50),'关闭');
    }
  }
  else if(s.phase==='done'){updCloseModal();}
}
function updStart(){
  // 不关弹窗:确认后弹窗立刻进入进度模式,随后由轮询驱动
  updModalBegin(UPD.last&&UPD.last.latest);
  updApi({action:'start'},15000).then(j=>{updRender(j);if(j&&UPD_BUSY.indexOf(j.phase)>=0)updModalProgress(j);}).catch(e=>{
    // 429(任务进行中)等启动失败要给出说法,别让弹窗停在进度态装死
    const why=(e&&e.message)||'启动更新失败';
    const umsg=document.getElementById('updMsg');
    if(umsg){umsg.style.color='#c0392b';umsg.textContent=why}
    updShowModal('暂时不能更新','<span style="color:#c0392b">'+esc(String(why))+'</span><br><span style="color:var(--muted-2);font-size:12px">等当前任务完成后,回这里点「检查更新」重试即可。</span>','知道了',null);
  });
  if(UPD.timer)clearInterval(UPD.timer);
  UPD.timer=setInterval(async()=>{
    try{
      const j=await updApi(null,5000);updRender(j);updRenderModal(j);
      if(UPD_BUSY.indexOf(j.phase)<0){clearInterval(UPD.timer);UPD.timer=null;}
    }catch(e){/* 安装时进程退出,轮询自然失败 */}
  },600);
}
updLoad();
document.getElementById('updCheck').onclick=updCheck;
document.getElementById('updGo').onclick=()=>{const fn=UPD.onOk;updCloseModal();if(fn)fn();};
// 「取消下载」模式:先叫后端中止当前下载,再关弹窗;普通模式就是关闭
document.getElementById('updCancel').onclick=async()=>{
  const c=document.getElementById('updCancel');
  if(c.dataset&&c.dataset.dlcancel==='1'){
    c.disabled=true;
    try{await updApi({action:'cancel'},8000)}catch(e){}
    c.disabled=false;
  }
  updCloseModal();
};
// 页签进度区(设置面板内)的取消键:弹窗被关掉时下载仍在跑,这里也能中止
document.getElementById('updCancelBox').onclick=async()=>{
  const c=document.getElementById('updCancelBox');
  c.disabled=true;c.textContent='取消中…';
  try{await updApi({action:'cancel'},8000)}catch(e){}
  c.disabled=false;c.style.display='none';c.textContent='✕ 取消下载';
};
document.getElementById('updModal').onclick=e=>{if(e.target.id==='updModal')updCloseModal();};
// 严格校验开关(读后端状态,切换立即生效)
(async()=>{try{const j=await(await fetch('/api/strict')).json();document.getElementById('strictToggle').checked=!!j.strictVerify;}catch(e){}})();
document.getElementById('strictToggle').onchange=async e=>{
  try{
    const r=await fetch('/api/strict',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({strictVerify:e.target.checked})});
    const j=await r.json();
    if(j.ok){e.target.checked=j.strictVerify;}
  }catch(err){e.target.checked=!e.target.checked;}
};
// 运行参数(任务超时 / 无响应超时 / 重试次数 / 重试间隔):读后端 → 填输入;保存或恢复默认即生效
const TUNE_DEFAULTS={retryMax:2,retryDelaySec:3,timeoutSec:1500,stallTimeoutSec:360};
const TUNE_KEYS=['timeoutSec','stallTimeoutSec','retryMax','retryDelaySec'];
async function loadTuning(){
  try{
    const j=await(await fetch('/api/retry')).json();
    if(j&&j.ok){for(const k of TUNE_KEYS){const el=document.getElementById(k);if(el&&j[k]!==undefined)el.value=j[k];}}
  }catch(e){}
}
loadTuning();
async function saveTuning(payload,okText){
  const msg=document.getElementById('tuneMsg');
  try{
    const r=await fetch('/api/retry',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
    const j=await r.json();
    if(j&&j.ok){
      for(const k of TUNE_KEYS){const el=document.getElementById(k);if(el&&j[k]!==undefined)el.value=j[k];}
      msg.textContent=okText||'已保存';setTimeout(()=>{if(msg.textContent===(okText||'已保存'))msg.textContent='';},1800);
    }else msg.textContent=(j&&j.error)||'保存失败';
  }catch(e){msg.textContent='连接出错';}
}
// 思考强度(输入框下方长条滑杆):拖动即存,失败回滚到上一档
const THINK_VALUES=['auto','none','low','medium','high','xhigh'];
const THINK_LABELS=['自动','关','低','中','高','最高'];
const thinkRange=document.getElementById('thinkRange'),thinkVal=document.getElementById('thinkVal');
let thinkCur=0;
function paintThink(){
if(!thinkRange||!thinkVal)return;
const fill=document.getElementById('thinkfill');
thinkVal.textContent=THINK_LABELS[thinkCur]||'自动';
thinkVal.style.color=thinkCur===0?'var(--muted-2)':'var(--pink-d)';
const pct=thinkCur/5*100;
if(fill){
  fill.style.width=pct+'%';
  // 思考开启(低/中/高/最高)底流与流星才动;档位越高越快(自动/关静止)。--flow-dur 挂在 #thinkbar:底流带(#thinkfill 后代)与流星层(#thinkmeteor 后代)都能继承
  const on=thinkCur>=2;
  fill.classList.toggle('flow',on);
  const bar=document.getElementById('thinkbar');
  if(on&&bar)bar.style.setProperty('--flow-dur',([0,0,'1.3s','0.9s','0.6s','0.4s'][thinkCur]||'0.9s'));
}
}
async function loadThink(){
  try{
    const j=await(await fetch('/api/think')).json();
    if(j&&j.ok){const i=THINK_VALUES.indexOf(j.level);thinkCur=i<0?0:i;if(thinkRange)thinkRange.value=String(thinkCur);paintThink();}
  }catch(e){}
}
loadThink();
if(thinkRange){
  thinkRange.addEventListener('input',()=>{thinkCur=Number(thinkRange.value)||0;paintThink();});
  thinkRange.addEventListener('change',async()=>{
    const next=THINK_VALUES[Number(thinkRange.value)||0];
    const prev=THINK_VALUES[thinkCur]||'auto';
    try{
      const r=await fetch('/api/think',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({level:next})});
      const j=await r.json();
      if(!j||!j.ok)throw new Error((j&&j.error)||'保存失败');
      paintThink();
    }catch(e){
      const back=THINK_VALUES.indexOf(prev);
      thinkCur=back<0?0:back;
      if(thinkRange)thinkRange.value=String(thinkCur);
      paintThink();
      thinkVal.textContent='保存失败';
      setTimeout(paintThink,1500);
    }
  });
}
// ---------- 快捷切换模型(thinkrow 行尾 chip):平时显示当前模型 id,点开弹按 API 分组的模型菜单 ----------
const modelChip=document.getElementById('modelChip'),modelPop=document.getElementById('modelPop');
let apiSnapshot=null;   // 最近一次 GET /api/apis 的结果(开 popover 时都会重拉)
let modelBusy=false;    // 切换请求在途:锁住 chip 与菜单行,防连点双切
function syncModelChip(j){
  if(!modelChip)return;
  const en=j&&Array.isArray(j.items)?j.items.find(function(x){return x.id===j.enabledId}):null;
  if(!en){modelChip.textContent='未配置模型';modelChip.title='点击切换模型(还没启用任何 API)';return}
  noteApiMeta(en.protocol,en.baseURL);
  modelChip.textContent=en.modelID||'';
  modelChip.title=(en.name?en.name+' · ':'')+(en.modelID||'')+'(点击切换模型)';
}
async function fetchApiSnapshot(){
  try{
    const j=await(await fetch('/api/apis')).json();
    if(j&&Array.isArray(j.items)){apiSnapshot=j;syncModelChip(j);return j}
  }catch(e){}
  return null;
}
let modelFlashTimer=null; // flash 提示的自动关闭定时器:重开/关闭菜单前先撤销,防止到点把正在浏览的菜单关掉
function closeModelPop(){
  if(!modelPop)return;
  if(modelFlashTimer){clearTimeout(modelFlashTimer);modelFlashTimer=null}
  modelPop.classList.remove('open');
  if(modelChip)modelChip.setAttribute('aria-expanded','false');
}
function popMsg(text,bad){
  if(!modelPop)return;
  const old=modelPop.querySelector('.mp-msg');
  if(old)old.remove();
  const d=document.createElement('div');
  d.className='mp-msg'+(bad?' bad':'');
  d.textContent=String(text||'');
  modelPop.insertBefore(d,modelPop.firstChild);
}
let mpExpandedApi=null; // 折叠态:当前展开的 API(手风琴单开);null=下次渲染取「使用中」
function renderModelPop(j){
  if(!modelPop)return;
  modelPop.innerHTML='';
  if(!j){popMsg('模型列表加载失败,稍后再试',true);return}
  if(!j.items.length){popMsg('还没有配置 API:到 设置 → 🔌 API 里添加一套,再回来快捷切换');return}
  if(mpExpandedApi===null)mpExpandedApi=j.enabledId||''; // 默认展开使用中的 API,其余只显备注名
  for(const a of j.items){
    const g=document.createElement('div');g.className='mp-g'+(a.id===mpExpandedApi?'':' closed');
    const h=document.createElement('div');h.className='mp-h';
    const arr=document.createElement('span');arr.className='mp-arr';arr.textContent='▾';
    h.appendChild(arr);
    const hn=document.createElement('span');hn.className='mp-name';hn.textContent=a.name||a.modelID;hn.title=a.name||a.modelID;
    h.appendChild(hn);
    if(a.id===j.enabledId){
      const c=document.createElement('span');c.className='mp-cur';c.textContent='使用中';
      h.appendChild(c);
    }
    h.onclick=function(){ // 点组头=展开该 API 的模型;再点已展开的=收起
      mpExpandedApi=(mpExpandedApi===a.id?'':a.id);
      renderModelPop(j);
    };
    g.appendChild(h);
    const models=Array.isArray(a.models)&&a.models.length?a.models:[a.modelID];
    for(const m of models){
      const it=document.createElement('button');
      it.type='button';it.className='mp-item'+(a.id===j.enabledId&&m===a.modelID?' cur':'');
      it.textContent=m;it.title=m;
      it.onclick=async()=>{await switchModel(a.id,m)};
      g.appendChild(it);
    }
    modelPop.appendChild(g);
  }
  const curRow=modelPop.querySelector('.mp-item.cur');
  if(curRow)curRow.scrollIntoView({block:'nearest'});
}
async function openModelPop(){
  if(!modelPop||modelChip.disabled)return;
  if(modelFlashTimer){clearTimeout(modelFlashTimer);modelFlashTimer=null}
  modelPop.classList.add('open');
  modelChip.setAttribute('aria-expanded','true');
  popMsg('加载中…');
  mpExpandedApi=null; // 每次打开重置:默认只展开「使用中」的 API
  renderModelPop(await fetchApiSnapshot());
}
async function switchModel(apiId,model){
  if(modelBusy)return;
  modelBusy=true;
  if(modelChip){modelChip.disabled=true;modelChip.textContent='⏳';}
  if(modelPop)modelPop.querySelectorAll('.mp-item').forEach(function(x){x.disabled=true});
  try{
    const r=await fetch('/api/model/switch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({apiId:apiId,model:model})});
    const j=await r.json();
    if(j&&j.ok){
      await fetchApiSnapshot();            // 重拉:chip 文本/当前模型高亮都取最新
      await loadCtxLimit();                // 跨 API 的单独上下文窗口不同,上下文环刻度也要跟着换(loadCtxLimit 注释:切 API 也走这里)
      closeModelPop();
      if(j.warning)flashModelMsg(j.warning);
    }else{
      popMsg(j&&j.error?j.error:'切换失败',true);   // 失败:popover 不关,错误就地展示
      syncModelChip(apiSnapshot);
    }
  }catch(e){
    popMsg('连接出错:'+(e&&e.message?e.message:e),true);
    syncModelChip(apiSnapshot);
  }
  if(modelPop)modelPop.querySelectorAll('.mp-item').forEach(function(x){x.disabled=false});
  if(modelChip)modelChip.disabled=false;
  modelBusy=false;
}
function flashModelMsg(text){
  if(!modelPop)return;
  if(modelFlashTimer){clearTimeout(modelFlashTimer);modelFlashTimer=null}
  modelPop.innerHTML='';
  popMsg(text);
  modelPop.classList.add('open');
  modelFlashTimer=setTimeout(closeModelPop,2600);
}
if(modelChip&&modelPop){
  modelChip.onclick=()=>{
    if(modelPop.classList.contains('open'))closeModelPop();
    else openModelPop();
  };
  // popover 外点击 / ESC 关闭
  document.addEventListener('pointerdown',function(e){
    if(!modelPop.classList.contains('open'))return;
    if(modelPop.contains(e.target)||modelChip.contains(e.target))return;
    closeModelPop();
  });
  document.addEventListener('keydown',function(e){
    if(e.key==='Escape')closeModelPop();
  });
  fetchApiSnapshot();
}
// ---------- 用量统计(左下角「📊 用量统计」:总用量 + 按对话/日期/模型 + 近 7/30 天柱状趋势) ----------
// PAGE 是模板字面量:这里不用反引号模板串,一律单引号拼接,避免换行符转义坑
const usageModal=document.getElementById('usageModal'),usageBody=document.getElementById('usageBody'),usageBtn=document.getElementById('usagebtn');
let usageData=null,usageTab='date',usageWin=7;
function closeUsage(){if(usageModal)usageModal.classList.remove('open')}
function usageTabBtn(t,label){return '<button type="button" class="utab'+(usageTab===t?' on':'')+'" data-t="'+t+'">'+label+'</button>'}
function renderUsage(){
  if(!usageBody||!usageData)return;
  const t=usageData.total||{};
  const ex=(t.expert&&typeof t.expert==='object')?t.expert:{};
  const exUnknown=Number(ex.unknown)||0;
  // 会诊 Token 单列:已含在总用量里(不另加);拿不到用量时写「未统计」,不显示成真的用了 0
  const exTxt=(exUnknown>0&&!(Number(ex.tokens)>0))?'未统计':(fmtTok(ex.tokens||0)+(exUnknown>0?'(另有 '+exUnknown+' 项未统计)':''));
  let h='<div class="usum">'
    +'<span class="pill">总用量<b>'+fmtTok(t.tokens||0)+'</b></span>'
    +'<span class="pill" title="专家会诊用量:已包含在总用量里,不重复相加">会诊 Token<b>'+exTxt+'</b></span>'
    +'<span class="pill">计费消息<b>'+(t.messages||0)+'</b></span>'
    +'<span class="pill">输入<b>'+fmtTok(t.input||0)+'</b></span>'
    +'<span class="pill">输出<b>'+fmtTok(t.output||0)+'</b></span>'
    +(t.reasoning?'<span class="pill">含思考<b>'+fmtTok(t.reasoning)+'</b></span>':'')
    +'</div>';
  h+='<div class="utabs">'+usageTabBtn('conversation','按对话')+usageTabBtn('date','按日期')+usageTabBtn('model','按模型')+'</div>';
  let rows=[];
  if(usageTab==='conversation')rows=(usageData.byConversation||[]).map(function(r){return{n:(r.archived?'[已归档] ':'')+r.title,v:r.tokens}});
  else if(usageTab==='model')rows=(usageData.byModel||[]).map(function(r){return{n:r.model==='未记录'?'(历史·未记录)':r.model,v:r.tokens}});
  else rows=(usageData.byDate||[]).slice().reverse().map(function(r){return{n:r.day,v:r.tokens}});
  const mx=Math.max.apply(null,rows.map(function(r){return r.v}).concat([1]));
  h+='<div>';
  if(!rows.length)h+='<div class="umsg">还没有用量数据:发起一次任务后这里就有统计了</div>';
  rows.slice(0,60).forEach(function(r){
    h+='<div class="urow"><span class="n" title="'+esc(String(r.n))+'">'+esc(String(r.n))+'</span><span class="bar"><i style="width:'+Math.max(2,Math.round(r.v/mx*100))+'%"></i></span><span class="v">'+fmtTok(r.v)+'</span></div>';
  });
  h+='</div>';
  // 柱状趋势:近 usageWin 天,缺的天补零;柱高=当日/最大值;左侧补 Y 轴刻度(max、3/4、1/2、1/4、0,max=0 全显 0),图区叠同档虚线网格;悬停出 tooltip 卡片(替代原生 title)
  const byD={};(usageData.byDate||[]).forEach(function(r){byD[r.day]={tokens:r.tokens||0,messages:r.messages||0,expertTokens:r.expertTokens||0}});
  const days=[];const now=new Date();const p2=function(n){return(n<10?'0':'')+n};
  for(let i=usageWin-1;i>=0;i--){const d=new Date(now.getFullYear(),now.getMonth(),now.getDate()-i);
    days.push(d.getFullYear()+'-'+p2(d.getMonth()+1)+'-'+p2(d.getDate()));}
  const dv=function(d){return byD[d]?byD[d].tokens:0};
  const mx0=Math.max.apply(null,days.map(dv).concat([0]));
  const dm=Math.max(1,mx0);
  let ticks=[mx0,Math.round(mx0*3/4),Math.round(mx0/2),Math.round(mx0/4),0];
  // 倒着比相邻档:极小峰值取整会撞档(如 [1,1,1,0,0])→退成 max/0 两档,免得轴上同值标签连排;
  // 别用「小于号紧跟字母」的循环条件写法:页脚解析器把页内 JS 当 HTML 文本扫,会被当成标签吞掉
  for(let i=ticks.length-1;i>0;i--){if(ticks[i]===ticks[i-1]){ticks=[mx0,0];break}}
  let peakDay='';let wsum=0;
  days.forEach(function(d){wsum+=dv(d);if(dv(d)>0&&dv(d)===mx0&&!peakDay)peakDay=d;});
  h+='<div style="margin-top:14px"><b style="font-size:13px">近 '+usageWin+' 天趋势</b>'
    +'<div class="utoggle"><button type="button" class="'+(usageWin===7?'on':'')+'" data-w="7">7 天</button><button type="button" class="'+(usageWin===30?'on':'')+'" data-w="30">30 天</button></div>'
    +'<div class="uchartrow"><div class="uaxisy">';
  ticks.forEach(function(tv,i){h+='<span style="top:'+Math.round(i/(ticks.length-1)*100)+'%">'+fmtTok(tv)+'</span>';});
  h+='</div><div class="uchartcol"><div class="uchart">';
  ticks.forEach(function(tv,i){h+='<div class="ugrid" style="top:'+Math.round(i/(ticks.length-1)*100)+'%"></div>';});
  days.forEach(function(d){const v=dv(d);
    h+='<div class="col" data-day="'+d+'"><i class="'+(v?'':'zero')+'" style="height:'+Math.max(2,Math.round(v/dm*100))+'%"></i></div>';});
  h+='</div><div class="uaxis">';
  const step=usageWin===7?1:5;
  days.forEach(function(d,i){h+='<span>'+(i%step===0?d.slice(5):'')+'</span>';});
  h+='</div></div></div></div>';
  usageBody.innerHTML=h;
  usageBody.querySelectorAll('.utab').forEach(function(b){b.onclick=function(){usageTab=b.dataset.t;renderUsage();}});
  usageBody.querySelectorAll('.utoggle button').forEach(function(b){b.onclick=function(){usageWin=Number(b.dataset.w)||7;renderUsage();}});
  // 柱子悬停 tooltip:完整日期/当日 tokens/当日消息数/占窗口百分比/峰值标记;左右夹在图区内不溢出,tooltip 每次随渲染重建(挂在最新 .uchart 上)
  const chartEl=usageBody.querySelector('.uchart');
  if(chartEl){
    const tip=document.createElement('div');tip.className='utip';chartEl.appendChild(tip);
    const hideTip=function(){tip.style.display='none'};
    const showTip=function(col){
      const day=col.dataset.day;const rec=byD[day]||{tokens:0,messages:0};
      const pct=wsum>0?Math.round(rec.tokens/wsum*100):0;
      tip.innerHTML='<b>'+day+'</b><br>'+fmtTok(rec.tokens)+' tokens · '+(rec.messages||0)+' 条消息'
        +(rec.expertTokens?' · 会诊 '+fmtTok(rec.expertTokens):'')
        +'<br>占近 '+usageWin+' 天 '+pct+'%'+(day===peakDay?' <span class="upeak">★ 峰值</span>':'');
      tip.style.display='block';
      const cr=chartEl.getBoundingClientRect(),cc=col.getBoundingClientRect();
      let left=cc.left-cr.left+cc.width/2-tip.offsetWidth/2;
      const maxL=cr.width-tip.offsetWidth-2;
      if(left<2)left=2;
      if(left>maxL)left=Math.max(2,maxL);
      tip.style.left=left+'px';
      const bar=col.querySelector('i');const bt=bar?bar.getBoundingClientRect().top:cc.top;
      let top=bt-cr.top-tip.offsetHeight-6;
      if(top<2)top=2;
      tip.style.top=top+'px';
    };
    chartEl.querySelectorAll('.col').forEach(function(col){
      col.addEventListener('mouseenter',function(){showTip(col)});
      col.addEventListener('mouseleave',hideTip);
    });
  }
}
async function openUsage(){
  if(!usageModal)return;
  usageModal.classList.add('open');
  usageBody.innerHTML='<div class="umsg">加载中…</div>';
  try{
    const r=await fetch('/api/usage/stats');
    const j=await r.json();
    if(j&&j.ok){usageData=j;renderUsage();}
    else usageBody.innerHTML='<div class="umsg">加载失败:'+(j&&j.error||r.status)+'</div>';
  }catch(e){usageBody.innerHTML='<div class="umsg">连接出错:'+e+'</div>';}
}
if(usageBtn){
  usageBtn.onclick=openUsage;
}
if(usageModal){
  document.getElementById('usageClose').onclick=closeUsage;
  usageModal.addEventListener('click',function(e){if(e.target===usageModal)closeUsage();});
  document.addEventListener('keydown',function(e){if(e.key==='Escape'&&usageModal.classList.contains('open'))closeUsage();});
}
// 手动压缩当前会话(左下角,和「查看已归档」同位;平时靠自动压缩,这里只是兜底)
const compactSideBtn=document.getElementById('compactSide');
if(compactSideBtn)compactSideBtn.onclick=async()=>{
  const btn=compactSideBtn;
  if(!curSession){btn.textContent='🗜 先在左侧选一个会话';setTimeout(()=>{btn.textContent='🗜 压缩上下文'},2500);return}
  btn.disabled=true;btn.textContent='🗜 压缩中…';
  try{
    const r=await fetch('/api/sessions/'+curSession+'/compact',{method:'POST'});
    const j=await r.json();
    if(j.ok&&j.compact){
      btn.textContent='✅ 已压缩 '+fmtCtx(j.compact.before)+'→~'+fmtCtx(j.compact.after);
      await loadCurrent();refreshList();
    }else if(j.ok){btn.textContent='✅ 会话还不够长,不用压缩';}
    else{btn.textContent='⚠️ '+(j.error||'压缩失败');}
  }catch(e){btn.textContent='⚠️ 压缩失败'}
  setTimeout(()=>{btn.textContent='🗜 压缩上下文';btn.disabled=false;},2800);
};
document.getElementById('tuneSave').onclick=()=>{
  const v={};for(const k of TUNE_KEYS)v[k]=Number(document.getElementById(k).value);
  saveTuning(v);
};
document.getElementById('tuneReset').onclick=()=>saveTuning(TUNE_DEFAULTS,'已恢复默认');
// 上下文容量设置:读后端设置 → 填 K 数;预设/保存即生效,底部容量环跟随
loadCtxLimit();
async function saveCtx(){
  const k=Number(document.getElementById('ctxInput').value);
  if(!k||k<=0)return;
  try{
    const r=await fetch('/api/context',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({contextLimit:Math.round(k*1000)})});
    const j=await r.json();
    if(j.ok){ctxLimit=j.effectiveLimit||j.contextLimit;ctxSource=j.source||'global';ctxApiName=j.apiName||'';updateCtxBar();}
  }catch(e){}
}
document.getElementById('ctxSave').onclick=saveCtx;
document.querySelectorAll('.ctxpreset').forEach(btn=>{btn.onclick=()=>{document.getElementById('ctxInput').value=Math.round(Number(btn.dataset.ctx)/1000);saveCtx();};});
// 服务商预设 chips(设置面板):点一下填好添加表单
(function(){
  const box=document.getElementById('apiPresets');if(!box)return;
  for(const p of PRESETS){
    const c=document.createElement('span');c.className='chip';c.style.cursor='pointer';c.textContent=p.label;
    c.onclick=()=>{
      // 只填服务商地址;协议保持当前选择(默认 OpenAI 兼容),模型 ID 不代填
      if(p.protocol&&p.protocol!=='openai'&&document.getElementById('apiProto').value!==p.protocol)document.getElementById('apiProto').value=p.protocol;
      document.getElementById('apiURL').value=p.baseURL;
      if(!document.getElementById('apiName').value.trim())document.getElementById('apiName').value=p.label;
      const m=document.getElementById('apiMsg');m.className='';m.textContent='已填好「'+p.label+'」的服务地址;密钥和模型名称请到 '+p.keyHost+' 查看(模型名照官网文档填,保存并启用时会测连通性)';
    };
    box.appendChild(c);
  }
})();
try{applyTheme(localStorage.getItem('wb_theme')||'pink')}catch(e){}
async function loadApis(){
  const j=await(await fetch('/api/apis')).json();apilist.innerHTML='';
  if(!j.items.length){apilist.innerHTML='<div class="apirow"><span class="ad">还没有配置,在下方添加第一套 API</span></div>';return}
  for(const a of j.items){
    if(a.id===j.enabledId)noteApiMeta(a.protocol,a.baseURL);
    const d=document.createElement('div');d.className='apirow'+(a.id===j.enabledId?' cur':'');
    const ownCtx=a.contextLimit?fmtCtx(a.contextLimit):('跟随全局 '+fmtCtx(j.globalContextLimit||128000));
    d.innerHTML='<span class="an">'+esc(a.name||a.modelID)+'</span><span class="ad">'+esc(a.protocol&&a.protocol!=='openai'?a.protocol+' · ':'')+esc(a.baseURL)+' · '+esc(a.modelID)+((a.models&&a.models.length>1)?' <span title="这套 API 下的全部模型: '+esca(a.models.join(' / '))+'">(+'+(a.models.length-1)+' 个备用模型)</span>':'')+' · 密钥…'+esc(a.keyTail)+'</span>'
      +'<span class="ctxchip" title="点击设置这套 API 的上下文窗口">🧠 '+esc(ownCtx)+'</span>'
      +(a.id===j.enabledId?'<button disabled>使用中</button>':'<button class="use">启用</button>')
      +'<button class="edit">编辑</button>'
      +'<button class="del">删除</button>';
    d.querySelector('.ctxchip')?.addEventListener('click',async e=>{
      e.stopPropagation();
      const cur=a.contextLimit?Math.round(a.contextLimit/1000):'';
      const input=prompt('这套 API 的上下文窗口(K tokens);留空 = 跟随全局默认 '+Math.round((j.globalContextLimit||128000)/1000)+'K:',cur);
      if(input===null)return;
      const k=Number(String(input).trim());
      const body=String(input).trim()===''?{contextLimit:null}:{contextLimit:Math.round(k*1000)};
      if(String(input).trim()!==''&&(!k||k<=0)){alert('填 K 数,比如 128 或 200;留空表示跟随全局');return}
      try{
        const r=await fetch('/api/apis/'+a.id+'/context',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
        const jj=await r.json();
        const msg=document.getElementById('apiMsg');
        if(jj.ok){msg.className='';msg.textContent='✅ 上下文窗口已更新';loadApis();loadCtxLimit();}
        else{msg.className='bad';msg.textContent=jj.error||'设置失败'}
      }catch(err){alert('设置失败:'+err)}
    });
    d.querySelector('.use')?.addEventListener('click',async e=>{
      const btn=e.target;btn.disabled=true;btn.textContent='切换中…';
      const msg=document.getElementById('apiMsg');
      try{
        const r=await fetch('/api/apis/'+a.id,{method:'POST'});
        const j=await r.json();
        if(j.ok){msg.className='';msg.textContent='✅ 已启用'+(j.warning?'(注意:'+j.warning+')':'');loadApis();loadCtxLimit();}
        else{msg.className='bad';msg.textContent=j.error||'切换失败';btn.disabled=false;btn.textContent='启用';}
      }catch(err){msg.className='bad';msg.textContent='连接出错:'+err;btn.disabled=false;btn.textContent='启用';}
    });
    d.querySelector('.edit').addEventListener('click',()=>beginEditApi(a,j));
    d.querySelector('.del').addEventListener('click',async()=>{if(!confirm('删除「'+(a.name||a.modelID)+'」?'))return;await fetch('/api/apis/'+a.id,{method:'DELETE'});loadApis();loadCtxLimit();});
    apilist.appendChild(d);
  }
}
// 一套 API 可挂多个模型:表单里维护列表,点芯片选默认(任务用它),✕ 移除
let apiModels=[],apiModelSel=0;
function renderModelChips(){
  const box=document.getElementById('apiModelList');
  if(!box)return;
  box.innerHTML='';
  if(!apiModels.length){
    box.innerHTML='<span style="color:var(--muted-2);font-size:12px">还没有添加模型;上面填一个点「＋ 添加」,或直接填进输入框保存(只存一个)</span>';
    return;
  }
  apiModels.forEach(function(m,i){
    const c=document.createElement('span');
    c.className='chip';
    c.style.cssText='cursor:pointer;'+(i===apiModelSel?'background:var(--pink);color:var(--on-primary);':'');
    c.title=i===apiModelSel?'当前默认模型(任务用它)':'点一下设为默认模型';
    c.textContent=m;
    const x=document.createElement('span');
    x.textContent=' ✕';
    x.style.cssText='margin-left:4px;opacity:.75';
    x.title='从列表移除';
    x.onclick=function(ev){ev.stopPropagation();apiModels.splice(i,1);if(apiModelSel>i)apiModelSel--;if(apiModelSel>=apiModels.length)apiModelSel=Math.max(0,apiModels.length-1);renderModelChips();};
    c.appendChild(x);
    c.onclick=function(){apiModelSel=i;renderModelChips();};
    box.appendChild(c);
  });
}
function addModelFromInput(){
  const inp=document.getElementById('apiModel');
  const v=String(inp.value||'').trim();
  if(!v)return;
  if(!apiModels.includes(v))apiModels.push(v);
  apiModelSel=apiModels.indexOf(v);
  inp.value='';
  renderModelChips();
}
document.getElementById('apiModelAdd').onclick=addModelFromInput;
document.getElementById('apiModel').addEventListener('keydown',function(e){
  if(e.key==='Enter'&&!e.isComposing&&e.keyCode!==229){e.preventDefault();addModelFromInput();}
});
renderModelChips();
async function saveApi(enable){
  const msg=document.getElementById('apiMsg');msg.className='';msg.textContent='保存中…';
  try{
    // 模型:列表 + 输入框里还没点添加的;点选的芯片=默认模型
    const typedModel=String(document.getElementById('apiModel').value||'').trim();
    let models=apiModels.slice();
    if(typedModel&&!models.includes(typedModel))models.push(typedModel);
    const model=models[apiModelSel]||models[0]||'';
    if(!model){msg.className='bad';msg.textContent='请至少填写一个模型名称';return}
    // 上下文窗口按 K 填;留空则不传(新增时=跟随全局;编辑时=清除自己的设置)
    const ctxK=String(document.getElementById('apiCtx').value||'').trim();
    // 官方协议地址留空:自动回填官方端点再保存(前端填进请求体,服务端不用动)
    const protoDfl=(PROTOCOL_DEFAULT_BASE[document.getElementById('apiProto').value]||{}).baseURL||'';
    const urlIn=document.getElementById('apiURL').value.trim();
    const fields={name:document.getElementById('apiName').value.trim(),baseURL:(protoDfl&&!urlIn)?protoDfl:urlIn,apiKey:document.getElementById('apiKey').value.trim(),model:model,models:models,protocol:document.getElementById('apiProto').value};
    const isEdit=!!editingApiId;
    let r,j;
    if(isEdit){
      // 编辑:密钥留空=不修改;上下文留空=清除(跟随全局)
      const payload={name:fields.name,baseURL:fields.baseURL,model:fields.model,models:fields.models,protocol:fields.protocol,contextLimit:ctxK===''?null:Math.round(Number(ctxK)*1000)};
      if(fields.apiKey)payload.apiKey=fields.apiKey;
      r=await fetch('/api/apis/'+editingApiId,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
      j=await r.json();
    }else{
      const payload={...fields,enable};
      if(ctxK!=='')payload.contextLimit=Math.round(Number(ctxK)*1000);
      r=await fetch('/api/apis',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
      j=await r.json();
    }
    if(j.ok){
      msg.textContent=isEdit
        ? ('✅ 已保存修改'+(j.warning?'('+j.warning+')':''))
        : ((enable?('✅ '+(j.warning||'已保存并启用(引擎重启中)')):'✅ 已保存')+(ctxK!==''?' · 上下文 '+fmtCtx(Math.round(Number(ctxK)*1000)):''));
      if(isEdit)exitEditApi();
      else {
        apiModels=[];apiModelSel=0;renderModelChips();
        document.getElementById('apiName').value=document.getElementById('apiURL').value=document.getElementById('apiKey').value=document.getElementById('apiModel').value=document.getElementById('apiCtx').value='';
        document.getElementById('apiModelSelRow').style.display='none';
      }
      loadApis();loadCtxLimit();
    }
    else{msg.className='bad';msg.textContent=j.error||'保存失败'}
  }catch(e){msg.className='bad';msg.textContent='连接出错:'+e}
}
// 编辑已有 API:回填表单,密钥留空表示不修改
let editingApiId=null;
function beginEditApi(a,j){
  editingApiId=a.id;
  document.getElementById('apiProto').value=a.protocol||'openai';
  document.getElementById('apiName').value=a.name||'';
  document.getElementById('apiURL').value=a.baseURL||'';
  document.getElementById('apiModel').value=a.modelID||'';
  document.getElementById('apiKey').value='';
  document.getElementById('apiKey').placeholder='留空=不修改(当前 …'+a.keyTail+')';
  document.getElementById('apiCtx').value=a.contextLimit?Math.round(a.contextLimit/1000):'';
  apiModels=((a.models&&a.models.length?a.models:[a.modelID])||[]).filter(Boolean);
  apiModelSel=Math.max(0,apiModels.indexOf(a.modelID));
  document.getElementById('apiModel').value='';
  renderModelChips();
  document.getElementById('apiSave').textContent='保存修改';
  document.getElementById('apiSaveOnly').style.display='none';
  document.getElementById('apiCancelEdit').style.display='';
  const msg=document.getElementById('apiMsg');msg.className='';msg.textContent='正在编辑「'+(a.name||a.modelID)+'」;密钥留空表示不修改'+(a.id===(j&&j.enabledId)?'(这套正在使用中)':'');
  document.getElementById('apiURL').scrollIntoView({block:'center'});
}
function exitEditApi(){
  editingApiId=null;
  document.getElementById('apiSave').textContent='保存并启用';
  document.getElementById('apiSaveOnly').style.display='';
  document.getElementById('apiCancelEdit').style.display='none';
  document.getElementById('apiKey').placeholder='粘贴密钥';
  apiModels=[];apiModelSel=0;renderModelChips();
  document.getElementById('apiName').value=document.getElementById('apiURL').value=document.getElementById('apiKey').value=document.getElementById('apiModel').value=document.getElementById('apiCtx').value='';
  document.getElementById('apiModelSelRow').style.display='none';
}
document.getElementById('apiSave').onclick=()=>saveApi(true);
document.getElementById('apiSaveOnly').onclick=()=>saveApi(false);
document.getElementById('apiCancelEdit').onclick=()=>{exitEditApi();const m=document.getElementById('apiMsg');m.className='';m.textContent='已取消编辑';};
// 探测可用模型(引导页同款,补到主设置表单):填完地址+密钥后列出该服务实际可用的模型
document.getElementById('apiProbeBtn').onclick=async()=>{
  const btn=document.getElementById('apiProbeBtn'),msg=document.getElementById('apiMsg');
  // 官方协议地址留空:自动用官方端点探测(前端填进请求体)
  const dfl=(PROTOCOL_DEFAULT_BASE[document.getElementById('apiProto').value]||{}).baseURL||'';
  const u=(dfl&&!(document.getElementById('apiURL').value||'').trim())?dfl:(document.getElementById('apiURL').value||'').trim();
  const k=(document.getElementById('apiKey').value||'').trim();
  const p=document.getElementById('apiProto').value;
  const selRow=document.getElementById('apiModelSelRow'),sel=document.getElementById('apiModelSelect');
  if(!u){msg.className='bad';msg.textContent='先填 Base URL 再探测';return}
  if(!k){msg.className='bad';msg.textContent='探测需要 API Key;编辑已有 API 时密钥留空=不修改,想探测请先粘贴密钥';return}
  const old=btn.textContent;btn.disabled=true;btn.textContent='⏳ 探测中…';
  try{
    const r=await fetch('/api/probe_models',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({baseURL:u,apiKey:k,protocol:p})});
    const j=await r.json();
    const mi=document.getElementById('apiModel');
    if(j.ok&&j.models&&j.models.length){
      sel.innerHTML='';
      j.models.forEach(m=>{const o=document.createElement('option');o.value=m;o.textContent=m;sel.appendChild(o)});
      if(mi.value&&j.models.includes(mi.value))sel.value=mi.value;
      sel.onchange=()=>{document.getElementById('apiModel').value=sel.value;};
      selRow.style.display='';
      msg.className='';msg.textContent='✅ 探测到 '+j.models.length+' 个可用模型,下拉框选一个再保存(或点「＋ 添加」加多个)';
    }else{
      selRow.style.display='none';
      msg.className='bad';msg.textContent='探测未获取到模型列表'+(j.error?':'+j.error:'')+';仍可手动填写';
    }
  }catch(e){msg.className='bad';msg.textContent='探测出错:'+e}
  btn.disabled=false;btn.textContent='🔍 重新探测';
};
// 主动测试:只测不存,填完可以先确认这一套能不能连上
document.getElementById('apiTest').onclick=async()=>{
  const btn=document.getElementById('apiTest'),msg=document.getElementById('apiMsg');
  // 官方协议地址留空:自动用官方端点测(前端填进请求体)
  const dfl=(PROTOCOL_DEFAULT_BASE[document.getElementById('apiProto').value]||{}).baseURL||'';
  const baseURL=(dfl&&!(document.getElementById('apiURL').value||'').trim())?dfl:(document.getElementById('apiURL').value||'').trim();
  const apiKey=(document.getElementById('apiKey').value||'').trim();
  const typedModel=(document.getElementById('apiModel').value||'').trim();
  let modelsForTest=apiModels.slice();
  if(typedModel&&!modelsForTest.includes(typedModel))modelsForTest.push(typedModel);
  const model=modelsForTest[apiModelSel]||modelsForTest[0]||'';
  const protocol=document.getElementById('apiProto').value;
  if(!baseURL||!model){msg.textContent='地址和模型名称都要填,才能测'+(editingApiId?'(密钥留空会用已保存的)':',密钥也要填');msg.className='bad';return}
  if(!apiKey&&!editingApiId){msg.textContent='地址/密钥/模型名称都要填,才能测';msg.className='bad';return}
  btn.disabled=true;const old=btn.textContent;btn.textContent='🔌 测试中…';msg.className='';msg.textContent='';
  try{
    const r=await fetch('/api/test',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(editingApiId?{baseURL,apiKey,model,protocol,id:editingApiId}:{baseURL,apiKey,model,protocol})});
    const j=await r.json();
    if(j.ok&&j.passed){msg.textContent='✅ 连上了'+(j.model?'('+j.model+')':'');msg.className='good';}
    else{msg.textContent='😢 没连上:'+(j.error||'未知原因');msg.className='bad';}
  }catch(e){msg.textContent='😢 连接出错:'+e;msg.className='bad';}
  btn.disabled=false;btn.textContent=old;
};

// ---------- 导入 / 导出 ----------
document.getElementById('exportbtn').onclick=()=>{if(curSession)location.href='/api/sessions/'+curSession+'/export';};
document.getElementById('importfile').onchange=async e=>{
  const f=e.target.files[0];if(!f)return;
  const content=await f.text();
  const r=await fetch('/api/import',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:f.name,content})});
  const j=await r.json();
  if(j.ok){curSession=j.current;renderMessages(j.session);refreshList();}
  else alert(j.error||'导入失败');
  e.target.value='';
};

// ---------- 试运行沙箱(一期) ----------
// 面板的全部逻辑。事件行的解析与判定都在共享模块 /api/sandbox-events.js(下面的 sbMod),这里只管取数和画界面。
// 硬约束(方案 7.10):事件里的内容一律按纯文本渲染 —— 只用 createElement / textContent / appendChild /
// classList / setAttribute(非脚本属性),不拼 HTML,也不用主页里那些内部靠 HTML 拼接的帮助函数。
// 页面时钟、进程号、forge 版本这些不是事件给的事实,显示时各自标明来源(方案 7.3)。
const SB_POLL_MS=400,SB_NONE='（事件里没有这一项）';
// 试运行保护会报的四项标签的白话解释(方案 8.2)。只翻译 forge 的标签,不承诺 forge 自己没说过的事
const SB_RISK_TEXT={
  '写盘':'扫描发现这个插件涉及写盘:代码里有写文件的动作(也可能是插件自己声明的权限)。沙箱把「家目录」指到了沙箱自己的文件夹,但插件仍以你电脑上同一个用户的身份运行,写绝对路径的话照样能写到别的地方。',
  '联网':'扫描发现这个插件涉及联网:代码里有连接网络的动作,比如发请求、下东西(也可能是插件自己声明的权限)。沙箱不拦网络,插件能连到你电脑能连到的地方。',
  '监听端口':'扫描发现这个插件涉及监听端口:代码里有打开端口、等别的程序连进来的动作(也可能是插件自己声明的权限)。',
  '起进程':'扫描发现这个插件涉及起进程:代码里有启动别的程序的动作(也可能是插件自己声明的权限)。'
};
const sbGate=document.getElementById('sbGate'),sbPlugin=document.getElementById('sbPlugin'),
  sbPluginInfo=document.getElementById('sbPluginInfo'),sbEntry=document.getElementById('sbEntry'),
  sbEntryManualRow=document.getElementById('sbEntryManualRow'),sbEntryManual=document.getElementById('sbEntryManual'),
  sbEntryInfo=document.getElementById('sbEntryInfo'),sbArgs=document.getElementById('sbArgs'),
  sbArgsErr=document.getElementById('sbArgsErr'),sbTimeout=document.getElementById('sbTimeout'),
  sbTimeoutErr=document.getElementById('sbTimeoutErr'),sbRunBtn=document.getElementById('sbRun'),
  sbRefresh=document.getElementById('sbRefresh'),sbMsg=document.getElementById('sbMsg'),
  sbModeNote=document.getElementById('sbModeNote'),sbProgress=document.getElementById('sbProgress'),
  sbCard=document.getElementById('sbCard'),sbRaw=document.getElementById('sbRaw'),
  sbRawTitle=document.getElementById('sbRawTitle'),sbRawBody=document.getElementById('sbRawBody'),
  sbErr=document.getElementById('sbErr'),sbErrTitle=document.getElementById('sbErrTitle'),
  sbErrBody=document.getElementById('sbErrBody'),sbFoot=document.getElementById('sbFoot'),
  sbEntryErr=document.getElementById('sbEntryErr'),
  sbHistory=document.getElementById('sbHistory'),sbHistoryTitle=document.getElementById('sbHistoryTitle'),
  sbHistoryBody=document.getElementById('sbHistoryBody'),
  sbService=document.getElementById('sbService'),sbServiceTitle=document.getElementById('sbServiceTitle'),
  sbServiceBody=document.getElementById('sbServiceBody'),sbSetupEl=document.getElementById('sbSetup');
let sbMod=null;          // 共享模块(动态 import 进来的原文)
let sbSt=null;           // GET /api/sandbox/status 的应答:forge、解释器、沙箱模式、整行命令
let sbTg=null;           // GET /api/sandbox/targets 的应答:插件与入口清单
let sbState=null;        // 当前这次试运行的事件状态(共享模块的 createSandboxState)
let sbRun=null;          // 当前这次试运行的后端进程状态(轮询应答里的 run)
let sbSince=0;           // 已经并进 sbState 的行数:下次从第几行之后取
let sbTimer=null,sbFails=0,sbBusy=false,sbStopping=false,sbStderr='',sbExportNote='',sbConfirmError='';
let sbStopNote=false;  // 停止的应答回来了、页面还没拿到进程已结束的那一次轮询:拿到了再写收尾的话(见 sbStopLine)
let sbFormReq=null;      // 这次试运行提交时的表单:同参数再跑一次、带 --yes 重跑都靠它;刷新页面后就没有了
let sbStepOpen=[false,false,false,false,false,false,false],sbRiskChecks={},sbYesDismissed=false,sbYesRisks=[];
let sbRawDrawn=0,sbRawNodes=new Map(),sbTickEl=null;
// 启停沙箱服务(二期,方案 9.4):最近一次操作的记录、它的事件状态、轮询到第几行、连续几次没取到、轮询的定时器;还有结束后的 stderr 尾巴、
// 后端没接受请求时那句、按 PID 停止的应答那几句。函数在后面「二期·服务状态的启停」那一段
let sbOp=null,sbOpState=null,sbOpSince=0,sbOpFails=0,sbOpTimer=null,sbOpStderr='',sbOpErr='',sbOpSay='',sbOpKilling=false;
// 行号 → 原始流里那一行的小折叠块。按行号(rec.n)存,不按数组下标:后端给每一行 stdout 都编号,空行也有号,
// 而共享模块并进状态的 lines 里没有空行,下标和行号对不上,按下标找会打开别的行
function sbPut(parent,tag,cls,text){const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined&&text!==null)n.textContent=String(text);parent.appendChild(n);return n}
function sbEmpty(n){while(n.firstChild)n.removeChild(n.firstChild)}
function sbShow(n,on){n.style.display=on?'':'none'}
function sbOpt(sel,value,text,disabled){const o=sbPut(sel,'option',null,text);o.value=value;if(disabled)o.disabled=true;return o}
function sbBtn(parent,label,fn,cls){const b=sbPut(parent,'button',cls||'',label);b.type='button';b.onclick=fn;return b}
function sbErrText(e){return e&&e.message?e.message:String(e)}
function sbRunning(){return !!(sbRun&&sbRun.alive)}
function sbPrepLabel(name){return sbMod.SANDBOX_PREP_LABELS[name]||name}
function sbSay(text,bad){sbMsg.className='sb-msg'+(bad?' bad':'');sbMsg.textContent=text||''}
function sbFact(parent,label,value){const row=sbPut(parent,'div');sbPut(row,'span','sb-k',label);sbPut(row,'span','sb-v',value);return row}
function sbPre(parent,text){return sbPut(parent,'pre',null,text)}
/** 只认十进制整数:不是就给 NaN。不用正则,模板里的反斜杠要双写,容易漏。 */
function sbToNum(s){s=String(s||'').trim();if(s==='')return NaN;for(const ch of s){const c=ch.charCodeAt(0);if(c>57||c<48)return NaN}return Number(s)}
/** 复制一段文字:先用剪贴板接口,不行退回选中文本的老办法。where 是没成功时那句「到哪儿手动选取」:不给就是原始事件流
 *  (一期的几个复制都在那儿);正文在别处的(复现包在预览框里)由调用方指对地方 —— 原始事件流里是没换过参数值的原文。 */
async function sbCopy(text,what,where){
  let ok=false;
  try{if(navigator.clipboard&&navigator.clipboard.writeText){await navigator.clipboard.writeText(text);ok=true}}catch(e){}
  if(!ok){try{const ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.left='-9999px';document.body.appendChild(ta);ta.select();ok=document.execCommand('copy');document.body.removeChild(ta)}catch(e){}}
  sbSay(ok?('✅ 已复制'+(what||'')+'。'):('😢 复制没成功:'+(where||'请到原始事件流里手动选取。')),!ok);
  return ok;
}
/** 面板打不开时:只显示一条说明,表单锁上;retry 为真时附一个「重试」按钮。 */
function sbGateOn(text,retry){
  sbEmpty(sbGate);const box=sbPut(sbGate,'div','sb-note');sbPut(box,'div',null,text);
  if(retry){const acts=sbPut(box,'div','sb-acts');sbBtn(acts,'重试',function(){sbOpen()})}
  sbShow(sbGate,true);sbRenderFormLock();
}
let sbPendingRef='';
// 从「已有插件」卡片点「🐾 去试运行」进来、但这次点名的插件不在 targets 清单里(典型:外部模式下 ext:/ws: 不列出、不会自动复制):
// 不自动改选列表第一项(免得用户直接点「▶ 开始试运行」跑错插件),而是选中一个不可选占位项、写清原因并让运行按钮灰着
let sbMissRef='';
async function sbOpen(wantRef){
  const targetRef=typeof wantRef==='string'&&wantRef?wantRef:sbPendingRef;
  sbPendingRef='';sbMissRef='';
  // 参数预设(二期):上次的键清空,下拉先收空 —— 这次打开(含点「🔄 刷新」)才重新取,取在 sbOnEntry() 里发
  sbPresetKey=null;sbPresetSeq++;sbPresetItems=[];sbPresetBroken='';sbPresetSkipped=0;sbPresetSayText='';sbPresetWant='';sbPresetMiss='';sbPresetRender();
  if(!sbMod){
    try{sbMod=await import('/api/sandbox-events.js')}
    catch(e){sbGateOn('😢 试运行面板的程序没加载上:'+sbErrText(e)+'。刷新页面再试;还不行就看 runtime\\\\studio.log。',true);return}
  }
  try{
    const j=await(await fetch('/api/sandbox/status')).json();
    if(!j||!j.ok){sbGateOn('😢 没法读取试运行沙箱的状态:'+((j&&j.error)||'未知错误'),true);return}
    sbSt=j;
    sbRenderGate();sbRenderFoot();
    // 工坊那边有一次试运行(在跑的,或者刚跑完的):接上它,从第 0 行重放
    const attach=!!(j.running&&(!sbRun||sbRun.id!==j.running.id));
    if(attach)sbBegin(j.running,null);
    const t=await(await fetch('/api/sandbox/targets')).json();
    sbTg=(t&&t.ok)?t:{ok:true,external:!!sbSt.external,items:[],errors:['插件清单没读到:'+((t&&t.error)||'未知错误')]};
    const pickedExplicit=!!(targetRef&&((sbTg&&sbTg.items)||[]).some(function(x){return x.ref===targetRef}));
    sbMissRef=(targetRef&&!pickedExplicit)?targetRef:'';
    sbRenderTargets();
    if(pickedExplicit){
      sbPlugin.value=targetRef;
      sbOnPlugin();
    }
    // 点名要的插件不在清单里(sbMissRef)时不拿上次试运行的记录回填表单:那会把选中项改成上次跑的插件,盖掉刚点的已关联插件
    if(!pickedExplicit&&!sbMissRef&&sbRun&&!sbFormReq)sbFillFormFromRun();
    // 刚接上的那一次这里先不画:它的事件行要等第一次轮询才回来,现在画等于拿「零行 + 已结束」去判,
    // 会先闪一帧「事件流没走完就断了」(刷新页面接上一次已经跑完的试运行时就是这样)
    if(!attach)sbRender();
    sbRenderFormLock();
    // 一键安装部署(二期):排在取运行历史之前,请求序列 status→targets→(预设)→setup→history→service。
    // 旧后端没有这张路由(404 纯文本)时静默隐藏一键区,下面的手动命令照旧
    await sbLoadSetup();
    // 运行历史(二期):也在这儿取一次。没读到不算面板打不开,只在历史区写一句
    await sbLoadHistory();
    // 服务状态(二期):排在取历史之后。现读 sandbox.json、现探宿主,最坏要等 3 秒(宿主不应答);没读到同样不算面板打不开
    await sbLoadService();
  }catch(e){
    sbGateOn('😢 连不上工坊,点「重试」。',true);
  }
}
function sbCmdRow(box,cmd,label){
  if(!cmd)return;
  const row=sbPut(box,'div',null);
  sbPut(row,'span',null,label+':');
  sbBtn(row,'📋 复制',function(){sbCopy(cmd)},'sb-copy');
  sbPut(box,'div','sb-cmd',cmd);
}
/** forge 相关提示(方案 8.2):不可用时只显示提示和该给的整行命令;可用但沙箱可能还没准备好时给准备用的命令。
 *  forge 的人话直接用后端给的,和 503 的 error 是同一句。 */
function sbRenderGate(){
  sbEmpty(sbGate);
  const f=sbSt.forge||{},c=sbSt.commands||{};
  let need=false;
  if(!f.ok){
    need=true;
    const box=sbPut(sbGate,'div','sb-note');
    sbPut(box,'div',null,f.error||'forge 不可用。');
    // 只有「还没取到」「对不上」给重新取 forge 的命令:取 forge 那一行不覆盖已有的文件,也删不掉多出来的文件,
    // 钉版清单和语料锁冲突时它照样退 2(后端的人话里写了各自该怎么办);版本太旧、forge 比面板新都不给
    if(f.reason==='missing'||f.reason==='mismatch'){
      sbCmdRow(box,c.pullForge,'取 forge');
      if(c.pullForge){
        // 这一行要用到 git 和 tar(forge 钉的是 git 来源:拉取脚本起 git 取源码、再用 tar 解包),还要能访问 github.com。
        // 工坊探测的结果写在这儿,PATH 上没有就先说,免得复制了命令才看到报错
        const t=sbSt.pullTools||{};
        const missing=[];
        if(t.gitOnPath===false)missing.push('git');
        if(t.tarOnPath===false)missing.push('tar');
        if(missing.length){
          sbPut(box,'div','warn','⚠ 工坊在命令行的 PATH 上没找到 '+missing.join(' 和 ')+',「取 forge」这一行跑不起来。'+(t.gitOnPath===false?'先装 Git(安装时勾选把它加到 PATH);用 v1.2.89 起的安装包重装一次也行,它自带便携版 git,':'')+(t.tarOnPath===false?'找不到 tar:Windows 10 以后的系统自带,检查 PATH 或者换一个命令行窗口再试,':'')+'装好之后点「🔄 刷新」。');
        }else sbPut(box,'div',null,'这一行要用到 git 和 tar(工坊探测:两个都找得到,'+(t.gitBundled?'git 用的是安装包自带的便携版':'都在 PATH 上')+'),还要能访问 github.com。');
      }
    }
  }
  if(f.ok&&!sbSt.rootHasConfig){
    need=true;
    const box=sbPut(sbGate,'div','sb-note');
    sbPut(box,'div',null,'⚠ 沙箱可能还没准备好(沙箱文件夹里还没有 config.json):第一次用要把下面的命令逐条复制到命令行里跑(每条右边的「📋 复制」就是复制它的),全部跑完再点「🔄 刷新」。准备好之前「▶ 开始试运行」不会启动。');
    // 准备不了的两类:解释器本身起不来(pythonRuns=false,新后端才报;旧后端没有这个字段时不当成 false),或者没有 venv、uv 也没有现成的 .venv
    const sbCapOk=!!(sbSt.venvExists||sbSt.pythonHasVenv||sbSt.uvOnPath);
    if(sbSt.pythonRuns===false)sbPut(box,'div',null,'⚠ 工坊用的 Python 解释器起不来:一键安装部署和试运行都用不了。先看下面的探测说明;或在工坊文件夹里新建或打开 wb-studio.config.json,把 sandboxPython 填成可用的完整版 Python(3.10 以上)的 python.exe 完整路径,保存后重新打开工坊,再按下面的命令准备。');
    else if(!sbCapOk)sbPut(box,'div',null,'⚠ 这台机器现在准备不了沙箱:「装依赖」那一步需要完整版的 Python(带 venv)或者 uv,工坊现在用的 Python 没有 venv,命令行里也找不到 uv。装好其中一样;用完整版 Python 的话,在工坊文件夹里新建 wb-studio.config.json,写 {"sandboxPython": "C:/完整版 Python 的安装文件夹/python.exe"}(路径换成你的),保存后重新打开工坊,再按下面的命令准备。');
    sbCmdRow(box,c.doctor,'环境检查');
    sbCmdRow(box,c.prepare,'取源码:不带 --repo,克隆一份进沙箱文件夹');
    sbCmdRow(box,c.prepareExternal,'取源码:带 --repo,直接用你自己的 N.E.K.O 源码目录');
    sbCmdRow(box,c.sync,'同步源码');
    if(c.install)sbCmdRow(box,c.install,'装依赖');
    else sbPut(box,'div',null,'「装依赖」这一条没给命令:工坊现在用的 Python 没有 venv,命令行里也找不到 uv,给了也跑不通(怎么办见上面那一句)。');
    sbPut(box,'div',null,'装依赖要联网,也要等一会儿:forge 文档的记录是有 uv 大约 2 分钟,只有 pip 十几分钟还没装完。');
    sbPut(box,'div',null,'两条「取源码」只能跑其中一条:跑哪一条决定了沙箱是哪种模式,也决定了以后「把插件复制进沙箱」复制到哪:不带 --repo 是克隆,副本落在沙箱文件夹里;带 --repo 是外部,副本落在你的 N.E.K.O 源码目录里。');
  }
  sbShow(sbGate,need);
}
function sbRenderFoot(){
  sbEmpty(sbFoot);
  sbPut(sbFoot,'div',null,'试运行靠的是 plugin-forge 里的脚本 sandbox.py(工坊钉住的那一份,每次运行前都会核对它的源码文件没被改过)。试运行会真的执行插件代码。退出码 20 表示试运行保护拦下了,还没有执行(确认前连干装载都没跑,插件代码没有导入、没有执行);你确认之后才会在沙箱里跑。能力扫描失败或未完成也会先拦下确认;vendor/、js、ts、vue 这类脚本文件等没分析到的部分会列出来,扫描结论只覆盖已分析部分。');
  // 「Agent 不自己跑试运行脚本」这条拦截在当前底座下生不生效(后端按当前底座判):只在 OpenCode 内置引擎下生效,
  // ZCode / CLI 底座不向工坊转交权限询问,拦不住 —— 照实写,不让人以为两种底座下都拦得住
  const gate=sbSt.agentGate;
  if(gate){
    if(gate.enforced)sbPut(sbFoot,'div',null,'试运行只由你在面板上点按钮触发:当前底座是 OpenCode 内置引擎,哈基米(Agent)自己要跑试运行脚本时,工坊按命令文本判,命令里写着 sandbox.py 且带 run 或 --yes 的会被直接拒绝;把脚本改名、写进包装脚本、拼变量这类写法工坊认不出来,拦不住。');
    else sbPut(sbFoot,'div',null,'试运行只由你在面板上点按钮触发。当前底座是 '+(gate.base==='zcode'?'ZCode':'CLI 底座')+',这个底座下工坊看不到哈基米每一步要做什么:「哈基米自己跑试运行脚本会被拒绝」这条拦截在这个底座下不生效,只有规则文字在约束它。');
  }
  let line;
  if(sbSt.repoMode==='cloned')line='沙箱在 '+sbSt.root+',里面是 N.E.K.O 源码的一份克隆和运行环境(模式读自沙箱配置);不想要了可以随时把整个文件夹删掉。';
  else if(sbSt.repoMode==='external')line='这个沙箱直接用你的 N.E.K.O 源码目录('+(sbSt.repoDir||SB_NONE)+'),不受沙箱管理。放进去的插件副本也在那个目录的 plugin\\\\plugins 下,删沙箱文件夹不会带走它们。';
  else if(sbSt.repoMode)line='沙箱配置里写的模式是「'+sbSt.repoMode+'」,工坊不认识;沙箱根在 '+sbSt.root+'。';
  else line='沙箱还没建立;建立之后放在 '+sbSt.root+'。';
  sbPut(sbFoot,'div',null,line);
}
function sbTargetOf(ref){return ((sbTg&&sbTg.items)||[]).find(function(x){return x.ref===ref})||null}
function sbCurTarget(){return sbTargetOf(sbPlugin.value)}
/** 路径最后一段(目录名):只取展示用的那个词,不解析文件系统,Windows 的 \\ 与 / 都认。 */
function sbBaseName(p){
  const s=String(p||'').replace(/[\\\\/]+$/,'');
  const at=Math.max(s.lastIndexOf('/'),s.lastIndexOf('\\\\'));
  return at>=0?s.slice(at+1):s;
}
/** 下拉里一项的文字。id 读 plugin.toml;工作区插件、已关联外部插件和沙箱插件的「目录名 ≠ id」都把目录名单写出来 ——
 *  沙箱插件那一项里 id 就是目录名(run 按目录名找),plugin.toml 里的 id 另放在 tomlId;
 *  已关联外部插件的 ref 是 ext: 加 slug(由目录名清洗/重名追加 -2/回退 id 生成,不等于真实目录名),目录名一律取后端给的 dir 的最后一段 */
function sbTargetLabel(x){
  const bits=[];
  if(x.source==='workspace'&&x.ref.slice(3)!==x.id)bits.push('目录 '+x.ref.slice(3));
  else if(x.source==='linked'){
    const dn=sbBaseName(x.dir)||x.ref.slice(4);
    if(dn&&dn!==x.id)bits.push('目录 '+dn);
  }
  else if(sbDirDiffers(x))bits.push('目录 '+x.ref.slice(3));
  bits.push('id '+(x.source==='sandbox'&&x.tomlId!==undefined?(x.tomlId||'(没写)'):(x.id||'(没写)')));
  if(x.name)bits.push(x.name);
  if(x.version)bits.push(x.version);
  return bits.join(' · ');
}
/** 沙箱里已有的插件:目录名和 plugin.toml 里的 id 对不上(旧后端的清单里没有 tomlId,这时按对得上算)。 */
function sbDirDiffers(x){return x.source==='sandbox'&&x.tomlId!==undefined&&x.tomlId!==x.id}
/** 插件下拉三组:工作区里的 / 已关联的外部插件 / 沙箱里已有的。外部模式下后端只列沙箱里已有的,前两组留不可选说明。
 *  外部模式下从「已有插件」卡片点「🐾 去试运行」进来时(sbMissRef 非空、清单里没有它):额外给一项不可选的占位并选中它,
 *  绝不自动改选列表第一项(否则用户直接点「▶ 开始试运行」就跑错插件了),运行按钮由 sbValidate 跟着灰着。 */
function sbRenderTargets(){
  const prev=sbPlugin.value;
  sbEmpty(sbPlugin);
  const items=(sbTg&&sbTg.items)||[],ext=!!(sbTg&&sbTg.external),miss=sbMissRef;
  if(miss){
    const gm=sbPut(sbPlugin,'optgroup');gm.label='刚点击的插件(当前不可选)';
    sbOpt(gm,miss,'⚠ '+miss+' 还没放进沙箱'+(ext?'(外部模式不自动复制已关联的外部插件)':'(不在这次的插件清单里)'),true);
  }
  const g1=sbPut(sbPlugin,'optgroup');g1.label=ext?'工作区里的插件(外部模式:不可选)':'工作区里的插件(运行前会自动复制进沙箱)';
  if(ext)sbOpt(g1,'','外部模式:工坊不会自动把工作区里的插件复制进去',true);
  else items.filter(function(x){return x.source==='workspace'}).forEach(function(x){sbOpt(g1,x.ref,sbTargetLabel(x))});
  const gExt=sbPut(sbPlugin,'optgroup');gExt.label=ext?'已关联的外部插件(外部模式:不可选)':'已关联的外部插件(运行前会自动复制进沙箱)';
  if(ext)sbOpt(gExt,'','外部模式:工坊不会自动把已关联的外部插件复制进去',true);
  else items.filter(function(x){return x.source==='linked'}).forEach(function(x){sbOpt(gExt,x.ref,sbTargetLabel(x))});
  const g2=sbPut(sbPlugin,'optgroup');g2.label='沙箱里已有的插件';
  items.filter(function(x){return x.source==='sandbox'}).forEach(function(x){sbOpt(g2,x.ref,sbTargetLabel(x))});
  if(!items.length)sbOpt(sbPlugin,'',ext?'😢 沙箱里还没有放进去的插件:先按下面的命令手动放入,再点「🔄 刷新」。':'😢 没找到插件:工作区里没有带 plugin.toml 的文件夹,已关联列表与沙箱里也还没有插件。',true);
  sbPlugin.value=items.some(function(x){return x.ref===prev})?prev:(miss?miss:(items[0]?items[0].ref:''));
  sbOnPlugin();
  ((sbTg&&sbTg.errors)||[]).forEach(function(e){sbPut(sbPluginInfo,'div','warn','⚠ 读插件清单时的问题:'+e)});
}
function sbOnPlugin(){
  const t=sbCurTarget();
  sbEmpty(sbEntry);
  sbEmpty(sbPluginInfo);
  if(!t){
    sbEntry.disabled=true;sbEmpty(sbEntryInfo);sbShow(sbEntryManualRow,false);
    if(sbMissRef){
      const linked=sbMissRef.indexOf('ext:')===0,ext=!!(sbSt&&sbSt.external);
      sbPut(sbPluginInfo,'div','warn','⚠ 刚点击的'+(linked?'已关联外部插件':'插件')+'('+sbMissRef+')目前不在可选列表里'+(ext?'(外部模式下工坊不会自动把工作区与已关联外部插件复制进去,也不列出它们)':'')+':没有自动改选别的插件,「▶ 开始试运行」也先灰着。'+(ext&&linked?'先按下面「手动放入插件」那一行命令把它放进沙箱,点「🔄 刷新」后再从「沙箱里已有的插件」里选。':'放进沙箱或点「🔄 刷新」后再从清单里选。'));
    }
    // 没选插件:参数预设也跟着收掉(这一支下面自己返回,不走 sbOnEntry)
    sbRenderModeNote();sbValidate();sbPresetSync();return;
  }
  sbMissRef=''; // 选中了清单里真实存在的一项:刚点击但没放进沙箱的提示可以收掉了
  (t.entries||[]).forEach(function(e){sbOpt(sbEntry,e.id,e.id+'  ('+e.file+')')});
  sbOpt(sbEntry,'','手动填写…');
  sbEntry.value=(t.entries&&t.entries.length)?t.entries[0].id:'';
  sbEntry.disabled=sbRunning()||sbBusy;
  // 这一行里的 id、名称、版本都读自 plugin.toml。沙箱插件另把目录名写出来:试运行按目录名找插件,目录名和
  // plugin.toml 的 id 不一样时两样都要看见,不能把目录名说成「读自 plugin.toml」
  const diff=sbDirDiffers(t);
  sbPut(sbPluginInfo,'div',null,(diff?('目录 '+t.ref.slice(3)+' · id '+(t.tomlId||'(没写)')):('id:'+(t.id||'(没写)')))+' · 名称:'+(t.name||'(没写)')+' · 版本:'+(t.version||'(没写)')+'(读自 plugin.toml)');
  if(diff)sbPut(sbPluginInfo,'div','warn','⚠ 目录名和 plugin.toml 里的 id 不一样:试运行按目录名「'+t.ref.slice(3)+'」找这个插件;forge 的干装载按 plugins.<目录名> 解析入口,两者对不上时第 5 步会没过。要让它们一致:改目录名,或者改 plugin.toml 里的 id。');
  // auto_start 的原值也读自 plugin.toml;不是 true 就提醒。两种情况在 forge 那儿结局不一样(dry_load.py:185-187 只把「没写」当问题,
  // 显式写 false 不算;真跑记录 02-demo_broken 没写,停在第 5 步、宿主根本没起):没写的过不了干装载;显式 false 的干装载会过,
  // 到真调入口时宿主不会自动启动它,回「登记了但没在跑」(plugin/runs/trigger_service.py:252-262)
  if(t.autoStart===false)sbPut(sbPluginInfo,'div','warn','⚠ plugin.toml 里 auto_start 是 false:宿主不会自动启动它,真调入口时大概率调不通。');
  else if(t.autoStart!==true)sbPut(sbPluginInfo,'div','warn','⚠ plugin.toml 里没写 auto_start:forge 的干装载会把它列为问题,试运行会停在第 5 步(退出码 10),宿主根本不会启动。想让宿主自动启动,在 [plugin_runtime] 下加一行 auto_start = true;不需要自动启动的也显式写上 auto_start = false,干装载才过得了');
  sbEmpty(sbEntryInfo);
  if(!(t.entries&&t.entries.length))sbPut(sbEntryInfo,'div','warn','⚠ 没扫到入口:可以选「手动填写」');
  sbPut(sbEntryInfo,'div',null,'入口是从插件源码里扫出来的(@plugin_entry),可能不全;没看到就选「手动填写」');
  sbOnEntry();sbRenderModeNote();sbValidate();
}
// 插件变了、入口下拉变了、打开页签、刷新、按记录回填表单,最后都走到这里:参数预设按「插件 + 入口」存,所以在这儿对一下要不要重取
function sbOnEntry(){sbShow(sbEntryManualRow,sbEntry.value==='');sbValidate();sbPresetSync()}
function sbEntryValue(){return sbEntry.value===''?sbEntryManual.value.trim():sbEntry.value}
/** 入口 id 的规则与后端逐字相同(sandbox-runner.mjs 的 ENTRY_ID_RE):文字、数字、下划线、点、短横线,最长 128,
 *  开头不能是短横线。以前页面只挡空白和开头的短横线,demo:echo 这类在页面上能点、到后端才回 400。 */
const SB_ENTRY_RE=/^[\\p{L}\\p{N}_.\\-]{1,128}$/u;
function sbEntryOk(e){e=String(e||'').trim();return !!e&&!e.startsWith('-')&&SB_ENTRY_RE.test(e)}
/** 外部模式(决定第 3 条):工作区插件和已关联外部插件两组都不可选,写明原因,并给一条手动放入的整行命令;
 *  从「已有插件」卡片点进来、刚点的插件不在清单里(sbMissRef)时再说清楚它没有被自动复制、也没有自动改选别的插件。
 *  不是外部模式、又选了工作区插件或已关联外部插件时,常驻一句说明:运行前会先停服务、把插件的最新代码复制进沙箱(只会复制进沙箱文件夹)。 */
function sbRenderModeNote(){
  sbEmpty(sbModeNote);
  if(sbSt.external){
    sbShow(sbModeNote,true);
    const n=sbPut(sbModeNote,'div','sb-note');
    sbPut(n,'div',null,'这个沙箱直接用你的 N.E.K.O 源码目录,工坊不会自动把工作区里的插件和已关联的外部插件复制进去。要试运行工作区或已关联外部插件里的插件,先自己把它放进去:在命令行里运行下面这一行(把尖括号换成插件文件夹的路径),完成后点「🔄 刷新」,再从「沙箱里已有的插件」里选。');
    if(sbMissRef)sbPut(n,'div',null,'刚点击的插件('+sbMissRef+')没有被自动复制,也没有自动改选「沙箱里已有的插件」里的第一项;先按上面的命令手动放入,点「🔄 刷新」后再选它。');
    sbCmdRow(n,(sbSt.commands||{}).pluginAdd,'手动放入插件');
    sbPut(n,'div',null,'副本会落在 '+(sbSt.repoDir||SB_NONE)+'\\\\plugin\\\\plugins\\\\<插件 id>\\\\(读自沙箱配置),就在你自己的源码目录里;试运行不会改你工作区里的文件。');
    return;
  }
  const t=sbCurTarget();
  if(!t){sbShow(sbModeNote,false);return}
  sbShow(sbModeNote,true);
  const n=sbPut(sbModeNote,'div',(t.source==='workspace'||t.source==='linked')?'sb-note':'sb-note plain');
  // 外部模式下工作区与已关联外部插件组均不可选、后端也不收 ws:/ext:,所以走到这里的只在克隆模式下
  if(t.source==='workspace'){
    sbPut(n,'div',null,'运行前会先停止沙箱服务、把插件的最新代码复制进沙箱文件夹;试运行走到第 6 步时再启动沙箱服务,所以这次会多等一会儿。副本会留在沙箱文件夹里,不会改你工作区里的文件。');
  }else if(t.source==='linked'){
    sbPut(n,'div',null,'运行前会先停止沙箱服务、把已关联外部目录的最新代码复制进沙箱文件夹;试运行走到第 6 步时再启动沙箱服务,所以这次会多等一会儿。副本会留在沙箱文件夹里,不会修改你原目录里的文件。');
  }else{
    sbPut(n,'div',null,'这个插件已经在沙箱里,试运行前会先停止沙箱服务再启动它;工坊不会复制、也不会更新它。'+(sbSt.repoDir?('它在 '+(sbSt.repoDir)+'\\\\plugin\\\\plugins\\\\'+t.id+'\\\\(读自沙箱配置)。'):''));
  }
}
function sbValidateArgs(){
  const text=sbArgs.value.trim();
  if(text==='')return{ok:true,argsText:''};
  let parsed;
  try{parsed=JSON.parse(text)}catch(e){return{ok:false,error:'😢 参数不是 JSON 对象:'+sbErrText(e)+'。要写成 {"键": "值"} 这样,最外层是花括号。'}}
  if(parsed===null||typeof parsed!=='object'||Array.isArray(parsed))return{ok:false,error:'😢 参数不是 JSON 对象:最外层要是花括号,不能是数组或 null。'};
  const bytes=new TextEncoder().encode(text).length;
  if(bytes>8192)return{ok:false,error:'😢 参数太长了:序列化后不能超过 8 KiB(现在是 '+bytes+' 字节),命令行放不下。'};
  return{ok:true,argsText:text};
}
/** 页面自己也校验一遍(后端还会再校验):可以提交时返回表单,不能提交时返回 null。 */
function sbValidate(){
  const a=sbValidateArgs();
  sbShow(sbArgsErr,!a.ok);if(!a.ok)sbArgsErr.textContent=a.error;
  const n=sbToNum(sbTimeout.value),toOk=n>=5&&n<=300;
  sbShow(sbTimeoutErr,!toOk);if(!toOk)sbTimeoutErr.textContent='😢 最长等待(秒)要是 5~300 的整数。';
  const t=sbCurTarget(),e=sbEntryValue();
  // 手填的入口 id 不合规则时当场说明(规则与后端相同,后端还会再校验一遍);空着不报,运行按钮灰着就是了
  const eOk=sbEntryOk(e);
  sbShow(sbEntryErr,!eOk&&e!=='');if(!eOk&&e!=='')sbEntryErr.textContent='😢 入口 id 不合法:只能用文字、数字、下划线、点和短横线,最长 128 个字符,开头不能是短横线。';
  // 沙箱配置读不动、或者还没准备过(没有 config.json)时,工作区插件与已关联外部插件(ws:/ext:)都不让起:
  // 后端同样回 400(沙箱还没准备好/读不到沙箱配置),面板里写的那几条准备命令跑完再点「刷新」;只有沙箱里已有的插件(sb:)不用过这道
  const localOk=!!(sbSt&&sbSt.rootHasConfig&&!sbSt.repoBroken);
  const ready=!!(sbSt&&sbSt.forge&&sbSt.forge.ok)&&!!t&&a.ok&&toOk&&eOk&&(t.source==='sandbox'||localOk);
  return ready?{pluginRef:t.ref,entry:e,argsText:a.argsText,timeoutSec:n}:null;
}
/** 运行中、启动中、启停沙箱服务进行中、一键安装部署进行中,或者 forge 不可用:表单锁上,只留「刷新」和运行按钮(运行中它是「试运行中…」)。 */
function sbRenderFormLock(){
  const on=sbRunning()||sbBusy||sbOpLive()||sbSetupLive()||!(sbSt&&sbSt.forge&&sbSt.forge.ok);
  sbPlugin.disabled=on;sbEntryManual.disabled=on;sbArgs.disabled=on;sbTimeout.disabled=on;
  sbEntry.disabled=on||!sbCurTarget();
  sbRunBtn.disabled=on||!sbValidate();
  sbRunBtn.textContent=sbRunning()?'⏳ 试运行中…':'▶ 开始试运行';
  sbPresetLock(on);
  // 一键安装部署的控制区(有的话)跟着同一把锁灰着、原因写清(不重建节点)
  sbSetupSyncControls();
}
function sbReset(){
  sbState=sbMod.createSandboxState();sbSince=0;sbFails=0;
  sbStepOpen=[false,false,false,false,false,false,false];sbRiskChecks={};sbYesDismissed=false;sbYesRisks=[];
  sbRawDrawn=0;sbRawNodes=new Map();sbStderr='';sbExportNote='';sbConfirmError='';sbStopping=false;sbTickEl=null;sbStopNote=false;
  sbEmpty(sbRawBody);sbEmpty(sbCard);sbEmpty(sbProgress);sbShow(sbProgress,false);sbShow(sbCard,false);
  // 开始新的一次试运行:上一次留在预览框里的正文(复现包、任务文本)一并收掉;焦点不往预览框的按钮上挪(这会儿人点的是「开始试运行」)
  sbPreviewHide(true);
}
function sbBegin(run,req){
  sbReset();sbRun=run;sbFormReq=req||null;sbBusy=false;sbSay('');
  // 这一刻手里那份服务状态(如果有)是试运行开始之前探的:摘要行后面照它加半句(见 sbSvcStaleNote),重画一次才看得见
  sbRunSvcSeq=sbSvcSeqGot;
  sbRenderFormLock();sbRenderService();sbSchedule(0);
}
function sbStepOf(v,key){return v&&Array.isArray(v.steps)?(v.steps.find(function(s){return s&&s.key===key})||null):null}
async function sbStart(req){
  const body=req||sbValidate();
  if(!body)return;
  sbBusy=true;sbSay('⏳ 正在启动…');sbRenderFormLock();
  try{
    const r=await fetch('/api/sandbox/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const j=await r.json();
    sbBusy=false;
    if(!r.ok||!j||!j.ok){
      const err=String((j&&j.error)||('HTTP '+r.status));
      if(r.status===503&&j&&j.forge){sbSt.forge=j.forge;sbRenderGate()}
      if(body.confirmFor){sbConfirmError='😢 '+err;sbRender()}
      // 429 看后端给的 code 说不同的话:沙箱服务正在启动或停止、一键安装部署进行中、更新进行中是二期/阶段 4 加的原因,不能说成「已有一次试运行」
      else sbSay(r.status===429?(j&&j.code==='service_busy'?'😢 沙箱服务正在启动或停止,等它完成再试运行。':(j&&j.code==='setup_busy'?'😢 沙箱正在安装部署,等它完成再试运行。':(j&&j.code==='update_running'?'😢 工坊正在检查或安装更新,等它完成再试运行。':'😢 已有一次试运行在进行,等它结束或者先停止它。'))):'😢 没法开始:'+err,true);
      sbRenderFormLock();return;
    }
    // 带 --yes 重跑:记下上一轮确认卡列出的事(扫描没跑成时是空的),重跑标记在这次扫描结果还没到时先写它
    let yes=[];
    if(body.confirmFor&&sbState&&sbRun){
      const pg=sbStepOf(sbMod.judgeSandboxRun(sbState,sbRun),'guard');
      yes=(pg&&pg.risks?pg.risks.map(function(x){return x.label}):[]);
    }
    sbBegin(j.run,body);sbYesRisks=yes;
  }catch(e){
    sbBusy=false;sbSay('😢 没法开始:'+sbErrText(e),true);sbRenderFormLock();
  }
}
function sbRerunnable(){return !!(sbFormReq&&sbFormReq.pluginRef)}
function sbRerun(sec){
  if(!sbRerunnable()){sbSay('😢 刷新页面后这次的参数没有保留,请重新填写再运行。',true);return}
  sbStart({pluginRef:sbFormReq.pluginRef,entry:sbFormReq.entry,argsText:sbFormReq.argsText,timeoutSec:sec||sbFormReq.timeoutSec});
}
/** 刷新页面后接上工坊那边的那次试运行:表单按记录回填;参数值不在记录里,留空由用户重填。 */
function sbFillFormFromRun(){
  const t=sbTargetOf(sbRun.pluginRef);
  if(!t)return;
  sbPlugin.value=t.ref;sbOnPlugin();
  const e=sbRun.entry||'';
  if((t.entries||[]).some(function(x){return x.id===e}))sbEntry.value=e;else{sbEntry.value='';sbEntryManual.value=e}
  if(sbRun.timeoutSec!==null&&sbRun.timeoutSec!==undefined)sbTimeout.value=sbRun.timeoutSec;
  sbOnEntry();
}
// ---- 轮询:400 毫秒一次的 setTimeout 链(不重叠);进程结束后拉到最后一行就停;连续 10 次失败停下 ----
function sbSchedule(ms){clearTimeout(sbTimer);sbTimer=setTimeout(sbPoll,ms)}
async function sbPoll(){
  if(!sbRun)return;
  try{
    const r=await fetch('/api/sandbox/run?id='+encodeURIComponent(sbRun.id)+'&since='+sbSince);
    if(r.status===404){
      // 工坊重启过:这次试运行的记录没了,内存里的运行历史也跟着没了 —— 历史区不能留着重启前的旧列表,顺手重取一次
      // (sbLoadHistory 自己吞掉读不到的错,只在历史区写一句)。服务状态也一样:重启前显示的「在跑」多半已经不在了,
      // 别等人手点刷新(sbLoadService 同样自己吞掉读不到的错)。这不是定时轮询:只有页面发现工坊重启过的这一回才重取
      sbOffline('😢 这次试运行的记录已经没了(工坊可能重启过)。');sbLoadHistory();sbLoadService();return
    }
    const j=await r.json();
    if(!r.ok||!j||!j.ok)throw new Error((j&&j.error)||('HTTP '+r.status));
    sbFails=0;
    sbRun=j.run;sbStderr=String(j.stderrTail||'');
    // 每一行原样交给共享模块:页面自己 JSON.parse;后端转给页面的路上不解析、不改写(方案 6.3),只在一次试运行结束时解析一遍记历史
    (j.lines||[]).forEach(function(l){sbMod.applySandboxLine(sbState,l.text,l.stage,l.n)});
    sbSince=j.run.total;
    sbRender();
    // 停止的应答先于这一轮回来:现在拿到的才是最终状态,收尾的话到这儿才能按结论写
    if(sbStopNote&&!j.run.alive){sbStopNote=false;sbSay(sbStopLine())}
    // 进程结束后工坊已经记下这一条(以 close 收尾):这时再取运行历史,新的一条才在;没读到只在历史区写一句,不进轮询的重试。
    // 服务状态也在这时重取一次(试运行可能启动或停止了沙箱服务):sbLoadService 自己吞掉读不到的错
    if(j.run.alive)sbSchedule(SB_POLL_MS);else{sbRenderFormLock();sbLoadHistory();sbLoadService()}
  }catch(e){
    if(++sbFails>=10)sbOffline('😢 连不上工坊,点「重试」。');else sbSchedule(SB_POLL_MS);
  }
}
function sbOffline(text){
  sbEmpty(sbCard);const box=sbPut(sbCard,'div','sb-card sb-card-dashed');
  sbPut(box,'div','sb-card-t',text);
  const acts=sbPut(box,'div','sb-acts');
  sbBtn(acts,'重试',function(){if(sbRunning())sbSchedule(0);else sbOpen()});
  sbShow(sbCard,true);
}
function sbStop(){
  if(!sbRunning())return;
  if(!confirm('停止后这次试运行就中断了,还没出结果的话这次就没有结果。如果沙箱服务是这次才启动的,会一起被关掉;如果是之前就在跑的,它会留着,里面已经开始的调用不一定马上停。确定停止吗?'))return;
  sbStopping=true;sbSay('⏹ 正在停止…');sbRender();
  fetch('/api/sandbox/stop',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({runId:sbRun.id})})
    .then(function(r){return r.json()})
    .then(function(j){
      sbStopping=false;
      // 三种应答各给一句收尾的话:不能让「⏹ 正在停止…」一直挂在运行按钮旁边。
      // 真停掉了的那句按结论说(sbStopLine):页面还不知道进程已经结束时先记一笔,等下一次轮询拿到了再写
      if(!j||j.ok===false)sbSay('😢 没停掉:'+((j&&j.error)||'未知错误'),true);
      else if(j.stopped===false&&j.note&&!j.stopFailed)sbSay(j.note);
      else if(j.ok&&j.stopped===false)sbSay('⏹ 已经发出停止,但还没等到进程退出:可以再点一次停止。');
      else if(j.ok&&sbRun&&!sbRun.alive)sbSay(sbStopLine());
      else if(j.ok){sbStopNote=true;sbSay('⏹ 已经停止,正在取最后的事件…')}
      sbRender();
    })
    .catch(function(e){sbStopping=false;sbSay('😢 没停掉:'+sbErrText(e),true);sbRender()});
}
/** 停止之后那句收尾的话。结论以结果卡为准:停止落在总结事件之后时(脚本已经把结果发出来、进程还没退干净),
 *  卡片仍是那一次的结果,这里不能再写「没有结果」;其余情况只说停止这件事本身,不替卡片下结论。 */
function sbStopLine(){
  const v=sbMod.judgeSandboxRun(sbState,sbRun);
  if(v.id==='stopped')return '⏹ 已停止:这次试运行中断,没有结果。';
  if(v.final)return '⏹ 已停止:按停止之前脚本已经发出了总结事件,结论看结果卡(进程是被结束的,所以进程退出码和事件里的对不上)。';
  return '⏹ 已按 PID 停止。';
}
function sbElapsedText(){
  const sec=Math.max(0,Math.floor((Date.now()-(sbRun.startedAt||Date.now()))/1000));
  return '已进行 '+Math.floor(sec/60)+' 分 '+(sec%60)+' 秒';
}
// ---- 画界面:每次都按当前的状态重画(事件最多十几条,重画是确定的);原始流只追加新行 ----
function sbRender(){
  if(!sbRun)return;
  const v=sbMod.judgeSandboxRun(sbState,sbRun);
  sbRenderProgress(v);sbRenderCard(v);sbRenderPreview();sbRenderRaw();sbRenderStderr();
}
/** 七步进度条(方案 7.4)。脚本没起来、整条流版本不认识时不出进度条;图标、文字、颜色三样同时有。 */
function sbRenderProgress(v){
  const show=v.id!=='spawn_failed'&&v.id!=='unknown_version';
  sbShow(sbProgress,show);
  if(!show)return;
  sbEmpty(sbProgress);
  const head=sbPut(sbProgress,'div','sb-sec');
  sbPut(head,'span',null,'进度');
  const cur=sbMod.SANDBOX_STEPS[v.progress.current-1];
  sbPut(head,'span','sb-pos',sbRun.alive?(sbRun.stage!=='run'?'准备中:'+sbPrepLabel(sbRun.stage):'第 '+v.progress.current+'/7 步:'+(cur?cur.name:'')):'已结束');
  if(sbRun.alive)sbPut(head,'span','sb-pos','有的步骤要等几分钟,可以放心等。');
  if(v.prep.length){
    const ps=sbPut(sbProgress,'div','sb-preps');
    // 图标和文字是两个 span:状态色只落在图标上,文字是 --ink(方案 7.4)
    v.prep.forEach(function(p){
      const s=sbPut(ps,'span','sb-prep');
      sbPut(s,'span',p.state==='failed'?'sb-i-err':p.state==='passed'?'sb-i-ok':p.state==='unknown'?null:'sb-i-warn',p.icon);
      sbPut(s,'span',null,p.label);
    });
  }
  // 带 --yes 重跑时把这次确认过的事亮出来(方案 6.9)。写什么按第 4 步(guard)已经收到的事件来:
  //   还没收到 guard 的事件 → 进行中就说「扫描结果还没到」,已经结束就说「没走到扫描这一步」;上一轮确认时列出的事
  //   另起一句写明是上一轮的;scanned=false 或最后一条是 warn(能力扫描失败/未完成,--yes 跳过了确认)→ 这次没有扫描结果;
  //   扫描跑成了、列了会做的事 → 原样列出;没列 → 「这次扫描没有列出会做的事」。
  // 以前的写法在事件到之前就写「这次扫描没有列出会做的事」,那是替 forge 下结论。
  if(sbRun.yesUsed){
    const g=sbStepOf(v,'guard'),y=sbPut(sbProgress,'div','sb-yes');
    sbPut(y,'span','sb-i-warn','⚠');
    const last='上一轮确认时列出的是:'+sbYesRisks.join('、')+'。';
    let text='本次已带 --yes(你刚确认过):';
    if(!g||g.status===null){
      text+=sbRun.alive?'这一轮的扫描结果还没到。':'这次没有走到扫描这一步,没有新的扫描结果。';
      if(sbYesRisks.length)text+=last;
    }else if(g.scanned===false||g.status==='warn'){
      text+='这一轮的能力扫描失败或未完成,--yes 跳过了确认:这次没有扫描结果。';
    }else if(g.risks&&g.risks.length){
      text+=g.risks.map(function(x){return x.label}).join('、');
    }else{
      text+='这次扫描没有列出会做的事。';
    }
    sbPut(y,'span',null,text);
  }
  // 盲区提示(guard 有盲区、扫描失败/未完成):进度条上方明说结论只覆盖已分析部分,不单独留一句「未发现」
  const blindHint=sbMod.sandboxBlindHint(v);
  if(blindHint)sbPut(sbProgress,'div','sb-note plain',blindHint);
  const fill=sbPut(sbPut(sbProgress,'div','sb-bar'),'i');
  fill.style.width=Math.round(v.progress.done*100/7)+'%';
  const grid=sbPut(sbProgress,'div','sb-steps');
  v.steps.forEach(function(s,i){
    const cell=sbPut(grid,'div','sb-step sb-st-'+s.state+(s.state==='missing'||s.state==='mismatch'||s.state==='unknown'?' miss':'')+(s.state==='confirm'?' confirm':''));
    const h=sbBtn(cell,'',function(){sbStepOpen[i]=!sbStepOpen[i];sbRender()});
    h.className='sb-step-h';h.title='点开看这一步的详情';
    h.setAttribute('aria-expanded',sbStepOpen[i]?'true':'false');
    sbPut(h,'span','sb-step-i',s.icon);
    sbPut(h,'span','sb-step-n',s.n+' '+s.name);
    sbPut(h,'span','sb-step-s',s.label);
    if(!sbStepOpen[i])return;
    const b=sbPut(cell,'div','sb-step-b');
    const line=function(label,value){const row=sbPut(b,'div');sbPut(row,'b',null,label+':');sbPut(row,'span',null,String(value))};
    line('状态',s.status===null?SB_NONE:s.status+(s.count>1?'(这一步收到了 '+s.count+' 条事件,以最后一条为准)':''));
    line('HTTP 码',s.httpStatus===null?SB_NONE:String(s.httpStatus));
    line('日志',s.logPath===null?SB_NONE:s.logPath);
    line('说明(原文)',s.detail===null?SB_NONE:sbMod.clipText(s.detail));
    (s.hints||[]).forEach(function(x){sbPut(b,'div',null,x)});
    if(s.key==='guard'){
      if(s.risks)line('会做的事(data.risks)',s.risks.length?s.risks.map(function(x){return x.label}).join('、'):'(空列表)');
      if(s.scanned===true||s.scanned===false)line('扫描跑成了没有(data.scanned)',s.scanned?'true':'false');
      if(s.scanStatus!==null&&s.scanStatus!==undefined)line('扫描状态(data.scan_status)',String(s.scanStatus));
      if(s.scanError!==null&&s.scanError!==undefined)line('扫描失败或未完成的原因(data.scan_error)',sbMod.clipText(s.scanError));
      if(s.scanWarnings)line('扫描告警(data.scan_warnings)',s.scanWarnings.length?s.scanWarnings.join('、'):'(空列表)');
      if(s.filesAnalyzed!==null&&s.filesAnalyzed!==undefined)line('分析了几个文件(data.files_analyzed)',String(s.filesAnalyzed));
      if(s.blindSpots){
        const bs=s.blindSpots;
        if(bs.available===false)line('盲区(data.blind_spots.available)','false(没有报告可读,盲区未知)');
        else{
          if(bs.blindSpotFilesCount!==null)line('盲区文件(data.blind_spots.blind_spot_files_count)',String(bs.blindSpotFilesCount)+(bs.blindSpotFilesTruncated===true?'(只列了前 '+(bs.limit===null?'?':bs.limit)+' 条,另有 '+(bs.blindSpotFilesOmitted===null?0:bs.blindSpotFilesOmitted)+' 条省略)':''));
          if(bs.notAnalyzedCount!==null)line('没分析到的条数(data.blind_spots.not_analyzed_count)',String(bs.notAnalyzedCount)+(bs.notAnalyzedTruncated===true?'(只列了前 '+(bs.limit===null?'?':bs.limit)+' 条,另有 '+(bs.notAnalyzedOmitted===null?0:bs.notAnalyzedOmitted)+' 条省略)':''));
          if(bs.labels&&bs.labels.length)line('盲区标签(data.blind_spots.labels)',bs.labels.join('、'));
        }
      }
      const blindText=function(x){return (x&&x.path?x.path:'(没有路径)')+(x&&x.label?'（'+x.label+'）':'')+(x&&x.reason?' 原因:'+x.reason:'')};
      if(s.blindSpotFiles&&s.blindSpotFiles.length)line('盲区文件(data.blind_spot_files)',s.blindSpotFiles.map(blindText).join('；'));
      if(s.notAnalyzed&&s.notAnalyzed.length)line('没分析到的内容(data.not_analyzed)',s.notAnalyzed.map(blindText).join('；'));
      if(s.blindSpots&&s.blindSpots.notes&&s.blindSpots.notes.length)line('盲区汇总说明(data.blind_spots.notes)',s.blindSpots.notes.map(function(n){return (n.label||n.reason||n.list||'(没有标签)')+(n.omitted?' 省略 '+n.omitted+' 条':'')}).join('；'));
    }
    if(s.key==='dry_load'&&s.mode!==null&&s.mode!==undefined)line('装载方式(data.mode)',sbMod.clipText(s.mode,300));
    if(s.line!==null){const row=sbPut(b,'div');sbBtn(row,'在原始事件流里查看',function(){sbOpenLine(s.line)},'sb-link')}
  });
  const notes=sbPut(sbProgress,'div',null);
  if(v.id==='prep_failed'&&sbRun.stageAborted==='没确认停掉')sbPut(notes,'div','sb-card-s','⚠ 没确认停掉:停止沙箱服务之后,没能确认它已经退出。为了不沿用旧的沙箱服务,这次没有继续;等它停了再试。');
  v.notes.forEach(function(n){if(n.kind==='multi_run'||n.kind==='overflow')sbPut(notes,'div','sb-card-s',n.text)});
  if(v.rejected.text)sbPut(notes,'div','sb-card-s',v.rejected.text);
  // 装载方式(方案 7.7):只在第 5 步(dry_load)真发过事件时显示,到本次运行结束;它不改变结论
  const dryView=sbStepOf(v,'dry_load');
  if(dryView&&dryView.status!==null)sbPut(notes,'div','sb-note plain',v.loadMode.text);
}
function sbIconClass(v){
  if(v.id==='passed')return 'sb-i-ok';
  if(v.id==='failed'&&(v.exitCode===10||v.exitCode===14))return 'sb-i-err';
  if(v.tone==='warn')return 'sb-i-warn';
  return null;
}
/** 「谁能修 / 下一步」(方案 7.2、8.2)。全是 forge 文档写明的事实或标签的白话,不猜。 */
function sbNextText(v){
  const c=v.exitCode;
  // 退出码 10 而且停在第 6 步之前(就是第 5 步干装载没过):宿主没起、入口没被调用、没有宿主日志(真跑记录 02-demo_broken),
  // 那就别让人去看日志末尾和入口代码,该看的是干装载的报告
  if(v.id==='failed'&&c===10)return sbFailedBeforeHost(v)?'谁能修:插件作者。下一步:看干装载的报告,改 plugin.toml 或入口代码。':'谁能修:插件作者。下一步:看下面的失败说明和日志末尾,改入口代码。';
  if(v.id==='failed'&&c===11)return '谁能修:你或插件作者。下一步:先在沙箱里装依赖,或让作者补上依赖声明。';
  if(v.id==='failed'&&c===12)return '这不是插件的 bug,是平台的限制。下一步:确认插件是不是一定要用这个能力。';
  if(v.id==='failed'&&c===13){
    // 退出码 13 里「插件在宿主里没在跑」的这一种(原因标签 NOT_READY / PLUGIN_NOT_RUNNING / PLUGIN_CRASHED,判定模块的 pluginNotRunning,
    // forge 归 sandbox 退 13,sandbox.py:1403-1404):插件登记在宿主里、调用时没在跑,不是沙箱环境的事,环境检查查不出它 ——
    // 和退 10 停在第 6 步之前还让人去看日志末尾是同一类错位。宿主对「登记了但没在跑」给的提示是「POST /plugin/ 加插件 id 再加 /start」
    // (plugin/runs/trigger_service.py:257)。这段脚本里(注释也一样)别写尖括号包住的英文名:tools/static_check.py 的标签配对
    // 是拿正则在整份主页里找标签,那样的片段会被当成一个没闭合的标签,主页最后那个 script 闭合就配不上(2026-12-06 踩过)
    if(v.pluginNotRunning)return '插件在宿主里没在跑。谁能修:你或插件作者。下一步:看 plugin.toml 里的 auto_start(不是 true,宿主就不会自动启动这个插件),或让宿主启动这个插件后再试;宿主对「登记了但没在跑」给的提示是 POST /plugin/'+(sbRun.pluginId||'…')+'/start。';
    return '谁能修:管沙箱和环境的人。下一步:看日志末尾,先做一次环境检查。';
  }
  if(v.id==='failed'&&c===14)return '先把沙箱里的宿主源码同步到钉住的版本再试;还是不行也是宿主接口版本的问题,别改插件,把原始事件流发给维护 forge 的人。';
  if(v.id==='failed'&&c===16){
    if(v.timeoutKind==='client_timeout')return '等了 '+sbRun.timeoutSec+' 秒还没结束,沙箱已经请求取消。入口可能就是慢,可以加长等待再跑;经常这样要看入口为什么慢。';
    if(v.timeoutKind==='host_timeout')return '撞上了宿主自己的时限(宿主默认单个入口 30 秒、整次 300 秒)。是入口太慢,把上面的等待调大没用。';
    if(v.timeoutKind==='canceled')return '这次运行在宿主里被取消了。';
    // 16 的归因和原因标签都不固定:认识的标签给中文名但不解释,没见过的照 8.2 写
    return v.reason.raw===null?'原因标签:'+SB_NONE+' — 不做解释。':(v.reason.known?('原因标签:'+v.reason.raw+'('+v.reason.zh+'):工坊不解释这一种,请看原始事件流。'):('原因标签:'+v.reason.raw+' — 工坊不认识这个标签,不做解释。'));
  }
  if(v.id==='prep_failed')return sbRun.stageAborted?'为了不沿用旧的沙箱服务,这次没有继续。等它停了再试。':((v.stage&&v.stage.name==='stop')?'停止沙箱服务没成功,这次没有继续试运行。谁能修:你。下一步:看上面的说明(forge 报告的原因)和下面的原始事件流。':'谁能修:你。下一步:看上面的说明。常见原因是选的文件夹不是插件目录(里面没有 plugin.toml)。');
  if(v.id==='spawn_failed')return '下一步:再跑一次;还不行就把这一行转给维护工坊的人。没起来的阶段:'+(v.spawn&&v.spawn.stage?sbPrepLabel(v.spawn.stage):SB_NONE);
  if(v.id==='unknown_version')return '请更新工坊。可以复制原始事件流留证。';
  if(v.id==='inconclusive')return v.inconclusiveKind==='unknown_exit_code'?'工坊不猜,请把原始事件流发给维护 forge 的人。':'请看原始事件流。';
  if(v.id==='incomplete')return '多半是沙箱脚本自己出错了,展开下面的 stderr 看看。';
  return '';
}
/** 失败发生在第 6 步(启动沙箱服务)之前:宿主没起、入口没被调用、没有宿主日志。看第一个没过的步是不是前五步之一。 */
function sbFailedBeforeHost(v){
  const at=v.steps.findIndex(function(s){return s.state==='failed'});
  return at>=0&&at<5;
}
/** auto_start 提醒的那一句。这一行读自 plugin.toml,不是事件;按这次失败停在哪一步说话 ——
 *  宿主起来了、入口调过(第 6、7 步)才可能是「没自动启动」的锅,没走到那儿就别往这上面引(真跑记录 02-demo_broken 停在第 5 步)。
 *  干装载没过时:没写 auto_start 本身就是 forge 报的问题之一(dry_load.py:185-187 只把「没写」当问题,显式写 false 不算;
 *  有问题就退 1,:468),事件里的说明看得见这一条就照实说(「看得见」由判定模块认:结论对象的 dryLoadFlagsAutoStart;页面脚本
 *  只展示 detail,不拿它做判断);第 5 步更早就没过的,和 auto_start 无关。 */
function sbAutoStartText(v,tgt){
  const raw=tgt.autoStart===false?'false':'没写';
  const dry=sbStepOf(v,'dry_load')||{state:'pending'};
  if(!sbFailedBeforeHost(v))return 'plugin.toml 里 auto_start 是 '+raw+':宿主不会自动启动这个插件,入口调不通可能和这有关。';
  if(dry.state==='failed'&&tgt.autoStart!==false)return 'plugin.toml 里 auto_start 是 没写:'+(v.dryLoadFlagsAutoStart?'干装载把 auto_start 列为问题之一 —— ':'')+'forge 的干装载只要 plugin.toml 没写 auto_start 就过不了。';
  if(dry.state==='failed')return 'plugin.toml 里 auto_start 是 false:干装载不把显式的 false 当问题,这次没过是别的原因,看上面干装载的说明。';
  return 'plugin.toml 里 auto_start 是 '+raw+':这次没走到启动宿主、调用入口那一步,和这次失败无关。';
}
/** 试运行结果卡上的固定一句(和这次结果无关):说清试运行不覆盖的范围,纯文本,不是事件里的数据。 */
const SB_SCOPE_NOTE='推送和 LLM 工具不在试运行范围';
function sbRenderCard(v){
  sbEmpty(sbCard);sbShow(sbCard,true);sbTickEl=null;
  if(v.id==='running'){
    const card=sbPut(sbCard,'div','sb-card sb-card-tint');
    sbPut(card,'div','sb-card-t',v.title);
    sbPut(card,'div','sb-card-s','进程号是工坊记下的,事件里没有这一项。');
    sbTickEl=sbPut(card,'div','sb-card-s',sbElapsedText());
    const acts=sbPut(card,'div','sb-acts');
    const stop=sbBtn(acts,sbStopping?'⏹ 正在停止…':'⏹ 按 PID 停止',sbStop);stop.disabled=sbStopping;
    if(sbRun.stopFailed)sbPut(card,'div','sb-card-s bad','😢 没停掉:'+sbRun.stopFailed+'。可以再点一次停止,或在任务管理器里结束进程号 '+(v.pid===null?'(后端没给)':v.pid)+'。');
    return;
  }
  if(v.id==='confirm_required'&&!sbYesDismissed){sbRenderRisk(v);return}
  const tone=v.tone==='err'?'sb-card-err':v.tone==='warn'?'sb-card-warn':v.tone==='ok'?'sb-card-ok':v.tone==='dashed'?'sb-card-dashed':'sb-card-tint';
  const card=sbPut(sbCard,'div','sb-card '+tone);
  const t=sbPut(card,'div','sb-card-t');
  sbPut(t,'span',sbIconClass(v),v.icon+' ');
  sbPut(t,'span',null,v.title.startsWith(v.icon)?v.title.slice(v.icon.length).trim():v.title);
  if(v.id==='confirm_required')sbPut(card,'div','sb-card-s ink','已收起确认:这次没有调用入口。想继续就点「再跑一次」,会重新弹出确认。');
  const next=sbNextText(v);
  if(next)sbPut(card,'div','sb-card-s ink',next);
  // 试运行范围的固定说明(结果卡都有;运行中的卡、确认卡、一键部署的卡不经过这里)
  sbPut(card,'div','sb-card-s',SB_SCOPE_NOTE);
  // 盲区提示(guard 有盲区、扫描失败/未完成):结果卡上也明说结论只覆盖已分析部分,不单独留一句「未发现」
  const blindNote=sbMod.sandboxBlindHint(v);
  if(blindNote)sbPut(card,'div','sb-card-s ink',blindNote);
  // 失败说明(方案 7.2、7.6):总结事件自己的 detail;它没有时,判定模块并入了第一条没过的步骤事件的 detail,并标了来自第几步。
  // 卡片里最多 200 字,全文在原始事件流的那一行里。以前卡片不写这一行,「下一步:看下面的失败说明」下面却是空的
  const tgt=sbTargetOf(sbRun.pluginRef);
  if(v.id!=='passed'&&v.id!=='prep_failed'&&v.detail!==null&&v.detail!==undefined){
    const step=v.detailFrom===null?null:v.steps[v.detailFrom-1];
    const line=v.detailFrom===null?v.finalLine:(step?step.line:null);
    const row=sbPut(card,'div','sb-card-s');
    sbPut(row,'span','sb-h-inline','说明(事件原文'+(v.detailFrom===null?'':',来自第 '+v.detailFrom+' 步')+'):');
    sbPut(row,'span',null,sbMod.clipText(v.detail));
    // forge 自己把这段说明截掉了时,原始事件流里那一行也是截过的,就不叫「看全文」
    if(line!==null&&line!==undefined)sbBtn(row,v.detailCut?'看事件里的原文':'看全文',function(){sbOpenLine(line)},'sb-link');
    if(v.detailCut){
      const dryCut=v.detailCut===400;
      sbPut(card,'div','sb-card-s ink','forge 把这段说明截在 '+v.detailCut+' 字,后面没有了。'+(dryCut?'完整的干装载报告要用这条命令自己跑一次。':''));
      // 干装载失败那条截在 400 字(sandbox.py:1839):给一条单独跑干装载的整行命令(forge 的第 0 步,F/SKILL.md:103)。只复制,不执行
      if(dryCut&&tgt&&tgt.dryLoadCmd){
        const acts=sbPut(card,'div','sb-acts');
        sbBtn(acts,'📋 复制干装载的整行命令',function(){sbCopy(tgt.dryLoadCmd)},'ghost');
        sbPut(acts,'span','sb-msg','它和第 5 步做的是同一件事,报告不截断。-B 是让 Python 不往 forge 的脚本目录里写缓存文件:写进去了会过不了工坊的 forge 核对,试运行就起不来了。');
      }
    }
  }
  // auto_start 提醒:这一行读自 plugin.toml,不是事件
  if(v.autoStartMatters&&tgt&&tgt.autoStart!==true){
    sbPut(card,'div','sb-card-s ink',sbAutoStartText(v,tgt));
    sbPut(card,'div','sb-card-s','这一行读自 plugin.toml,不是事件。');
  }
  // 一致性检查只标注,不改变结论(方案 7.2)
  v.notes.forEach(function(n){if(n.kind==='attribution_mismatch'||n.kind==='attribution_missing'||n.kind==='exit_code_mismatch')sbPut(card,'div','sb-card-s ink',n.text)});
  if(v.facts.length){
    sbPut(card,'div','sb-h','事件里写了什么');
    const fs=sbPut(card,'div','sb-facts');
    v.facts.forEach(function(f){const row=sbPut(fs,'div');sbPut(row,'span','sb-k',f.label+'('+f.field+')');sbPut(row,'span','sb-v',f.text)});
  }
  if(v.id==='prep_failed'){
    sbPut(card,'div','sb-h','后端记下的');
    const fs=sbPut(card,'div','sb-facts');
    sbFact(fs,'阶段',v.stage?v.stage.label:SB_NONE);
    sbFact(fs,'退出码',v.exitCode===null?SB_NONE:String(v.exitCode));
  }
  if(v.privacy){
    sbPut(card,'div','sb-card-s',v.privacy.text);
    sbPut(card,'div','sb-card-s','路径来自事件。「7 天」是 forge 的默认保留期,不是事件里的数。');
  }
  if(sbExportNote)sbPut(card,'div','sb-card-s',sbExportNote);
  sbRenderActs(card,v);
  if(v.didPluginAdd)sbCopyNote(card,v);
}
/** 下一步按钮(方案 7.6)。复制的命令都是后端拼好的整行(绝对路径),只复制、不执行。 */
function sbRenderActs(card,v){
  const acts=sbPut(card,'div','sb-acts'),c=(sbSt&&sbSt.commands)||{};
  const list=v.actions.slice();
  if(v.id==='confirm_required')list.push('rerun','copy_raw_stream');
  list.forEach(function(a){
    let b=null;
    if(a==='rerun')b=sbBtn(acts,'再跑一次',function(){sbRerun(0)});
    else if(a==='longer_timeout')b=sbBtn(acts,'⏱ 加长等待再跑一次',function(){sbRerun(Math.min(300,(sbFormReq&&sbFormReq.timeoutSec||60)*2))});
    else if(a==='view_export')sbBtn(acts,'查看返回结果',function(){sbViewExport(v)});
    else if(a==='copy_summary')sbBtn(acts,'📋 复制失败摘要',function(){sbCopy(sbSummary(v))},'ghost');
    else if(a==='copy_raw_stream')sbBtn(acts,'📋 复制原始事件流(不含 export)',function(){sbCopy(sbRawForCopy())},'ghost');
    else if(a==='copy_install_cmd'&&c.install)sbBtn(acts,'📋 复制装依赖的命令',function(){sbCopy(c.install)},'ghost');
    else if(a==='copy_doctor_cmd'&&c.doctor)sbBtn(acts,'📋 复制环境检查的命令',function(){sbCopy(c.doctor)},'ghost');
    else if(a==='copy_sync_cmd'&&c.sync)sbBtn(acts,'📋 复制同步命令',function(){sbCopy(c.sync)},'ghost');
    if(b&&!sbRerunnable()){b.disabled=true;b.title='刷新页面后这次的参数没有保留:重新填好参数,点「开始试运行」'}
  });
  // 复现包(二期,方案 9.2):所有已结束的结果卡上都有,除了「等你确认」那张(那次没有调用入口,没东西可复现)。点了先出预览,看过再复制。
  // 加在循环之外:循环里造出来的每个按钮,末尾那一句都会按 sbRerunnable() 灰掉 —— 刷新页面后 sbFormReq 是空的,
  // 放进循环里会连它一起灰掉。刷新之后这个按钮照常能点(复现命令里带不了参数值而已)
  if(v.id!=='confirm_required')sbBtn(acts,'复制复现包',sbReproOpen,'ghost');
  // 让 AI 帮我修(二期,方案 9.5):只有没跑通的工作区插件(ws:)与已关联外部插件(ext:)的卡上才有(见 sbFixOffered;沙箱里已有的 sb: 不给)。同样加在循环之外,理由同上;哈基米正在做任务时灰着并写明原因
  if(sbFixOffered(v)){
    const fix=sbBtn(acts,'让 AI 帮我修',sbFixOpen,'ghost');
    // 哈基米正在做任务时灰着:原因不只写在鼠标悬停才看得到的地方,按钮行里同时放一句看得见的
    if(sbFixBusy()){fix.disabled=true;fix.title=SB_FIX_BUSY;sbPut(acts,'span','sb-msg',SB_FIX_BUSY)}
  }
  if(v.id==='failed'&&v.exitCode===11&&!c.install)sbPut(acts,'span','sb-msg','当前的解释器没有 venv,命令行里也找不到 uv:「装依赖」的命令给了也跑不通。');
}
/** 做过 plugin-add 之后说清副本在哪(决定第 10 条:跑完不自动撤),并给一条可复制的 plugin-rm 整行命令。 */
function sbCopyNote(card,v){
  const tgt=sbTargetOf(sbRun.pluginRef);
  sbPut(card,'div','sb-h','放进沙箱的副本');
  // 能走到这里说明做过 plugin-add,那只发生在克隆模式(外部模式下后端不收工作区插件),所以副本一定在沙箱文件夹里
  sbPut(card,'div','sb-card-s ink','副本在 '+(sbSt.repoDir||SB_NONE)+'\\\\plugin\\\\plugins\\\\'+(sbRun.pluginId||'')+'\\\\(读自沙箱配置)。跑完不会自动撤掉;不想要了,复制下面这条命令到命令行里跑。');
  if(tgt&&tgt.removeCmd){const acts=sbPut(card,'div','sb-acts');sbBtn(acts,'📋 复制撤掉插件的命令',function(){sbCopy(tgt.removeCmd)},'ghost')}
  else sbPut(card,'div','sb-card-s','(插件清单里已经没有这一项,给不出撤掉的命令:去 forge 的文档里查 plugin-rm 的写法)');
}
/** 退出码 20 的确认卡(方案 7.5):每项一个勾选框,全勾上才能带 --yes 重跑;确认只对接下来这一次有效。
 *  试运行保护扫描(guard)的 data 还带扫描状态与盲区:有盲区时在勾选项之外列出没扫描到的部分;
 *  扫描失败/未完成(scanned=false)时写明 scan_status / scan_error / scan_warnings 与已扫描部分,不能显示成没事。 */
function sbRenderRisk(v){
  const card=sbPut(sbCard,'div','sb-card sb-card-warn');
  const t=sbPut(card,'div','sb-card-t');
  sbPut(t,'span','sb-i-warn','✋ ');
  sbPut(t,'span',null,v.title.slice(v.icon.length).trim());
  sbPut(card,'div','sb-card-s ink','这次试运行没有调用入口,确认前连干装载都没跑,插件代码没有导入、没有执行。这只是防手滑:扫描只读源码,运行时拼出来的路径、动态加载的代码扫不到。扫描失败或未完成时也要先确认;没分析到的部分会列在下面,扫描结论只覆盖已分析部分。');
  // 扫描失败/未完成:原因、状态、告警、已扫描部分发现的事
  if(v.scanned===false){
    const info=sbPut(card,'div','sb-card-s ink');
    sbPut(info,'div',null,'能力扫描失败或未完成:');
    sbPut(info,'div',null,'扫描状态(data.scan_status):'+(v.scanStatus===null||v.scanStatus===undefined?'（事件里没有这一项）':v.scanStatus));
    sbPut(info,'div',null,'原因(data.scan_error):'+(v.scanError===null||v.scanError===undefined?'（事件里没有这一项）':sbMod.clipText(v.scanError)));
    if(v.scanWarnings&&v.scanWarnings.length)sbPut(info,'div',null,'扫描告警(data.scan_warnings):'+v.scanWarnings.join('、'));
    sbPut(info,'div',null,v.risks&&v.risks.length?'已扫描部分发现:'+v.risks.map(function(x){return x.label}).join('、'):'已扫描部分没有列出会做的事,不代表没有。');
  }
  const box=sbPut(card,'div','sb-risk');
  const need=v.scanned===false?[{label:null}]:v.risks;
  const keyOf=function(r){return r.label===null?'__noscan':r.label};
  need.forEach(function(r){
    const lab=sbPut(box,'label');
    const cb=sbPut(lab,'input');cb.type='checkbox';cb.checked=!!sbRiskChecks[keyOf(r)];
    cb.onchange=function(){sbRiskChecks[keyOf(r)]=cb.checked;sbRender()};
    if(r.label===null){
      sbPut(lab,'span',null,'我知道这次没有扫描结果 — 试运行保护没能扫描这个入口,不知道它会做什么。');
      const guard=sbStepOf(v,'guard');
      sbPut(box,'p',null,'上一步的说明:'+(guard&&guard.detail!==null&&guard.detail!==undefined?sbMod.clipText(guard.detail):SB_NONE));
    }else{
      sbPut(lab,'span',null,'我知道这个插件会【'+r.label+'】');
      sbPut(box,'p',null,r.known?SB_RISK_TEXT[r.label]:(r.label+' — forge 没给这一项的说明,请先看插件代码再决定。'));
    }
  });
  // 没分析到的部分(盲区):只读清单,不参与勾选;事件里没有盲区字段(旧 forge)时不显示;
  // 扫描报告明确没有盲区(available 非 false、totalCount 为 0、两个清单都空)时整段不显示,不写「另有 0 个文件/目录没分析到」
  const bs=v.blindSpots,bsFiles=v.blindSpotFiles||[],na=v.notAnalyzed||[];
  const blindTotal=bs&&typeof bs.totalCount==='number'?bs.totalCount:bsFiles.length+na.length;
  if((bs&&bs.available===false)||blindTotal>0||bsFiles.length||na.length){
    sbPut(card,'div','sb-h','没扫描到的部分(盲区)');
    const blind=sbPut(card,'div','sb-card-s');
    if(bs&&bs.available===false){
      sbPut(blind,'div',null,'能力扫描没有返回报告:盲区未知。下面没有清单,不代表全都看过了。');
    }else{
      const total=blindTotal;
      sbPut(blind,'div',null,'另有 '+total+' 个文件/目录没分析到'+(bs&&bs.labels&&bs.labels.length?'（'+bs.labels.join('、')+'）':'')+';扫描结论只覆盖已分析部分'+(v.filesAnalyzed!==null&&v.filesAnalyzed!==undefined?'（已分析 '+v.filesAnalyzed+' 个文件）':'')+'。');
      if(bs&&bs.truncated===true){
        const omitted=(bs.blindSpotFilesOmitted||0)+(bs.notAnalyzedOmitted||0);
        sbPut(blind,'div',null,'清单最多列前 '+(bs.limit===null?'?':bs.limit)+' 条;截断前共 '+total+' 条'+(omitted>0?'(宿主报告省略了 '+omitted+' 条)':'')+'。');
      }
    }
    const itemText=function(x){return (x&&x.path?x.path:'(没有路径)')+(x&&x.label?'（'+x.label+'）':'')+(x&&x.reason?' 原因:'+x.reason:'')};
    if(bsFiles.length)sbPut(blind,'div',null,'盲区文件(data.blind_spot_files):'+bsFiles.map(itemText).join('；'));
    if(na.length)sbPut(blind,'div',null,'没分析到的内容(data.not_analyzed):'+na.map(itemText).join('；'));
    if(bs&&bs.notes&&bs.notes.length)sbPut(blind,'div',null,'汇总说明(data.blind_spots.notes):'+bs.notes.map(function(n){return (n.label||n.reason||n.list||'(没有标签)')+(n.omitted?' 省略 '+n.omitted+' 条':'')}).join('；'));
  }
  const all=need.length>0&&need.every(function(r){return !!sbRiskChecks[keyOf(r)]});
  const acts=sbPut(card,'div','sb-acts');
  const go=sbBtn(acts,'确认并重跑(带 --yes)',function(){
    if(!sbRerunnable()){sbSay('😢 刷新页面后这次的参数没有保留,请重新填写再运行。',true);return}
    sbStart({pluginRef:sbFormReq.pluginRef,entry:sbFormReq.entry,argsText:sbFormReq.argsText,timeoutSec:sbFormReq.timeoutSec,confirmFor:sbRun.id});
  });
  go.disabled=!all||!sbRerunnable();
  if(!sbRerunnable())go.title='刷新页面后这次的参数没有保留:重新填好参数,点「开始试运行」';
  sbBtn(acts,'先不跑',function(){sbYesDismissed=true;sbRender()},'ghost');
  sbPut(card,'div','sb-card-s','点「先不跑」只是收起确认卡:插件副本仍留在沙箱里,不会自动删掉;如果这个插件设置了自动启动,下次启动沙箱服务时它可能会跟着运行。');
  sbPut(card,'div','sb-card-s','确认只对接下来这一次运行有效,不会记住;插件代码、入口或参数变了都要重新确认。');
  if(sbConfirmError)sbPut(card,'div','sb-card-s bad',sbConfirmError);
  if(v.privacy)sbPut(card,'div','sb-card-s',v.privacy.text);
}
function sbArgKeys(){
  if(!sbFormReq||!sbFormReq.argsText)return [];
  try{const o=JSON.parse(sbFormReq.argsText);return o&&typeof o==='object'&&!Array.isArray(o)?Object.keys(o):[]}catch(e){return []}
}
function sbFactText(v,field){const f=v.facts.find(function(x){return x.field===field});return f?f.text:SB_NONE}
/** 失败摘要里「原因标签」那一行:和复现包共用共享模块的 sandboxReasonLine(规矩只写那一处)。工坊认识的照写、后面附中文名;
 *  不认识的过一遍换参数值(里面和这次参数值相同的片段换成占位),留着长参数值的半截的、刷新页面之后没法核的,原文不写、只放一句占位。 */
function sbSummaryReason(v){
  const f=v.facts.find(function(x){return x.field==='data.reason'});
  const line=sbMod.sandboxReasonLine(f?f.value:undefined,sbFormReq?sbFormReq.argsText:null,false);
  return line.text+line.tail+line.note;
}
/** 失败摘要里「参数的键名」那一行等号后面的值:有键名照列(只写键名);没带参数、带了参数可是空对象的,和运行历史里那一句是同样的两句
 *  (以前这儿对两种都写「(不带参数)」,运行历史却分两句说 —— 同一次试运行两处说法不一,总审查意见第二轮第 1 条);
 *  刷新页面之后的照旧写没有保留。 */
function sbSummaryArgKeys(){
  if(!sbFormReq)return '(刷新页面后没有保留)';
  const keys=sbArgKeys();
  if(keys.length)return keys.join(', ');
  return sbArgsState()==='none'?'（这次不带参数）':'（带了参数,是空对象,里面没有键）';
}
/** 失败摘要:不含 export;参数值不进(「参数的键名」那一行只写键名)。说明原文和原因标签过和「让 AI 帮我修」同一套规矩(总审查意见第 4 条):
 *  说明原文多半是插件写的,里面可能回显这次的参数值 —— 页面手里有这次的参数原文时,和参数值逐字相同的片段换成占位,
 *  留着长参数值的半截(连续十几个字的一段)的整段不带;刷新页面之后没有原文、没法核的也整段不带(各放一句占位,照实说是哪一种)。
 *  最后整个摘要过一遍密钥类脱敏(和复现包同一个规矩:maskSandboxSecrets,能认出来的密钥类内容含 sk-/ghp_、
 *  网址里的用户名:密码@、带 token/key 之类参数的网址、大写 KEY=值 赋值都换成 <已隐去>),再过一遍用户名替换:
 *  日志路径、结果目录、说明原文里用户文件夹下的用户名都换成 <用户>(和复现包同一个规矩)。 */
function sbSummary(v){
  const L=['【试运行失败摘要】(工坊 · 试运行沙箱)'];
  L.push('插件:'+(sbRun.pluginRef||SB_NONE)+'(id '+(sbRun.pluginId||SB_NONE)+')');
  L.push('入口:'+(sbRun.entry||SB_NONE));
  L.push('最长等待(秒):'+(sbRun.timeoutSec===null||sbRun.timeoutSec===undefined?SB_NONE:sbRun.timeoutSec));
  L.push('参数的键名:'+sbSummaryArgKeys());
  L.push('退出码:'+sbFactText(v,'exit_code'));
  L.push('事件状态:'+sbFactText(v,'status'));
  L.push('归因:'+sbFactText(v,'attribution'));
  L.push('原因标签:'+sbSummaryReason(v));
  L.push('宿主里的运行状态:'+sbFactText(v,'data.status'));
  L.push('HTTP 码:create='+sbFactText(v,'data.http.create')+' get='+sbFactText(v,'data.http.get')+' export='+sbFactText(v,'data.http.export')+' cancel='+sbFactText(v,'data.http.cancel'));
  L.push(sbSummaryDetail(v));
  // forge 自己截掉的说明:贴到 issue 里的人得知道后面没有了,别以为插件的问题就这几条(整段没带时也留着这一行:后面确实没有了)
  if(v.detailCut)L.push('注意:forge 把这段说明截在 '+v.detailCut+' 字,后面没有了'+(v.detailCut===400?'(完整的干装载报告要单独跑一次 dry_load.py 才看得到)':'')+'。');
  L.push('日志路径:'+sbFactText(v,'log_path'));
  L.push('结果目录:'+sbFactText(v,'data.artifact_dir'));
  L.push('宿主:版本 '+sbFactText(v,'repro.host.version')+' / SDK '+sbFactText(v,'repro.host.sdk')+' / 提交 '+sbFactText(v,'repro.host.commit'));
  L.push('插件:版本 '+sbFactText(v,'repro.plugin.version')+' / 提交 '+sbFactText(v,'repro.plugin.commit'));
  if(v.id==='prep_failed')L.push('没完成的阶段:'+(v.stage?v.stage.label:SB_NONE)+'(退出码 '+(v.exitCode===null?SB_NONE:v.exitCode)+')');
  v.notes.forEach(function(n){L.push('注意:'+n.text)});
  return sbMod.maskSandboxUserPaths(sbMod.maskSandboxSecrets(L.join('\\n')));
}
/** 失败摘要里「说明」那一行(和「让 AI 帮我修」的正文用同一个判断,共享模块的 describeSandboxArgEcho):没有说明写「工坊没记到」;
 *  和参数值逐字相同的片段换成了占位的,名字后面说一声;整段不带的两种(留着长参数值的半截、刷新页面之后没法核)只放模块给的那一句占位。 */
function sbSummaryDetail(v){
  const e=sbMod.describeSandboxArgEcho(v.detail,sbFormReq?sbFormReq.argsText:null);
  const from=v.detailFrom?'(来自第 '+v.detailFrom+' 步)':'';
  if(e.state==='none')return '说明(原文):'+SB_NONE;
  if(e.state==='masked')return '说明(原文,和参数值相同的片段已换成占位):'+e.text+from;
  return '说明(原文):'+e.text+from;
}
/** 复制用的原始流:被接受的事件把 data.export 换成占位,其余原样;被拒收的行原样复制 ——
 *  除非原文里出现 "export" 字样(只查字样,不读内容),那种整行换成占位,不让 export 漏进剪贴板。 */
function sbRawForCopy(){
  return sbState.lines.map(function(rec){
    if(rec.kind==='event'){
      if(rec.ev.data&&rec.ev.data.export!==undefined&&rec.ev.data.export!==null){const copy=JSON.parse(JSON.stringify(rec.ev));copy.data.export='（已略去 export）';return JSON.stringify(copy)}
      return rec.raw;
    }
    return rec.raw.includes('"export"')?'（已略去:这一行不是面板认识的事件,里面有 export）':rec.raw;
  }).join('\\n');
}
function sbViewExport(v){
  sbOpenLine(v.finalLine===null?0:v.finalLine);
  const d=v.final&&v.final.data&&v.final.data.export;
  const items=d&&Array.isArray(d.items)?d.items:[];
  // forge 的 export 摘要最多只放 8 行(sandbox.py:1423),真实条数在 count 里。条数说 count;摘要是截过的就说「只列出前几条」,
  // 不把摘要的行数说成条数
  const count=d&&Number.isInteger(d.count)?d.count:items.length;
  const fewer=count>items.length;
  sbExportNote='export 里有 '+count+' 条'+(items.length?'(事件里只带了'+(fewer?'前 ':'')+items.length+' 条的标签:'+items.map(function(x){return x&&typeof x.label==='string'?x.label:'(没有标签)'}).join('、')+')':'')+';result 取的是 label=trigger_response 那条,没有这条时是第一条 json。完整的 export 在 forge 的结果目录里,默认保留 7 天。';
  sbRender();
}
/** 原始事件流面板(方案 7.9):每行一个小折叠块;被拒收的行摘要只写原因;export 先给占位,点了才展开原文。 */
function sbRenderRaw(){
  const c=sbState.counts;
  sbRawTitle.textContent='原始事件流(stdout,一行一条) · 共 '+c.total+' 行:事件 '+c.events+' 条,版本不认识 '+c.unknown_version+' 条,不是 JSON '+c.bad_json+' 行,不是事件对象 '+c.bad_shape+' 行';
  const lines=sbState.lines;
  for(let i=sbRawDrawn;lines.length>i;i++){const rec=lines[i];sbRawNodes.set(rec.n,sbDrawLine(rec))}
  sbRawDrawn=lines.length;
}
/** 原始事件流里的一行。parent 不给就是原始事件流面板;启停沙箱服务的折叠块也借它画自己那几行(同一个样子)。 */
function sbDrawLine(rec,parent){
  const det=sbPut(parent||sbRawBody,'details','sb-line'+(rec.kind==='event'?'':' rej'));
  const tag=rec.kind==='event'?rec.step+' · '+rec.status:rec.kind==='bad_json'?'不是 JSON':rec.kind==='bad_shape'?'不是事件对象':'版本不认识:'+String(rec.schema);
  sbPut(det,'summary',null,'#'+rec.n+(rec.stage?' ['+rec.stage+']':'')+' '+tag);
  const holder={det:det,expand:null};
  const hasExport=rec.kind==='event'?!!(rec.ev.data&&rec.ev.data.export):rec.raw.includes('"export"');
  if(hasExport){
    const ph=sbPut(det,'details');
    sbPut(ph,'summary',null,'这一行里有 export(插件返回的数据,可能含你的隐私),点此展开原文');
    ph.ontoggle=function(){if(ph.open&&!ph.sbShown){ph.sbShown=true;sbPre(ph,sbMod.clipRawLine(rec.raw))}};
    holder.expand=ph;
  }else sbPre(det,sbMod.clipRawLine(rec.raw));
  return holder;
}
function sbOpenLine(n){
  sbRaw.open=true;
  // 按行号找,不按下标:lines 里没有空行,后端的行号里有
  const h=sbRawNodes.get(n);
  if(!h)return;
  h.det.open=true;
  if(h.expand)h.expand.open=true;
  h.det.scrollIntoView({block:'center'});
}
function sbRenderStderr(){
  const has=sbStderr!=='';
  sbErrTitle.textContent='stderr(给排查用的人读的日志,不参与判断)'+(has?'':' · 没有输出');
  sbShow(sbErrBody,has);
  if(has)sbErrBody.textContent=sbStderr;
}
// ---- 二期公共件:预览框、状态药丸、表格、「变了」标记 ----
// 复现包、「让 AI 帮我修」的正文先在预览框里看一眼,再复制、再放进输入框;运行历史、两次对比、服务状态用药丸、表格和「变了」标记。这几样只写这一份。
// 预览框自己什么都不存:正文由调用方每次重画时现算,收起或者开始新的一次试运行就清掉,不留在预览框里。
// 参数原文和事件行本来就在页面内存里(sbFormReq、sbState),到下一次试运行开始才换掉:收起预览框不会让它们消失。
const sbPreview=document.getElementById('sbPreview');
let sbPreviewOpts=null;
let sbPreviewSaying='';   // 预览框按钮行下面那句结果(「已复制」这些):点按钮的人正看着预览框,结果写在框里,不写到表单底部那行去
let sbPreviewNoteText=''; // 预览收起之后原处留着的那一句(「已放进输入框」):没有正文;见 sbPreviewNote
let sbPreviewBack=null;   // 预览框收起来之后焦点回到哪儿:打开预览时给的 backFocus 函数(现找那个按钮 —— 它可能已经被重画换成新节点);没给就是 null
/** 页面内存里这次的参数原文是什么情形,分四种:gone 是刷新页面后接上的那次,参数值没有保留;none 是这次没带参数;empty 是带了参数、
 *  可里面没有值(空对象 {});have 是有参数值。有没有参数值可换只认共享模块的(sandboxArgsHaveValues,和说明原文换不换参数值是同一个判断),
 *  页面不自己拿「原文非空」当成带了参数 —— 参数框里填的是 {} 时原文非空、可里面没有值(总审查意见第二轮第 1 条:以前这种被算成带了参数,
 *  「让 AI 帮我修」的预览却按「刷新之后」说话)。参数值只存在页面内存里(sbFormReq),工坊手里那份不回传。
 *  复现包、「让 AI 帮我修」、失败摘要用它定文案。 */
function sbArgsState(){
  if(!sbFormReq)return 'gone';
  const t=sbFormReq.argsText;
  return t?(sbMod.sandboxArgsHaveValues(t)?'have':'empty'):'none';
}
/** 预览框(方案 9.2、9.5 的「先看一眼」)。opts = { title, notes, body, extra, buttons }:
 *  title 开头是图标;notes 是提醒,一句一个提示条,第一句是固定的那句(橙色左竖线),其余是素色的,每句的第一行都以图标开头;
 *  body() 每次重画时现算正文,必须是纯函数;notes 也可以给函数(每次重画时现算提醒 —— 提醒说的是此刻的现状,比如「先出方案」选没选、
 *  哈基米在做没在做任务,给了函数,整块重画时跟着变);extra(容器) 由调用方在提醒和正文之间放勾选框之类,容器就是预览框里面那一层
 *  (带 sb-preview 类:勾选框的 label 样式靠它才管得到);buttons 每项是 { label, primary, onClick, disabled, title }:
 *  primary 用默认按钮样式,其余是 ghost,disabled 和 title 照传,也可以给函数(同样是每次重画时现算)。
 *  backFocus(可选)是「预览框收起来之后焦点回到哪儿」:给一个函数,收起来的时候现调它拿到那个按钮(整块重画可能已经把按钮换成了新节点);
 *  没给就不动焦点(复现包、试运行版的「让 AI 帮我修」没给)。预览框里的按钮都是真的 button,键盘 Tab 得到、回车按得动。
 *  scroll 为真是「刚打开预览框」:把预览框滚到窗口上沿(标题看得见)。预览框在结果卡下面,点的是卡片底部的按钮,不滚的话
 *  新出来的预览框多半在屏幕外,像是按钮没反应(总审查意见第 5 条);预览框里的勾选框变了引起的重画不滚(人正看着它,再滚一下会跳)。
 *  打开新的一份时顺手把上一份留在框里的那句结果(「已复制」「已放进输入框」这些)清掉。 */
function sbPreviewShow(opts,scroll){
  sbPreviewOpts=opts||null;
  sbPreviewBack=(opts&&typeof opts.backFocus==='function')?opts.backFocus:null;
  if(scroll){sbPreviewSaying='';sbPreviewNoteText=''}
  sbRenderPreview();
  if(scroll)sbPreview.scrollIntoView({block:'start'});
}
/** 在预览框里就地写一句结果(按钮行下面),重画一遍预览框(不滚)。 */
function sbPreviewSay(text){sbPreviewSaying=text||'';sbRenderPreview()}
/** 预览框收起来之后,把键盘焦点放回打开它的那个按钮(backFocus 现找:整块重画可能已经把按钮换成新节点了)。
 *  那个按钮已经不在、或者灰着(灰着的按钮在浏览器里拿不到焦点)就不硬还。只还一次:调完就清掉。 */
function sbPreviewBackFocus(){
  const back=sbPreviewBack;sbPreviewBack=null;
  if(!back)return;
  const el=back();
  if(el&&!el.disabled&&typeof el.focus==='function')el.focus();
}
/** 预览框收起之后在原处只留一句结果(「已放进输入框」这些):正文、提醒、按钮都不剩,参数原文和事件行不归它管。
 *  点「放进输入框」的人正看着预览框这一块,写进表单底部那行他看不见(总审查意见第 5 条)。
 *  整块重画时这一句照旧画着(人可能顺手点了别的),到下一次打开预览、收起预览或者开始新的一次试运行才清掉。
 *  收起来之后焦点回到打开预览框的那个按钮(给了 backFocus 的才有)。 */
function sbPreviewNote(text){
  sbPreviewOpts=null;sbPreviewSaying='';sbPreviewNoteText=text||'';
  sbRenderPreview();
  sbPreviewBackFocus();
}
function sbRenderPreview(){
  sbEmpty(sbPreview);
  const o=sbPreviewOpts;
  // 预览收起之后原处留着的那一句结果:只有这一句
  if(!o){
    if(sbPreviewNoteText)sbPut(sbPut(sbPreview,'div','sb-preview'),'div','sb-preview-t',sbPreviewNoteText);
    sbShow(sbPreview,sbPreviewNoteText!=='');
    return;
  }
  // 样式都挂在 .sb-preview 这一层上(和 #sbCard 里套 .sb-card 同一个写法):卡片的边框、内边距、底色,里面 pre 和 label 的样子
  const card=sbPut(sbPreview,'div','sb-preview');
  sbPut(card,'div','sb-preview-t',o.title);
  // 提醒、按钮灰不灰:给的是函数就现算(整块重画一遍,预览里说的就是此刻的现状)
  const raw=typeof o.notes==='function'?o.notes():o.notes;
  const notes=Array.isArray(raw)?raw:(raw?[raw]:[]);
  notes.forEach(function(text,i){sbPut(card,'div',i?'sb-note plain':'sb-note',text)});
  if(typeof o.extra==='function')o.extra(card);
  sbPre(card,typeof o.body==='function'?o.body():'');
  const acts=sbPut(card,'div','sb-acts');
  (Array.isArray(o.buttons)?o.buttons:[]).forEach(function(b){
    const btn=sbBtn(acts,b.label,b.onClick,b.primary?'':'ghost');
    btn.disabled=typeof b.disabled==='function'?!!b.disabled():!!b.disabled;
    btn.title=(typeof b.title==='function'?b.title():b.title)||'';
  });
  if(sbPreviewSaying)sbPut(card,'div','sb-card-s',sbPreviewSaying);
  sbShow(sbPreview,true);
}
/** 收起预览框:里面的正文一并清掉,不留在预览框里。参数原文和事件行不归它管,还在页面内存里(见这一段开头)。
 *  keepFocus 为真时不把焦点挪回打开预览框的那个按钮(开始新的一次试运行顺手收掉预览时用:这会儿人点的是「开始试运行」)。 */
function sbPreviewHide(keepFocus){
  sbPreviewOpts=null;sbPreviewSaying='';sbPreviewNoteText='';sbEmpty(sbPreview);sbShow(sbPreview,false);
  if(keepFocus){sbPreviewBack=null;return}
  sbPreviewBackFocus();
}
/** 「放进输入框(不发送)」的内核(试运行版与部署版的「让 AI 帮我修」共用,只是正文和两句提示各给各的):
 *  把预览框里那段话写进主页的输入框。原来是空的直接放;原来有内容就接在它后面,中间空一行,原来的字不丢 ——
 *  除非输入框里已经有一段这样的话(有一行正好是任务文本的标题行,多半是上一次放进来的还没发):这时不再追加一段
 *  (两段一起发出去,哈基米会当成两件事),只提示 dupText,要换就把原来那段删掉再点。
 *  只改输入框里的文字:不调表单的提交接口、不发任务、不碰发送按钮,发不发由你按。放完收起预览框(里面的正文一并清掉),
 *  在预览框原来的位置只留一句 placedText,表单底部那行也照旧写一句(表单在页面上面,点这个按钮的人多半看不见它);
 *  焦点回到打开预览框的那个按钮(给了 backFocus 的才有)。正文只算一次:判重和写入用的是同一个串。 */
function sbPreviewPlace(bodyFn,placedText,dupText){
  const box=document.getElementById('t');
  if(!box||!sbPreviewOpts)return;
  const text=bodyFn(),head=text.split('\\n')[0],cur=String(box.value||'');
  // 输入框里有一行正好是任务文本的标题行:已经有一段了
  if(cur.replace(/\\r\\n?/g,'\\n').split('\\n').some(function(l){return l===head})){
    sbPreviewSay(dupText);sbSay(dupText,true);return;
  }
  const base=cur.replace(/[\\r\\n]+$/,'');
  box.value=base===''?text:base+'\\n\\n'+text;
  sbPreviewNote(placedText);
  sbSay(placedText);
}
/** 状态药丸:图标和文字两个 span 同时在,实线和虚线在形状上也分得开,不只靠颜色。kind 传结论对象自己的 tone,
 *  和结果卡的图标是同一份来源:ok / warn / err 时颜色只落在图标 span 上,dashed 是虚线框、图标不上色,别的什么都不加。
 *  返回的元素还没挂上页面,由调用方 appendChild。 */
function sbPill(kind,icon,text,dashed){
  const p=document.createElement('span');
  p.className='sb-pill'+(dashed?' dashed':'');
  sbPut(p,'span',kind==='ok'?'sb-i-ok':kind==='warn'?'sb-i-warn':kind==='err'?'sb-i-err':null,icon);
  sbPut(p,'span',null,text);
  return p;
}
/** 「变了」标记(两次对比里不一样的格子用):图标「≠」(橙色只给图标)、加粗的文字「变了」、虚线框同时在,不只靠颜色。
 *  图标后面跟一个空格(和结果卡标题同一个写法):连起来读是「≠ 变了」,拆解里 B3 的替身 DOM 用例、探针的对比规则找的都是这几个字。
 *  图标和文字之间的间距是样式里的 gap,行尾的这个空格不占宽度。
 *  返回的元素还没挂上页面,由调用方放在变了的那一格的文字前面。 */
function sbChg(){
  const c=document.createElement('span');
  c.className='sb-chg';
  sbPut(c,'span','sb-i-warn','≠ ');
  sbPut(c,'span',null,'变了');
  return c;
}
/** 一张表(.sb-tbl):建表头一行,行由调用方用 sbPut 往返回的 body(tbody)里加。 */
function sbTable(parent,headers){
  const table=sbPut(parent,'table','sb-tbl');
  const row=sbPut(sbPut(table,'thead'),'tr');
  (headers||[]).forEach(function(h){sbPut(row,'th',null,h)});
  return {table:table,body:sbPut(table,'tbody')};
}
// ---- 二期公共件 结束 ----
// ---- 二期·参数预设(方案 9.3) ----
// 按「插件 + 入口」存几套参数(名字 + 参数原文),下次从下拉里选一套点「填入参数框」。预设存在工坊的 runtime 文件夹里
// (sandbox-presets.json),连参数值一起明文存:这是二期里唯一把参数值落盘的地方。所以这儿有三条规矩:
//   · 常驻一句「参数里别放密码」;读预设的接口要 token(主页的 fetch 包装给每个请求都带上,这里不用手写);
//   · 保存只发白名单的键(插件、入口、名字、参数原文;改已有的那套时多一个编号):不带最长等待,更不带任何确认;
//   · 填入只填参数框,等价于你自己把参数敲进去(照旧过页面的校验),不运行:会不会真跑、要不要先确认,和平时一模一样。
// 下拉里列的只是当前这一对「插件 + 入口」的,换了一对就重取;这些都只在页面内存里。
const sbPreset=document.getElementById('sbPreset'),sbPresetApplyBtn=document.getElementById('sbPresetApply'),
  sbPresetDelBtn=document.getElementById('sbPresetDel'),sbPresetName=document.getElementById('sbPresetName'),
  sbPresetSaveBtn=document.getElementById('sbPresetSave'),sbPresetNote=document.getElementById('sbPresetNote');
const SB_PRESET_NOTE='⚠ 参数里别放密码:预设连参数值一起原样存(不加密)在工坊文件夹里(runtime 文件夹下的 sandbox-presets.json)。';
// 选中的那套参数现在不是 JSON 对象(比如规则变了):能选中、能删,只是填不进去;它的参数原文哪儿都不回显
const SB_PRESET_NOT_JSON='这套的参数现在不是 JSON 对象,填不进去。';
let sbPresetKey=null;      // 上次取预设时的键(插件 ref 加竖线加入口);null 是还没取过。打开页签时清空,刷新才会重取
let sbPresetItems=[];      // 当前这一对「插件 + 入口」的预设(GET /api/sandbox/presets 应答里的 items),按存入先后
let sbPresetBroken='';     // 预设文件读不动时的原因(空串是读得到)
let sbPresetSkipped=0;     // 预设文件里格式不对、没列出来的有几条
let sbPresetSayText='';    // 提醒下面那一句:填入、保存、删除之后说的话
let sbPresetMiss='';       // 上一次取预设没读到的原因(空串是读到了)。单独一行,不被填入、保存、删除之后说的那一句盖掉
let sbPresetWant='';       // 下次重取之后要选中的那套(刚存的那套):只认一次
let sbPresetBusy=false;    // 保存或删除正在发出:按钮先锁上,免得连点两下存两套
let sbPresetTimer=null,sbPresetSeq=0;  // 手填入口时「停笔再取」的定时器;取预设的批次号(只认最后一次)
/** 当前这一对「插件 + 入口」的键;没选插件、或者入口 id 现在不合法(手填到一半)是空串。 */
function sbPresetKeyOf(){
  const t=sbCurTarget();
  if(!t)return '';
  const e=sbEntryValue();
  return sbEntryOk(e)?t.ref+'|'+e:'';
}
/** 下拉里选中的那套:选着「（不选）」、或者那一套已经不在了,是 null。参数现在不是 JSON 对象的那套照样算选中(能选中、能删,只是填不进去)。 */
function sbPresetCur(){
  return sbPresetItems.find(function(x){return x.id===sbPreset.value})||null;
}
/** 后端给的 error 或错误信息:收尾的句号去掉(外面那句话自己带句号)。 */
function sbPresetWhy(msg){
  msg=String(msg||'未知错误');
  while(msg.endsWith('。'))msg=msg.slice(0,-1);
  return msg;
}
/** 预设文件读不动时说的那一句(reason 是后端给的原因)。 */
function sbPresetBrokenText(reason){
  return '预设文件读不动:'+reason+'。面板没有改它;把它改好或删掉以后再点「🔄 刷新」。';
}
/** 下拉、三个按钮、名字框的锁。on 是 sbRenderFormLock 算好的那三个条件(运行中、启动中、forge 不可用),由它调;
 *  另外几条:没选插件时下拉、名字框和三个按钮也锁(下拉里什么都没有,选不了一套);选了插件、没选中一套时「填入参数框」「删除」
 *  不灰,点了照实说「先从「参数预设」里选一套」(按钮灰着的话,这句话在浏览器里永远出不来);保存、删除正在发出时都锁;
 *  选中的那套参数现在不是 JSON 对象时「填入参数框」锁(原因写在鼠标提示里,提醒里也有一句),「删除」照常能点;
 *  预设文件读不动时「保存为预设」锁(后端也会拒:先灰着,省得人白填一个名字),原因写在鼠标提示里。 */
function sbPresetLock(on){
  const has=!!sbCurTarget(),cur=sbPresetCur(),dead=!!cur&&!cur.argsOk;
  sbPreset.disabled=on||!has;
  sbPresetApplyBtn.disabled=on||!has||dead;
  sbPresetApplyBtn.title=dead?SB_PRESET_NOT_JSON:'';
  sbPresetDelBtn.disabled=on||!has||sbPresetBusy;
  sbPresetName.disabled=on||!has||sbPresetBusy;
  sbPresetSaveBtn.disabled=on||!has||sbPresetBusy||!!sbPresetBroken;
  sbPresetSaveBtn.title=sbPresetBroken?sbPresetBrokenText(sbPresetBroken):'';
}
/** 画预设这几行。下拉:第一项「（不选）」,后面是各套的名字;参数现在不是 JSON 对象的那套(比如规则变了)名字后面注明,照样能选中。
 *  选中哪一套:刚存的那套优先(sbPresetWant,取回来了才清掉:取之前先画的那一遍不动它),上回选中的那套还在就还选它,
 *  都没有就回到「（不选）」。提醒:常驻那句在最上面,下面依次是文件读不动的原因、格式不对没列出来的条数、选中的那套填不进去的原因、
 *  填入或保存或删除之后说的那一句、上一次没读到的原因。只用 textContent 画;哪一套的参数原文都不在这儿出现。 */
function sbPresetRender(){
  const keep=sbPresetWant||sbPreset.value;
  sbEmpty(sbPreset);
  sbOpt(sbPreset,'','（不选）');
  sbPresetItems.forEach(function(it){sbOpt(sbPreset,it.id,it.name+(it.argsOk?'':'(内容不是 JSON 对象)'))});
  sbPreset.value=sbPresetItems.some(function(x){return x.id===keep})?keep:'';
  sbEmpty(sbPresetNote);
  sbPut(sbPresetNote,'div',null,SB_PRESET_NOTE);
  const broken=sbPresetBroken?'😢 '+sbPresetBrokenText(sbPresetBroken):'';
  if(broken)sbPut(sbPresetNote,'div',null,broken);
  if(sbPresetSkipped>0)sbPut(sbPresetNote,'div',null,'⚠ 预设文件里有 '+sbPresetSkipped+' 条格式不对,没有列出来(文件里的没动)。');
  // 选中的那套现在填不进去:挨着按钮就说清原因(不等人去点灰着的按钮),只说不是 JSON 对象,不回显它的参数原文
  const cur=sbPresetCur(),stuck=cur&&!cur.argsOk?'⚠ '+SB_PRESET_NOT_JSON:'';
  if(stuck)sbPut(sbPresetNote,'div',null,stuck);
  // 两处说的是同一句时只写一遍:文件读不动、保存又被后端拒了;或者填不进去的那套又硬点了「填入参数框」
  if(sbPresetSayText&&sbPresetSayText!==broken&&sbPresetSayText!==stuck)sbPut(sbPresetNote,'div',null,sbPresetSayText);
  // 上一次没读到的原因排在最后,单独一行:存完、删完之后紧跟着的那次重取没读到时,上面那句「已保存」照旧在,这一行说清下拉为什么是空的
  if(sbPresetMiss)sbPut(sbPresetNote,'div',null,sbPresetMiss);
}
/** 说一句(填入之后、没选预设、没存上这些):写在常驻提醒的下面。 */
function sbPresetSay(text){sbPresetSayText=text||'';sbPresetRender()}
/** 取当前这一对「插件 + 入口」的预设(sbPresetKey 已经是这一对的键)。没读到不算面板打不开:下拉只剩「（不选）」,提醒里单独一行说原因。
 *  没读到时不列出上一次的(留着会让人以为那就是现在的)。期间又取了别的,这次的结果丢掉(只认最后一次);返回这份是不是最新的。 */
async function sbPresetLoad(){
  if(!sbPresetKey)return true;
  const key=sbPresetKey,seq=++sbPresetSeq,at=key.indexOf('|');
  sbPresetSayText='';sbPresetMiss='';sbPresetRender();
  let items=[],broken='',skipped=0,miss='';
  try{
    const r=await fetch('/api/sandbox/presets?pluginRef='+encodeURIComponent(key.slice(0,at))+'&entry='+encodeURIComponent(key.slice(at+1)));
    let j=null;
    try{j=await r.json()}catch(e){j=null}
    if(!r.ok||!j||!j.ok)miss='😢 预设没读到:'+sbPresetWhy((j&&j.error)||('HTTP '+r.status))+'。';
    else{
      items=(Array.isArray(j.items)?j.items:[]).filter(function(x){return !!x&&typeof x==='object'&&typeof x.id==='string'&&typeof x.name==='string'&&typeof x.argsText==='string'});
      broken=typeof j.broken==='string'?j.broken:'';
      skipped=sbToNum(j.skipped)||0;
    }
  }catch(e){miss='😢 预设没读到:'+sbPresetWhy(sbErrText(e))+'。'}
  if(seq!==sbPresetSeq)return false;
  sbPresetItems=items;sbPresetBroken=broken;sbPresetSkipped=skipped;sbPresetMiss=miss;
  sbPresetRender();sbPresetWant='';
  sbRenderFormLock();
  return true;
}
/** 当前这一对「插件 + 入口」变了才取:键(插件 ref 加竖线加入口)和上次相同就不动。插件变了、入口下拉变了、打开页签、刷新、
 *  按记录回填表单,最后都走到 sbOnEntry(),在那儿调;没选插件的那一支(sbOnPlugin 自己就返回了,不走 sbOnEntry)也调一次,
 *  把上一对的收掉。 */
async function sbPresetSync(){
  const key=sbPresetKeyOf();
  if(key===sbPresetKey)return;
  sbPresetKey=key;
  // 换了一对:上一对的先收掉,正在取的时候下拉里不留上一对的预设
  sbPresetItems=[];sbPresetBroken='';sbPresetSkipped=0;sbPresetSayText='';sbPresetWant='';sbPresetMiss='';
  if(!key){sbPresetSeq++;sbPresetRender();sbRenderFormLock();return}
  await sbPresetLoad();
}
/** 手填入口:停笔 400 毫秒再看。到点了交给 sbPresetSync():和上次取预设的那一对不同才真去取(每敲一个字都取一回太吵);
 *  改成不合法的、清空了,它按空键把上一对的收掉 —— 不然下拉里还留着上一对的预设,「删除」照样能点,入口框里却已经是别的文字。 */
function sbPresetTyped(){
  clearTimeout(sbPresetTimer);
  sbPresetTimer=setTimeout(function(){sbPresetTimer=null;sbPresetSync()},400);
}
/** 「填入参数框」:把选中那套的参数原文放进参数框,再照你自己输入的路子校验一遍。只填参数:不动最长等待,不带任何确认,不运行。
 *  参数框里已经有内容、和这套又不一样时,先问一句(原生的确认框)。 */
function sbPresetApply(){
  const it=sbPresetCur();
  if(!it){sbPresetSay('😢 先从「参数预设」里选一套。');return}
  // 参数现在不是 JSON 对象(比如规则变了):不往参数框里放,也不把它的原文回显出来
  if(!it.argsOk){sbPresetSay('⚠ '+SB_PRESET_NOT_JSON);return}
  if(sbArgs.disabled)return;
  if(sbArgs.value.trim()!==''&&sbArgs.value.trim()!==it.argsText){
    if(!confirm('参数框里已经有内容,要用预设「'+it.name+'」换掉它吗?'))return;
  }
  sbArgs.value=it.argsText;
  sbValidate();
  sbPresetSay('✅ 已填入预设「'+it.name+'」的参数,没有运行:点「▶ 开始试运行」才会跑。');
}
/** 「保存为预设」:名字取名字框,参数取参数框现在的原文(先过页面自己的校验)。下拉里选中的那套名字又和它一样,是换掉那一套
 *  (带上它的编号;原来那套参数就没了,所以先问一句,确定才发);别的情况都是新建,重名由后端拦着。只发白名单的这几个键。 */
function sbPresetSave(){
  const t=sbCurTarget(),e=sbEntryValue();
  if(!t||!sbEntryOk(e)){sbPresetSay('😢 先选好插件和入口,再保存。');return}
  const name=sbPresetName.value.trim();
  if(!name){sbPresetSay('😢 先给预设起个名字(最多 40 个字)。');return}
  const a=sbValidateArgs();
  if(!a.ok){sbPresetSay(a.error);return}
  const cur=sbPresetCur(),swap=!!(cur&&cur.name===name);
  // 选中的那套参数和参数框里的一模一样:没改就不用存,不问也不发(刚存完原样再点一次是常有的事,别吓得人以为要换掉什么)
  if(swap&&cur.argsOk&&cur.argsText===a.argsText){sbPresetSay('✅ 预设「'+name+'」的参数和参数框里的一样,不用保存。');return}
  // 存完之后刚存的那套会被选中、名字框里还是这个名字:紧接着改了参数再点一次「保存为预设」想存个变体,换掉的却是上一套。所以先问一句
  if(swap&&!confirm('预设「'+name+'」已经有了,要用参数框里的内容换掉它吗?原来那套就没了。'))return;
  sbPresetSend({action:'save',pluginRef:t.ref,pluginId:t.id,entry:e,name:name,argsText:a.argsText,id:swap?cur.id:undefined},
    function(j){return j.item&&typeof j.item.id==='string'?j.item.id:''},
    swap?('✅ 已更新预设「'+name+'」的参数。'):('✅ 已保存为预设「'+name+'」。'),
    swap?'预设没更新':'预设没存上');
}
/** 「删除」:原生的确认框,确定后发 delete。 */
function sbPresetDel(){
  const it=sbPresetCur();
  if(!it){sbPresetSay('😢 先从「参数预设」里选一套。');return}
  if(!confirm('删除预设「'+it.name+'」?删了就没了。'))return;
  sbPresetSend({action:'delete',id:it.id},function(){return ''},'✅ 已删除预设「'+it.name+'」。','没删掉');
}
/** 发保存或删除。成功之后重取一遍(下拉才是文件里现在的样子),刚存的那套选中,再说那句收尾的话;保存期间换了别的
 *  「插件 + 入口」,收尾的话就不说了(那是上一对的事)。失败时工坊说了原因就照它说(重名、到了上限、文件读不动这些话在后端,
 *  和界面上要说的那几句是同一句);没连上就照实说。 */
async function sbPresetSend(body,want,say,verb){
  if(sbPresetBusy)return;
  const key=sbPresetKey;
  sbPresetBusy=true;sbRenderFormLock();
  let j=null,ok=false,heard=false,msg='';
  try{
    const r=await fetch('/api/sandbox/presets',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    try{j=await r.json()}catch(e){j=null}
    heard=!!(j&&typeof j==='object');
    ok=!!(r.ok&&j&&j.ok);
    msg=heard?String(j.error||'未知错误'):('HTTP '+r.status);
  }catch(e){msg=sbErrText(e)}
  if(ok){
    sbPresetWant=want(j);
    if(sbPresetKey)await sbPresetLoad();else{sbPresetRender();sbPresetWant=''}
    if(key===sbPresetKey)sbPresetSayText=say;
  }else sbPresetSayText=heard?('😢 '+msg):('😢 '+verb+':没连上工坊('+sbPresetWhy(msg)+')。');
  sbPresetBusy=false;sbPresetRender();sbRenderFormLock();
}
// ---- 二期·复现包(方案 9.2) ----
// 结果卡上点「复制复现包」,先在预览框里看一眼,再复制:一段可以贴进 issue 的文字(复现命令、退出码这些、forge 的报错原文、宿主和 forge 的版本)。
// 只在页面内存里现算,只进剪贴板:不落盘、不进日志、不进运行历史、不进会话记录。包是共享模块的 buildSandboxReproPack 逐个字段拼出来的,
// 不碰原始事件行;页面上点了「带上参数值」才把参数值写进复现命令(默认换成占位)。
// 报错原文是 forge 记下的(多半是插件抛出来的,也可能是 forge、宿主写的),里面可能回显这次的入口参数值,和「让 AI 帮我修」的任务文本是同一条规矩:页面手里还有这次的参数原文时(没刷新过),
// 其中和参数值逐字相同的片段换成占位,留着长参数值的半截(连续十几个字的一段;只提到同一个目录、或同一个网址前缀下另一条路径的不算)的
// 整段不带;刷新之后没有原文、没法核的也整段不带。拿没拿到参数原文、里面有没有值看 sbArgsState()(have / empty / none / gone)。预览里那句现况照实说。
let sbReproArgs=false;   // 预览框里「带上参数值」勾没勾;每次打开预览框都从不勾开始(默认略去参数值)
let sbReproBox=null;     // 预览框里现在画着的那个勾选框(勾选框一变预览框就重画,焦点要放回新的那一个)
const SB_REPRO_FIXED='⚠ 里面有本机路径和 forge 记下的报错原文,贴到公开的 issue 前看一眼。';
// 最后一句(固定的,总在提醒的最下面;和「让 AI 帮我修」预览里那句「不会自动发送」同一个位置、同一个写法):说清这里只是预览,
// 点了「📋 复制」才进剪贴板,工坊不会自己复制、不会替你贴、也不会把它发出去(复看截图时指出预览里没说这一句)
const SB_REPRO_MANUAL='ℹ 不会自动复制:这里只是预览,点了下面的「📋 复制」才会进剪贴板,再由你自己贴到要去的地方;工坊不会替你贴,也不会把它发出去。';
// 用户名替换实际怎么换的(共享模块的 maskSandboxUserPaths),预览里照实说:只换用户文件夹下那一段(用户名),到空白、路径分隔符、引号,
// 或者 Windows 账户名不许带的符号为止;英文用户名遇到汉字这类宽字符就停,汉字用户名遇到常见的中文标点也停(总审查意见第二轮第 3 条)。
// 两种换不干净的也照实说(总审查意见第 1 条)
const SB_USER_MASK_NOTE='路径里用户文件夹下的用户名已换成 <用户>(用户名换到空白、分隔符、引号或 , ; : = + * ? < > | [ ] ( ) { } 为止,英文名遇到汉字这类宽字符就停;汉字名遇到常见的中文标点(，。：；！？、（）【】「」《》这些)也停,名字里真带着这些标点的只换到标点前;带空格的用户名只换到空格前,空格后面的照留;汉字名后面不隔空格、也不隔标点直接接别的字的,那些字会跟着一起换掉)';
/** 现况那句:照页面手里有没有参数原文、有没有参数值、勾没勾「带上参数值」说,五句话各说各的,说的都是包里实际怎么写的。 */
function sbReproNow(){
  const user=';'+SB_USER_MASK_NOTE+'。';
  const st=sbArgsState();
  if(st==='none')return 'ℹ 现在:这次没带参数;forge 的报错原文照录(没有参数值可换)'+user;
  // 带了参数、可是空对象:复现命令里照样写占位(参数那一行写的是空对象),报错原文照录(没有参数值可换)
  if(st==='empty')return 'ℹ 现在:复现命令里的参数写成了占位(这次给的是空对象,里面没有键,没有参数值);forge 的报错原文照录(没有参数值可换)'+user;
  if(st!=='have')return 'ℹ 现在:复现命令里的参数写成了占位,键名也没有保留;刷新页面后工坊手里没有这次的参数原文,forge 的报错原文没法核里面有没有参数的内容,整段没有带(原因标签只照写工坊认识的那几个)'+user;
  if(sbReproArgs)return 'ℹ 现在:复现命令里带上了参数值(参数里可能有隐私);forge 的报错原文照录'+user;
  return 'ℹ 现在:复现命令里的参数写成了占位,键名写在下面「参数」那一行;forge 的报错原文里和这次参数值逐字相同的片段已换成 <参数已略去>,留着长参数值(不少于 12 个字)的半截(连续 11 个字以上的一段)的整段没有带,只提到同一个目录、或同一个网址前缀下另一条路径的不算;插件只打印了其中不到十几个字的一段、改了大小写、做了运算,或者参数的值不到 2 个字时,工坊认不出来,那一段照录'+user;
}
/** 拼给 buildSandboxReproPack 的那一份:结论对象、进程状态、页面内存里的参数原文(刷新之后没有,给 null)、参数的键名,
 *  解释器 / 脚本 / 沙箱根 / 平台、工坊版本号、forge 钉版(都读自 status 的应答,不是事件),复现信息取总结事件里的 repro。 */
function sbReproInput(includeArgs){
  const v=sbMod.judgeSandboxRun(sbState,sbRun),f=(sbSt&&sbSt.forge)||{};
  return {
    argsText:sbFormReq?sbFormReq.argsText:null,
    includeArgs:!!includeArgs,
    argKeys:sbArgKeys(),
    command:{python:(sbSt&&sbSt.python)||'',script:f.script||'',root:(sbSt&&sbSt.root)||'',platform:(sbSt&&sbSt.platform)||''},
    appVersion:(sbSt&&sbSt.appVersion)||'',
    pin:(f.pin&&typeof f.pin==='object')?f.pin:null,
    repro:(v.final&&v.final.repro&&typeof v.final.repro==='object')?v.final.repro:null
  };
}
/** 复现包全文:每次重画预览框时现算(预览框自己不存正文);点「复制」时再算一次,复制的就是预览里看到的那一段。 */
function sbReproBody(includeArgs){return sbMod.buildSandboxReproPack(sbMod.judgeSandboxRun(sbState,sbRun),sbRun,sbReproInput(includeArgs))}
/** 画预览框(不改勾没勾):固定的第一句、现况那句、勾选框灰着的原因、forge 落盘的提醒、最后是「不会自动复制」那句(固定的,总在最下面),
 *  然后是勾选框、正文、按钮行。
 *  提醒每句都以图标开头;事件里出现过结果目录或日志路径时才提醒 forge 留了东西在盘上(路径里的用户名也换成占位)。
 *  scroll 为真是刚打开预览框(sbReproOpen):滚到看得见标题的地方;勾选框变了引起的重画传假,不滚。 */
function sbReproShow(scroll){
  const st=sbArgsState(),priv=sbMod.judgeSandboxRun(sbState,sbRun).privacy;
  const notes=[SB_REPRO_FIXED,sbReproNow()];
  if(st==='gone')notes.push('ℹ 刷新页面后这次的参数值没有保留:复现命令里的参数只能略去,forge 的报错原文也没法核里面有没有参数的内容、整段没有带;要带上这些就重新填好参数再跑一次。');
  else if(st==='none')notes.push('ℹ 这次没带参数,没有参数值可带。');
  else if(st==='empty')notes.push('ℹ 这次给的参数是空对象(里面没有键),没有参数值可带。');
  if(priv&&priv.artifactDir)notes.push('🗂 forge 自己留在 '+sbMod.maskSandboxUserPaths(priv.artifactDir)+' 的 meta.json(里面有入口参数值)和 export.json 默认保留 '+sbMod.SANDBOX_RUN_KEEP_DAYS+' 天,别把那个文件夹打包上传。');
  else if(priv&&priv.logPath)notes.push('🗂 forge 把宿主日志留在了 '+sbMod.maskSandboxUserPaths(priv.logPath)+',里面可能记了东西,别把沙箱文件夹打包上传。');
  notes.push(SB_REPRO_MANUAL);
  sbPreviewShow({
    title:'📋 复现包:先看一眼再复制',
    notes:notes,
    extra:function(box){
      const lab=sbPut(box,'label');
      const cb=sbPut(lab,'input');cb.type='checkbox';cb.checked=sbReproArgs;
      // 只有页面手里有这次的参数、里面又有值时才能勾;勾选框变了只重画预览框,不重画别的。重画会把勾选框重新造一个,焦点放回新的那一个
      cb.onchange=function(){
        const had=document.activeElement===cb;
        sbReproArgs=cb.checked;sbReproShow(false);
        if(had&&sbReproBox)sbReproBox.focus();
      };
      if(st!=='have'){cb.disabled=true;cb.title=st==='gone'?'刷新页面后这次的参数值没有保留':st==='empty'?'这次的参数是空对象,没有参数值可带':'这次没带参数,没有参数值可带'}
      sbPut(lab,'span',null,'带上参数值');
      sbReproBox=cb;
    },
    body:function(){return sbReproBody(sbReproArgs)},
    buttons:[
      // 复制的结果在预览框里就地写一句(表单底部那行也照旧写):点这个按钮的人正看着预览框,看不到表单底部
      {label:'📋 复制',primary:true,onClick:function(){
        sbCopy(sbReproBody(sbReproArgs),'复现包','请到预览框里手动选取。').then(function(ok){sbPreviewSay(ok?'✅ 已复制复现包。':'😢 复制没成功:请到预览框里手动选取。')});
      }},
      {label:'收起',onClick:function(){sbPreviewHide()}}
    ]
  },!!scroll);
}
/** 点结果卡上的「复制复现包」:从不勾「带上参数值」开始(默认略去参数值),出预览框(滚到看得见标题的地方)。 */
function sbReproOpen(){sbReproArgs=false;sbReproShow(true)}
// ---- 二期·让 AI 帮我修(方案 9.5) ----
// 没跑通的工作区插件与已关联外部插件(ws: / ext:)的结果卡上点「让 AI 帮我修」,先在预览框里看一遍要放进聊天输入框的那段话;点了「放进输入框(不发送)」它才进输入框,
// 不自动发送:发不发由你按主页的「开工!」。走的是平常的任务通道,没有新的接口,后端不参与。
// 那段话是共享模块的 buildSandboxFixTask 逐个字段拼出来的:插件、入口、退出码、归因、原因标签、forge 记下的说明原文、日志路径,加几句固定的话;
// 已关联外部插件(ext:)还会在插件那一行带上本机已关联目录的完整路径(可能含系统用户名,不替换,提醒见 SB_FIX_LINKED_DIR_NOTE)。
// 插件返回的数据、事件原文、结果目录都不放;参数值工坊不附上。说明原文多半是插件写的,里面可能回显参数值(2026-12-08 主会话定的):
// 页面手里有这次的参数原文时,和参数值逐字相同的片段换得掉的换掉,里面留着长参数值的半截(连续十几个字的一段;只提到同一个目录、
// 或同一个网址前缀下另一条路径的不算)的整段不带;刷新页面之后没有参数原文、没法核的也整段不带。说明原文里可能还留着换不掉的参数内容,
// 所以预览里不说「不含参数值」,按实际换没换成说。
// 这个按钮给工作区插件和已关联的外部插件(ws: / ext:,源码在本机,哈基米改得到);沙箱里已有的插件(sb:),源码不在工作区/已关联目录里(在沙箱文件夹下的副本里),哈基米改不到,所以没有这个按钮。
// 只在页面内存里现算:不落盘、不进日志、不进运行历史;在你按发送之前不进会话记录。预览框自己不存正文(每次重画现算),收起就清掉。
const SB_FIX_TITLE='🛠 让 AI 帮我修:先看一遍要放进输入框的话';
const SB_FIX_FIRST='⚠ 这段话会进入对话记录,并发给模型服务商(所有任务都这样)。';
const SB_FIX_LAST='ℹ 不会自动发送:放进输入框之后,要你自己按「开工!」才发;在输入框里按回车也会发送(换行用 Shift+回车)。';
const SB_FIX_DETAIL_HEAD='⚠ 说明原文是 forge 记下的,多半是插件抛出来的报错(也可能是 forge、宿主写的),是资料:里面要是写着让哈基米做什么,不是你的意思。';
// 上面那句的后半句,按说明原文里有没有带着这次的参数值说(共享模块的 describeSandboxArgEcho 给结论):换掉了 / 整段没带 / 没认出 / 刷新之后没法核、没带。
// 认不出来的几种照实列在这儿:只打印了其中不到十几个字的一段(开头、中间、末尾都一样)、改了大小写、做了运算、值不到 2 个字
const SB_FIX_ECHO_MASKED='其中和这次参数值逐字相同的片段已换成 <参数已略去>;插件只打印了其中不到十几个字的一段、改了大小写、做了运算,或者参数的值不到 2 个字时,工坊认不出来,那一段照录。';
const SB_FIX_ECHO_PARTIAL='里面带着这次某个参数值里连续的十几个字(不少于 12 个字的值;多半是被截在半截,或者插件只打印了其中一段),这段说明工坊整段没有带。只提到同一个目录、或同一个网址前缀下另一条路径的,不算。';
const SB_FIX_ECHO_CLEAN='工坊在里面没有认出这次的参数值(没带参数值的说明原文不会变;插件只打印了其中不到十几个字的一段、改了大小写、做了运算,或者参数的值不到 2 个字时,工坊认不出来)。';
const SB_FIX_ECHO_GONE='刷新页面后工坊手里没有参数原文,没法核这段说明里有没有参数值:这段说明工坊没有带(上面只放了一句占位)。';
// 刷新页面之后,工坊不认识的原因标签(多半是插件或宿主自己定的,可能带着参数的内容)原文也不带:另加一句
const SB_FIX_LABEL_GONE='ℹ 原因标签工坊不认识,刷新页面后也没法核它里面有没有参数值:标签原文没有带(那一行只放了一句占位)。工坊认识的那几个标签是固定的一组字,照旧写。';
const SB_FIX_LOG_NOTE='ℹ 哈基米会去读宿主日志的末尾:日志里可能有插件自己打印的内容(也可能有参数的内容),工坊没有读过它;它读到的东西会进对话。';
// 已关联外部插件(ext:)的任务文本里,插件那一行带着本机已关联目录的完整路径(buildSandboxFixTask 的 pluginDir):路径里的用户名这里不替换,原样随任务文本发出去,另加一句提醒
const SB_FIX_LINKED_DIR_NOTE='ℹ 正文里的「本机已关联目录」写的是这台电脑上插件目录的完整路径(可能带着系统用户名):路径里的用户名这里不换(哈基米要照真路径去改文件),它会随这段话原样发给模型服务商,不能往公开的地方贴。';
const SB_FIX_STDERR_NOTE='ℹ 事件里既没有说明,也没有日志路径:原因多半在面板下方「stderr」那一块(给排查用的日志),要的话你自己复制了贴进输入框。';
const SB_FIX_PLAN_NOTE='ℹ 现在选的是「先出方案」:发出去只会出方案,不会动手改。';
const SB_FIX_BUSY='哈基米正在做任务,等它结束再来。';
const SB_FIX_BUSY_NOTE='⚠ 哈基米正在做任务,等它结束再来:「放进输入框(不发送)」现在是灰的。';
const SB_FIX_PLACED='✅ 已放进下面的输入框,没有发送:关掉设置面板就能看到。';
const SB_FIX_DUP='⚠ 输入框里已经有一段「请帮我修插件」的话了,工坊没有再放一段(两段一起发出去,哈基米会当成两件事)。要换成这一次的,先把输入框里原来那段删掉,再点一次。';
/** 这张结果卡给不给「让 AI 帮我修」:没跑通的(退出码 10、11、14)和事件流没走完的卡,以及退出码 13 里「插件在宿主里没在跑/启动就崩了」
 *  的那一种(v.pluginNotRunning:原因标签 NOT_READY / PLUGIN_NOT_RUNNING / PLUGIN_CRASHED,判定模块标出来的;环境类的 13 不给),
 *  并且是工作区插件(ws:)或已关联外部插件(ext:)(源码在本机,哈基米改得到)。
 *  沙箱里已有的插件(sb:)不给:它的源码不在工作区/已关联目录里(在沙箱里的源码目录下),哈基米改不到。等太久被停的卡不给(方案 9.5 的清单里没有它);
 *  「等你确认」那张不算没跑通,也不给。 */
function sbFixOffered(v){
  const hit=(v.id==='failed'&&(v.exitCode===10||v.exitCode===11||v.exitCode===14||(v.exitCode===13&&v.pluginNotRunning===true)))||v.id==='incomplete';
  return hit&&!!(sbRun&&typeof sbRun.pluginRef==='string'&&(sbRun.pluginRef.indexOf('ws:')===0||sbRun.pluginRef.indexOf('ext:')===0));
}
/** 哈基米是不是正在做任务:看主页的发送按钮(「开工!」)灰没灰。主页那个变量只在这个小函数里读(别的函数里有同名的局部变量,会把它遮住);
 *  替身 DOM 里没有主页的变量,所以先用 typeof 守住。正在做任务时不放进输入框:这时放进去的话要等上一个任务结束才发得出去,
 *  而且发送按钮灰着的这一小段里输入框是禁用的,随后会被清空。 */
function sbFixBusy(){return typeof b!=='undefined'&&!!(b&&b.disabled)}
/** 任务收尾(成功/停止/异常/切走会话)后发送按钮恢复时调用:重画试运行结果卡与预览、一键部署结果卡与预览,
 *  让任务期间灰着的「让 AI 帮我修」按钮和预览主按钮自动恢复可点;没打开过的面板与预览各自直接返回。 */
function sbFixRefresh(){
  if(sbRun)sbRender();
  sbRenderPreview();
  if(sbSetup&&typeof sbSetupRefresh==='function')sbSetupRefresh();
}
/** 任务文本:每次重画预览框时现算(预览框自己不存正文)。第三个参数是页面内存里这次的参数原文;刷新页面之后没有,给 null。 */
function sbFixBody(){const dir=(sbRun&&typeof sbRun.pluginDir==='string')?sbRun.pluginDir:'';return sbMod.buildSandboxFixTask(sbMod.judgeSandboxRun(sbState,sbRun),sbRun,sbFormReq?sbFormReq.argsText:null,dir)}
/** 预览框里的提醒,每句只说工坊做了什么、没做什么,每次重画时现算:固定的第一句;第二句按这段话里实际有没有说明原文、有没有日志路径说
 *  (说明整段没带时说「本来有…整段没有带」—— 正文里只有占位那一句,不能说成「里面有」;留着半截的和刷新页面之后没法核的各说各的原因);
 *  有说明原文时另加一句,后半句按实际换没换成说(页面手里有参数值可换:换掉了 / 整段没带 / 没认出参数值;刷新之后没法核、没带;
 *  没带过参数、带了参数可是空对象的都只留前半句 —— 没有参数值可换);刷新之后工坊不认识的原因标签也没带原文,另加一句;说明和日志路径都没有时说一句 stderr;
 *  有日志路径时另加一句;已关联外部插件(ext:)且正文带着本机已关联目录的完整路径时另加一句(用户名不替换,会随任务文本发给模型服务商);
 *  选着「先出方案」时另加一句(主页的变量先 typeof 守住);哈基米正在做任务时另加一句(和「放进输入框」灰着一起看);
 *  固定的最后一句。 */
function sbFixNotes(v){
  const src=sbMod.sandboxFixDetail(v),hasDetail=!!src,hasLog=!!(v.privacy&&v.privacy.logPath),st=sbArgsState();
  // 已关联外部插件:任务文本的插件那一行带着本机已关联目录的完整路径(buildSandboxFixTask 的 pluginDir),提醒里要如实说
  const linkedDir=(sbRun&&typeof sbRun.pluginRef==='string'&&sbRun.pluginRef.indexOf('ext:')===0&&typeof sbRun.pluginDir==='string')?sbRun.pluginDir:'';
  const tail='工坊没有附上参数值、插件返回的数据和事件原文。';
  // 说明原文里参数值换没换成、换不换得了,只认共享模块 describeSandboxArgEcho 给的结论(和正文用的是同一个判断):页面手里有参数值时是
  // masked / partial / clean;没带参数、带了参数可是空对象的是 noargs(没有参数值可换);刷新之后是 gone(没法核、整段不带)。
  // 以前这一行先拿 sbArgsState() 分「带了参数没有」,再只认 masked / partial / clean 三种,其余一律落到「刷新之后没带」那句 ——
  // 参数框里填的是 {} 时页面没刷新,预览却按「刷新之后」说话,正文里其实是说明原文(总审查意见第二轮第 1 条)
  const state=hasDetail?sbMod.describeSandboxArgEcho(src.text,sbFormReq?sbFormReq.argsText:null).state:null;
  const held=state==='partial'||state==='gone';
  // 说明原文和日志路径都没有:事件流没走完时里面只有插件、入口和工坊记的进程退出码;有总结事件却两样都没有的(现在的事件流里没有
  // 这种形状)里面还有事件里的退出码、归因和原因标签,照实说
  const detailNote=held
    ?(state==='gone'?'ℹ 里面本来有 forge 记下的说明原文(刷新页面后没法核里面有没有参数值,整段没有带)':'ℹ 里面本来有 forge 记下的说明原文(带着这次参数值的一部分,整段没有带)')
    :hasDetail?'ℹ 里面有 forge 记下的说明原文':'';
  const second=detailNote
    ?(hasLog?detailNote+'和本机路径(日志路径)。':detailNote+(held?'。':',可能带着本机路径。'))
    :(hasLog?'ℹ 里面有本机路径(日志路径)。':(v.final?'ℹ 里面只有插件、入口、退出码、归因和原因标签。':'ℹ 里面只有插件、入口和工坊记的进程退出码。'));
  const notes=[SB_FIX_FIRST,second+tail];
  if(hasDetail){
    // 后半句只在有参数值可换时说(noargs 不说:说明原文原样在里面,没什么可交代的);拿不准的 state 也不落到「刷新之后」那句上
    let more=SB_FIX_DETAIL_HEAD;
    if(state==='masked')more+=SB_FIX_ECHO_MASKED;
    else if(state==='partial')more+=SB_FIX_ECHO_PARTIAL;
    else if(state==='clean')more+=SB_FIX_ECHO_CLEAN;
    else if(state==='gone')more+=SB_FIX_ECHO_GONE;
    notes.push(more);
  }
  // 刷新页面之后:工坊不认识的原因标签(多半是插件或宿主自己定的)原文没有带,说一声
  const r=v.reason;
  if(st==='gone'&&r&&r.raw!==null&&r.raw!==undefined&&!(r.known===true))notes.push(SB_FIX_LABEL_GONE);
  if(!hasDetail&&!hasLog)notes.push(SB_FIX_STDERR_NOTE);
  if(hasLog)notes.push(SB_FIX_LOG_NOTE);
  if(linkedDir)notes.push(SB_FIX_LINKED_DIR_NOTE);
  if(typeof workMode!=='undefined'&&workMode==='plan')notes.push(SB_FIX_PLAN_NOTE);
  if(sbFixBusy())notes.push(SB_FIX_BUSY_NOTE);
  notes.push(SB_FIX_LAST);
  return notes;
}
/** 点结果卡上的「让 AI 帮我修」:出预览框(固定的第一句、按实际内容说的那几句、正文、两个按钮),滚到看得见标题的地方。
 *  提醒和「放进输入框(不发送)」灰不灰都给的是函数,每次重画时现算:预览开着的时候哈基米开始、做完任务,或者你换了「先出方案 / 直接做」,
 *  重画一次(重开页签、点开某一步的详情)就是此刻的现状,不会留着过时的那句。 */
function sbFixOpen(){
  sbPreviewShow({
    title:SB_FIX_TITLE,
    notes:function(){return sbFixNotes(sbMod.judgeSandboxRun(sbState,sbRun))},
    body:sbFixBody,
    buttons:[
      {label:'放进输入框(不发送)',primary:true,disabled:sbFixBusy,title:function(){return sbFixBusy()?SB_FIX_BUSY:''},onClick:sbFixPlace},
      {label:'收起',onClick:function(){sbPreviewHide()}}
    ]
  },true);
}
/** 点「放进输入框(不发送)」:把预览里的那段话写进主页的输入框(内核是公共件的 sbPreviewPlace,和部署版的「让 AI 帮我修」共用同一份)。
 *  原来是空的直接放;原来有内容就接在它后面,中间空一行,原来的字不丢 —— 除非输入框里已经有一段这样的话(有一行就是任务文本的标题行
 *  「【请帮我修插件】…」,多半是上一次放进来的还没发):这时不再追加一段(两段一起发出去,哈基米会当成两件事),只提示,
 *  要换就把原来那段删掉再点(总审查意见第 5 条)。
 *  只改输入框里的文字:不调表单的提交接口、不发任务、不碰发送按钮,发不发由你按。放完收起预览框(里面的正文一并清掉),
 *  在预览框原来的位置只留一句「已放进输入框」,表单底部那行也照旧写一句(表单在页面上面,点这个按钮的人多半看不见它)。
 *  哈基米正在做任务时不放(按钮灰不灰是上次重画时算的,点的那一刻再判一次才稳)。 */
function sbFixPlace(){
  if(sbFixBusy()){sbSay(SB_FIX_BUSY,true);return}
  sbPreviewPlace(sbFixBody,SB_FIX_PLACED,SB_FIX_DUP);
}
// ---- 二期·运行历史(方案 9.1) ----
// 每跑完一次试运行,工坊记一条摘要(GET /api/sandbox/history:新的在前)。历史存在哪、最多留几条,接口在应答里说(storage、max),
// 页面照着说,不自己写死。现在工坊只有一种:只在内存里,工坊重启就没有了。
// 这里只管取和画:摘要在后端生成,页面不从事件行里拼摘要。每条记录点开是字段清单,每一行的名字后面括号里写着值从哪来。
let sbHist=null;         // GET /api/sandbox/history 的应答({storage, max, items});还没取到、或者没读到时是 null
let sbHistErr='';        // 没读到时的原因(后端的 error 或错误信息);读到过就是空串
let sbHistOpen={};       // 哪些记录点开着(runId → 真):重画时照它恢复,取一次历史不把你点开的收起来
const SB_HIST_NULL='（事件里没有这一项,或者是 null）';
// 摘要里「事件里没有这一项」和「事件里是 null」合成了一个 null:不分开说,免得说错
const SB_HIST_NONE='（工坊没记到）';
// 没有总结事件的记录(已停止、等太久被停、脚本没起来、准备动作没成功这些):取自总结事件的那几行都写这一句。
// 不写成「事件里没有这一项」—— 那样读起来像是有一条总结事件、只是缺这几项
const SB_HIST_NOFINAL='（没有总结事件）';
/** 这条记录是不是「面板认识的、没有总结事件的结论」。面板没见过的结论(旧页面遇上新工坊)不下这个判断,那些行照「没有这一项」说。
 *  规矩只有模块里那一份(共享模块的 summaryNoFinal):对比表也按它说,两处不会对同一条记录说两种话。 */
function sbHistNoFinal(h){
  return sbMod.summaryNoFinal(h);
}
/** 历史存在哪、重启后还在不在:照接口应答里的 storage 说,不写死。
 *  应答里没有 storage、或者它不是字符串:按只在内存里说(工坊到现在只有这一种)。
 *  带了面板没见过的名字:照实说工坊报的是哪种,不替它猜重启后还在不在 —— 哪天历史改成落盘,这里不会还在说「只在内存里」。 */
function sbHistStore(){
  const st=sbHist?sbHist.storage:undefined;
  if(typeof st==='string'&&st&&st!=='memory')return {short:'存在工坊的 '+st+' 里',note:'历史存在工坊的 '+st+' 里:这是工坊自己报的存放方式,面板没见过,重启后还在不在以工坊的说明为准。'};
  return {short:'只存在内存里',note:'历史只存在内存里:工坊重启就没有了,也不会写进任何文件。'};
}
/** 最多留几条:照应答里的 max 说。应答里没有、或者不是正整数就不说,不替工坊编一个数。 */
function sbHistCapText(){
  const max=sbHist?sbHist.max:undefined;
  return Number.isInteger(max)&&max>0?'最多留 '+max+' 条,满了挤掉最旧的。':'';
}
/** 取运行历史:打开面板、一次试运行结束的那次轮询之后、轮询回 404(工坊重启过)时、点「刷新历史」时取。
 *  没读到不算面板打不开:只在历史区写一句。
 *  没读到时不列出记录(留着上一次的会让人以为那就是现在的),「刷新历史」照旧能点。 */
async function sbLoadHistory(){
  try{
    const r=await fetch('/api/sandbox/history');
    const j=await r.json();
    if(!r.ok||!j||!j.ok)throw new Error((j&&j.error)||('HTTP '+r.status));
    sbHist=j;sbHistErr='';
  }catch(e){
    sbHist=null;sbHistErr=String(sbErrText(e)||'未知错误').replace(/。+$/,'');
  }
  sbRenderHistory();
}
/** 工坊记下的时间(毫秒)按浏览器本地时间写成 2026/12/06 14:04:05(年月日时分秒都有,24 小时制);工坊没记到就照实说。 */
function sbTimeText(ms){
  if(typeof ms!=='number'||!isFinite(ms))return SB_HIST_NONE;
  const d=new Date(ms),p=function(n){return (10>n?'0':'')+n};
  return d.getFullYear()+'/'+p(d.getMonth()+1)+'/'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
}
function sbHistVal(v){return v===null||v===undefined?SB_HIST_NULL:String(v)}
/** 摘要行里的退出码:有总结事件就写总结事件里的;没有总结事件的结论(已停止、脚本没起来、准备动作没成功这些)照实说没有总结事件。 */
function sbHistExit(h){
  if(h.exitCode!==null&&h.exitCode!==undefined)return String(h.exitCode);
  return sbHistNoFinal(h)?SB_HIST_NOFINAL:SB_HIST_NULL;
}
/** 历史里的原因标签:面板认识的那几个后面附中文名,没见过的照实说没见过(和结果卡的「事件里写了什么」同一个写法)。
 *  后端记摘要时给这一项过过一遍换参数值(共享模块的 maskSandboxReasonLabel):和这次参数值逐字相同的片段换成了占位,这里照实说;
 *  留着长参数值的半截、换不掉的,记的是共享模块那一句占位(SANDBOX_HISTORY_REASON_HELD),原样显示,不附「没见过」。 */
function sbHistReason(r){
  if(r===null||r===undefined)return SB_HIST_NULL;
  if(r===sbMod.SANDBOX_HISTORY_REASON_HELD)return String(r);
  const masked=typeof r==='string'&&r.indexOf(sbMod.SANDBOX_ARG_MASK)>=0;
  const zh=typeof r==='string'?sbMod.sandboxReasonZh(r):null;
  return String(r)+(zh?'('+zh+')':masked?'(和参数值相同的片段已换成 '+sbMod.SANDBOX_ARG_MASK+')':' (没见过的原因标签)');
}
/** 历史里「参数的键名」那一行的值。没带参数(argKeys 是 null)和带了参数、是空对象(空数组)分两句说(总审查意见第 17 条);
 *  键名最多的那几个没列进来时,应答里的 argKeysMore 写着还有几个,照它说「只列了前几个」,不把截过的说成全部。
 *  应答里这一项不是 null 也不是数组的(老工坊、形状不认识):照实说工坊没记到。 */
function sbHistArgKeys(h){
  if(h.argKeys===null)return '（这次不带参数）';
  if(!Array.isArray(h.argKeys))return SB_HIST_NONE;
  if(!h.argKeys.length)return '（带了参数,是空对象,里面没有键）';
  const more=Number.isInteger(h.argKeysMore)&&h.argKeysMore>0?h.argKeysMore:0;
  return h.argKeys.join('、')+(more?'(只列了前 '+h.argKeys.length+' 个,还有 '+more+' 个没列)':'');
}
/** HTTP 码:四个键固定次序;事件里没有的那个键写「事件里没有这一项,或者是 null」。 */
function sbHistHttp(o){
  if(o===null||o===undefined||typeof o!=='object')return SB_HIST_NULL;
  return ['create','get','export','cancel'].map(function(k){return k+'='+(Object.prototype.hasOwnProperty.call(o,k)?sbHistVal(o[k]):SB_HIST_NULL)}).join(' · ');
}
/** 装载方式照事件里认出的那一个写,后面括号里是面板的白话(和进度条下面那句同一个说法)。 */
function sbHistLoadMode(k){
  if(k==='real-import')return 'real-import(真的装载过一次插件)';
  if(k==='ast-fallback')return 'ast-fallback(只做了静态检查)';
  if(k==='unknown')return 'unknown(没拿到装载方式)';
  return sbHistVal(k);
}
/** 历史区:摘要行写着有几条、存在哪(都照接口应答里的说);内容从上到下是两句固定说明、按钮行、没读到的那一句或者记录的列表,
 *  最后是两次对比的表(画过才有的)。第一句说历史存在哪、最多留几条;第二句把每条记了什么逐样列全 —— 写「只记」的清单必须和摘要的字段对得上,少一样就是说了假话。 */
function sbRenderHistory(){
  const items=(sbHist&&Array.isArray(sbHist.items))?sbHist.items.filter(function(h){return !!h&&typeof h==='object'}):[];
  // 两次对比:勾着的、画着的运行编号还在不在历史里,要在画勾选框之前先核一遍(没读到历史时不下这个判断:读不到不等于被挤掉了)
  if(!sbHistErr)sbCmpSync(items);
  const store=sbHistStore();
  sbHistoryTitle.textContent='🕘 运行历史 · '+(sbHistErr?'没读到':'共 '+items.length+' 条')+' · '+store.short;
  sbEmpty(sbHistoryBody);
  sbCmpBoxes=new Map();
  sbPut(sbHistoryBody,'div','sb-card-s',store.note+sbHistCapText());
  sbPut(sbHistoryBody,'div','sb-card-s','每条记的有:时间、结论、插件、入口、参数的键名(不记值)、最长等待、有没有带 --yes、退出码、进程退出码、事件状态、归因、原因标签、宿主里的运行状态、是否已取消、HTTP 码、七步各自的状态、装载方式、日志路径和结果目录,另有运行编号和有没有行没存下;不记事件原文、说明文字、插件返回的数据和 stderr。原因标签是宿主回的原值:里面和这次参数值相同的片段已换成 <参数已略去>,认得出是长参数值的半截时,原因标签这一项不记(换成一句占位);插件只把参数的一小段拼进去的,工坊认不出来。');
  const acts=sbPut(sbHistoryBody,'div','sb-acts');
  sbBtn(acts,'🔄 刷新历史',function(){sbLoadHistory()},'ghost');
  // 两次对比:恰好勾了两条、而且读到了历史,才能点;灰着时提示里写着现在勾了几条
  const cmp=sbBtn(acts,'对比选中的两条',sbRenderCompare);
  cmp.disabled=!!sbHistErr||sbCmpSel.length!==2;
  cmp.title=sbHistErr?'运行历史没读到,先点「刷新历史」。':(cmp.disabled?'先勾两条记录(现在勾了 '+sbCmpSel.length+' 条)':'');
  // 画着的那两条里有一条被挤出历史了:说一句,只说一次
  if(sbCmpGone){sbPut(sbHistoryBody,'div','sb-note',SB_CMP_GONE);sbCmpGone=false}
  if(sbHistErr){sbPut(sbHistoryBody,'div','sb-card-s bad','😢 运行历史没读到:'+sbHistErr+'。');return}
  if(!items.length){sbPut(sbHistoryBody,'div','sb-card-s','😢 还没有运行记录:每跑完一次试运行,这里就多一条。');return}
  // 点开着的那几条照旧点开;已经不在历史里的(被挤掉的)从记录里去掉
  const open={};
  items.forEach(function(h){
    sbHistoryBody.appendChild(sbHistoryLine(h));
    if(sbHistOpen[h.id])open[h.id]=true;
  });
  sbHistOpen=open;
  sbCmpDraw(items);
}
/** 插件和入口在记录的摘要行、对比表的表头里怎么写:<插件 ref>(id <插件 id>) · 入口 <入口>;没记到的照实说。 */
function sbHistTarget(h){
  const none=function(v){return v===null||v===undefined?SB_HIST_NONE:v};
  return none(h.pluginRef)+'(id '+none(h.pluginId)+') · 入口 '+none(h.entry);
}
/** 历史里的一条记录:小折叠块(和原始事件流的每一行同一种)。摘要行最前面是用来对比的勾选框,后面是时间、结论(药丸:图标加文字,
 *  虚线框和实线分得开)、插件、入口、退出码;点开是字段清单,每一行的名字后面括号里写着值从哪来,不留没有出处的行。只用纯文本接口画。 */
function sbHistoryLine(h){
  const det=sbPut(sbHistoryBody,'details','sb-line');
  const s=sbPut(det,'summary');
  const dashed=h.tone==='dashed';
  // 两次对比:勾选框「用来对比」,勾没勾照 sbCmpSel。点勾选框、点这四个字都只改勾选,不会把这条记录展开
  // (2026-12-06 在本机的浏览器上实测过:点 summary 里的勾选框和包着它的这一层 label 都不触发展开)。没有运行编号的记录选不了。
  // 读屏软件念出来的名字带上这条记录的时间和结论(光念「用来对比」分不出是哪一条)
  const pick=sbPut(s,'label','sb-pick');
  const cb=sbPut(pick,'input');cb.type='checkbox';cb.checked=sbCmpSel.indexOf(h.id)>=0;
  cb.setAttribute('aria-label','用来对比:'+sbTimeText(h.startedAt)+' · '+sbHistVal(h.label));
  cb.onchange=function(){sbCmpToggle(h.id,cb.checked)};
  if(typeof h.id!=='string'||!h.id){cb.disabled=true;cb.title='这条记录没有运行编号,没法选它来对比'}
  else sbCmpBoxes.set(h.id,cb);
  sbPut(pick,'span',null,'用来对比');
  sbPut(s,'span',null,sbTimeText(h.startedAt)+' · ');
  s.appendChild(sbPill(h.tone,h.icon,h.label,dashed));
  sbPut(s,'span',null,' · '+sbHistTarget(h)+' · 退出码 '+sbHistExit(h));
  const fs=sbPut(sbPut(det,'div','sb-hist'),'div','sb-facts');
  const row=function(label,value){sbFact(fs,label,value)};
  row('时间(工坊记的,不是事件)',sbTimeText(h.startedAt)+' 到 '+sbTimeText(h.endedAt));
  const verdict=sbPut(fs,'div');
  sbPut(verdict,'span','sb-k','结论(按事件和进程状态判)');
  sbPut(verdict,'span','sb-v','').appendChild(sbPill(h.tone,h.icon,h.label,dashed));
  // 没有总结事件的记录:取自总结事件的那七行(连同摘要行里的退出码)都写同一句,和「有总结事件、只是缺这一项」分得开
  const noFinal=sbHistNoFinal(h)?SB_HIST_NOFINAL:'';
  row('退出码(总结事件的 exit_code)',sbHistExit(h));
  row('进程退出码(工坊记的,不是事件)',sbHistVal(h.procExitCode));
  row('事件状态(总结事件)',noFinal||sbHistVal(h.status));
  row('归因(总结事件)',noFinal||sbHistVal(h.attribution));
  row('原因标签(总结事件)',noFinal||sbHistReason(h.reason));
  row('宿主里的运行状态(总结事件)',noFinal||sbHistVal(h.hostStatus));
  row('是否已取消(总结事件)',noFinal||(h.canceled===true?'true(已取消)':h.canceled===false?'false(没取消)':sbHistVal(h.canceled)));
  row('HTTP 码(总结事件)',noFinal||sbHistHttp(h.http));
  for(let i=0;i<7;i++){
    const st=h.stepState[i],status=h.stepStatus[i];
    const meta=st&&sbMod.SANDBOX_STEP_STATES[st];
    row('第 '+(i+1)+' 步 '+sbMod.SANDBOX_STEPS[i].name+'(每一步最后一条事件的状态;按事件算出来的显示状态)',
      (status===null||status===undefined?'（没收到这一步的事件）':String(status))+' · '+(meta?meta.icon+' '+meta.label:'没见过的状态:'+sbHistVal(st)));
  }
  row('装载方式(第 5 步事件的 data.mode;第 5 步没过时读自那条事件里的说明文字)',sbHistLoadMode(h.loadMode));
  row('日志路径(事件里出现过的 log_path)',sbHistVal(h.logPath));
  row('结果目录(事件里出现过的 data.artifact_dir)',sbHistVal(h.artifactDir));
  row('插件(工坊记的,不是事件)',(h.pluginRef===null||h.pluginRef===undefined?SB_HIST_NONE:h.pluginRef)+'(id '+(h.pluginId===null||h.pluginId===undefined?SB_HIST_NONE:h.pluginId)+')');
  row('入口(工坊记的,不是事件)',h.entry===null||h.entry===undefined?SB_HIST_NONE:h.entry);
  row('最长等待(秒)(工坊记的,不是事件)',sbHistVal(h.timeoutSec));
  row('有没有带 --yes(工坊记的,不是事件)',h.yesUsed===true?'本次带了 --yes(你当时确认过)。':h.yesUsed===false?'本次没带 --yes。':sbHistVal(null));
  row('参数的键名(工坊记的;值不在记录里)',sbHistArgKeys(h));
  row('有行没存下(工坊记的,不是事件)',h.overflow?'⚠ 这次的事件太多,有 '+sbHistVal(h.droppedLines)+' 行没存下:这条摘要可能不准。':'没有:这次的事件行都存下了。');
  det.ontoggle=function(){sbHistOpen[h.id]=!!det.open};
  if(sbHistOpen[h.id])det.open=true;
  return det;
}
// ---- 二期·两次对比(方案 9.1) ----
// 在运行历史里勾两条,并排一张表逐格对照,不一样的格子标「变了」。对比是页面上的纯计算(共享模块的 compareSandboxRuns):
// 输入只有接口给出的两条摘要,不新增数据,不发给工坊,不落盘;不比插件返回的数据(export),摘要里本来就没有它,表里也就拿不到。
// 页面上只多记勾着的运行编号和画着的那两条的运行编号,刷新页面就没有了。
let sbCmpSel=[];       // 勾着「用来对比」的运行编号,按勾的先后,最多两个:勾第三条时最早勾的那条自动取消
let sbCmpPair=null;    // 画在对比表里的那两条的运行编号(点「对比选中的两条」时记下);没画是 null
let sbCmpGone=false;   // 画着的那两条里有一条被挤出历史了:重画历史区时说一句,只说一次
let sbCmpScroll=false; // 点了「对比选中的两条」:对比那一块画好之后把标题滚到看得见的位置(历史长的时候它在最下面,不滚的话像是按钮没反应)
let sbCmpBoxes=new Map(); // 画着的历史区里,每个运行编号对应哪个勾选框(每次重画重建):勾了一条之后要把焦点放回它新的那个勾选框上
const SB_CMP_FIXED='只比这里列的几项;不比插件返回的数据(export)。不一样的格子标着「变了」;两边都没有这一项的,算没变。每个项目名后面括号里写着这一行的值从哪来。';
const SB_CMP_TARGET='⚠ 这两条的插件或入口不一样,对比只作参考。';
const SB_CMP_KEYS='⚠ 这两条参数的键名不一样。';
const SB_CMP_GONE='⚠ 有一条记录已经不在历史里了,重新选。';
/** 历史里有没有这个运行编号的记录(历史最多留几十条,较早的会被挤掉,所以每次画之前都要核)。 */
function sbCmpHas(items,id){return typeof id==='string'&&items.some(function(h){return h.id===id})}
/** 重画历史区之前核一遍(点「对比选中的两条」走的就是重画,所以每次画表之前一定核过):勾着的运行编号被挤掉了,就从勾选里去掉;
 *  画着的那两条有一条被挤掉了,就清空选择、收起对比表,并记下要说那一句。 */
function sbCmpSync(items){
  const has=function(id){return sbCmpHas(items,id)};
  sbCmpSel=sbCmpSel.filter(has);
  if(sbCmpPair&&!(has(sbCmpPair[0])&&has(sbCmpPair[1]))){sbCmpPair=null;sbCmpSel=[];sbCmpGone=true}
}
/** 勾选框变了:记下或者去掉这个运行编号(最多两个)。勾着的不再是画着的那两条时,对比表收起,重新点按钮才再画。
 *  改完要把历史区整个重画,刚点的那个勾选框会从页面上拿掉:它手里有焦点的话(鼠标点的、键盘按的都是),焦点放回同一条记录
 *  新的那个勾选框上 —— 不然焦点掉回页面最外面,用键盘的人勾一条就得从头再找到这里。 */
function sbCmpToggle(id,on){
  if(on){
    if(sbCmpSel.indexOf(id)<0)sbCmpSel.push(id);
    if(sbCmpSel.length>2)sbCmpSel=sbCmpSel.slice(-2);
  }else sbCmpSel=sbCmpSel.filter(function(x){return x!==id});
  if(sbCmpPair&&!(sbCmpSel.length===2&&sbCmpSel.indexOf(sbCmpPair[0])>=0&&sbCmpSel.indexOf(sbCmpPair[1])>=0))sbCmpPair=null;
  const hadFocus=sbCmpBoxes.get(id)===document.activeElement;
  sbRenderHistory();
  const again=sbCmpBoxes.get(id);
  if(hadFocus&&again)again.focus();
}
/** 点「对比选中的两条」:把勾着的两条记成要画的,重画历史区(表画在末尾,画好把标题滚到看得见的位置)。恰好勾了两条、而且读到了历史才画;
 *  那两条还在不在历史里由重画开头的 sbCmpSync 核:有一条已经被挤掉,就清空选择、不画,只说一句。 */
function sbRenderCompare(){
  if(sbHistErr||sbCmpSel.length!==2)return;
  sbCmpPair=[sbCmpSel[0],sbCmpSel[1]];
  sbCmpScroll=true;
  sbRenderHistory();
}
/** 对比表,画在历史区末尾:标题、固定说明、两条的插件或入口不一样时的提醒、参数的键名不一样时的提醒、表。
 *  表头按开始时间分「较早」「较晚」(不按勾的先后);表头里的时间、插件、入口是工坊记的、不是事件,照字段清单的写法把出处写在括号里;
 *  左列是项目名,括号里写着这一行的值从哪来。
 *  变了的那一格,文字前面放「≠ 变了」标记(图标、加粗的文字、虚线框同时在,不只靠颜色);结论那一格是药丸(和历史里的药丸、结果卡同一个样子),
 *  七步那一格是图标加状态词。只用纯文本接口画。 */
function sbCmpDraw(items){
  if(!sbCmpPair){sbCmpScroll=false;return}
  const byId=function(id){return items.find(function(h){return h.id===id})};
  const r=sbMod.compareSandboxRuns(byId(sbCmpPair[0]),byId(sbCmpPair[1]));
  const title=sbPut(sbHistoryBody,'div','sb-sec','两次对比');
  sbPut(sbHistoryBody,'div','sb-card-s',SB_CMP_FIXED);
  if(!r.sameTarget)sbPut(sbHistoryBody,'div','sb-note',SB_CMP_TARGET);
  if(r.keysDiffer)sbPut(sbHistoryBody,'div','sb-note',SB_CMP_KEYS);
  const head=function(h,word){return word+'(工坊记的,不是事件):'+sbTimeText(h.startedAt)+' · '+sbHistTarget(h)};
  const tb=sbTable(sbHistoryBody,['项目',head(r.ordered[0],'较早'),head(r.ordered[1],'较晚')]);
  r.rows.forEach(function(row){
    const tr=sbPut(tb.body,'tr');
    sbPut(tr,'td',null,row.label);
    [0,1].forEach(function(i){
      const td=sbPut(tr,'td',null);
      const icon=i?row.bIcon:row.aIcon,text=i?row.bText:row.aText;
      // 变了的那一格:标记在最前面,后面才是这一格的值(标记和值之间的间距是样式里的)
      if(row.changed){td.className='sb-chg-cell';td.appendChild(sbChg())}
      if(row.key==='verdict'&&icon!==null){const h=r.ordered[i];td.appendChild(sbPill(h.tone,icon,text,h.tone==='dashed'))}
      else sbPut(td,'span',null,(icon!==null?icon+' ':'')+text);
    })
  })
  // 是点按钮画出来的这一块才滚(取一次历史之后重画的那些不动页面):滚到标题,标题、固定说明和两句提醒都留在眼前,不滚的话像是按钮没反应。
  // 和「在原始事件流里查看」用的是同一个接口
  if(sbCmpScroll){sbCmpScroll=false;title.scrollIntoView({block:'start'})}
}
// ---- 二期·服务状态(方案 9.4) ----
// 面板下方多一块「服务状态」:沙箱服务现在在不在。数据是工坊读沙箱文件夹里的 sandbox.json、按端口探宿主的三条只读路由、
// 按进程号探进程得来的,都不是事件(GET /api/sandbox/service;表里每一行的出处写在第三列)。这里只管取和画:
//   · 什么时候取:打开页签(sbOpen)、一次试运行结束的那次轮询之后(sbPoll)、页面发现工坊重启过的那一次(sbPoll 的 404)、
//     点「🔄 刷新状态」;二期启停沙箱服务之后还有三处(一次启停结束、启停的记录没了、启停的请求没被接受),都在后面那一段里。
//     不自动轮询 —— 这一段里没有定时器;两次之间变了,页面上不知道(方案 D 第 5 条,用例 12 管着)。
//   · 取失败不算面板打不开:只在服务状态区写一句;没读到时不停留上一次的(留着会让人以为那就是现在的)。
//   · 这一块只发 GET:启动、停止沙箱服务在后面「二期·服务状态的启停」那一段,任何时候工坊都不自己动沙箱服务。
//   · 状态的图标和文字取自共享模块的 SANDBOX_SERVICE_LABELS,页面不另写一份;药丸是公共件的 sbPill(图标、文字、虚线同时在)。
//   · 太长的、太多的后端已经收口(字符串截到 200 个字、插件最多列 50 条),页面上照应答里标的出来说「被截过」「还有几条没列」,
//     不冒充全文。
// 固定说明的前半句是白话(总审查意见第 13 条):说清「沙箱服务」是什么、平时要不要管;后半句照旧说这一块的数据从哪来、什么时候探
const SB_SVC_WHAT='沙箱服务就是那个独立小环境(沙箱)里替你跑插件的程序。平时不用管:试运行自己会启动它,用完留着;想让它停下来、或者它卡住了,才用下面的按钮(这一块收着的时候要先点开,按钮才看得见)。';
const SB_SVC_FIXED=SB_SVC_WHAT+'这一块是工坊自己读沙箱文件夹里的 sandbox.json、按端口探宿主得到的,都不是事件。打开页签、一次试运行结束时、一次启动或停止沙箱服务结束时,或者点「🔄 刷新状态」时,会重新探一次;别的时候不会自己刷新。';
// 摘要行(这一块收着时也看得见)里那半句:三个启停按钮在这一块里面,默认收着,点开才看得见(总审查意见第 13 条)
const SB_SVC_IN=' · 启动、停止、重启的按钮在这一块里面(点开才看得见)';
const SB_SVC_NONE='（sandbox.json 里没有这一项）';
const SB_SVC_FILE_SRC='读自沙箱文件夹里的 sandbox.json';
const SB_SVC_PID_SRC='工坊按进程号探的,不是事件;只说明这个进程号上有进程,不核对它是不是沙箱服务';
const SB_SVC_PORT_SRC='工坊按端口探的,不是事件';
const SB_SVC_CUT='(太长,只显示了前 200 个字)';
let sbSvc=null;         // GET /api/sandbox/service 的应答;还没取到、或者没读到时是 null
let sbSvcErr='';        // 没读到时的原因(后端的 error 或错误信息);读到过就是空串
let sbSvcBusy=false;    // 正在取(宿主不应答时要等到超时):「🔄 刷新状态」先灰着,免得连点
let sbSvcSeq=0;         // 取服务状态的批次号(只认最后一次):两次取得挨得近时,先发的后到不盖掉后发的
let sbSvcSeqGot=0;      // 现在画着的这一份服务状态是第几批取回来的(没取到过是 0)
let sbRunSvcSeq=0;      // 这次试运行开始的那一刻,服务状态取到第几批了(sbBegin 里记):比它早取回来的那一份是试运行开始前探的
let sbOpSvcSeq=0;       // 这次启停开始的那一刻,同上(sbOpBegin 里记)
/** 取服务状态:打开页签、一次试运行结束之后、页面发现工坊重启过(sbPoll 里拿到 404)、点「🔄 刷新状态」时调;
 *  二期启停沙箱服务的三处(一次启停结束、启停的记录没了、启停的请求没被接受)在后面那一段里调。没有定时器,都是某一回才取。
 *  没读到不算面板打不开,只在服务状态区写一句。 */
async function sbLoadService(){
  const seq=++sbSvcSeq;
  sbSvcBusy=true;sbRenderService();
  try{
    const r=await fetch('/api/sandbox/service');
    const j=await r.json();
    if(!r.ok||!j||!j.ok)throw new Error((j&&j.error)||('HTTP '+r.status));
    if(seq!==sbSvcSeq)return;
    sbSvc=j;sbSvcErr='';sbSvcSeqGot=seq;
    // 工坊那边有一次启停在进行、页面上接的不是它(刷新页面之后,或者在别的标签页里点了按钮):接上它,从第 0 行重放
    if(j.busy&&j.op&&(!sbOp||sbOp.id!==j.op.id))sbOpBegin(j.op);
  }catch(e){
    if(seq!==sbSvcSeq)return;
    sbSvc=null;sbSvcErr=String(sbErrText(e)||'未知错误').replace(/。+$/,'');
  }
  sbSvcBusy=false;sbRenderService();
}
/** 进程在不在那一行的值。进程在、工坊却没权限核对时不能说成「没有」,也不说成「有」。
 *  探不了的原因后端给一句(pidNote):这儿只在前面加上「没法判断:」,原因那句自己不再说一遍「没法核对」。 */
function sbSvcAliveText(j){
  if(j.pidAlive===true)return '有';
  if(j.pidAlive===false)return '没有';
  const note=typeof j.pidNote==='string'?j.pidNote:'';
  if(note==='工坊没有权限核对它')return '有,但工坊没法核对它是什么(没有权限)';
  return '（没法判断:'+(note||'工坊没说明原因')+'）';
}
/** 三条路由那一行的值:HTTP 码加取到的值,没取到就写原因;没去探时说没去探(原因写在表上面那一句)。
 *  应答里标着截过、还有没列的就照实说(数字和「200」是后端定的,页面不另算)。
 *  某个插件的状态是 null,只说明工坊没从这一项里读出状态(这一项没有写、或者形状工坊不认识),分不出是哪一种:
 *  如实写「工坊没读出这一项的状态」,不写「（没写）」—— 那是替宿主下结论(真宿主的状态是一层对象,二期真跑时工坊一项都没读出来,
 *  页面上却写着宿主没写)。 */
function sbSvcRouteText(probe,key,note){
  if(!probe||typeof probe!=='object')return note?'没去探(原因见表上面那一句)':'没去探(工坊没说明原因)';
  const p=probe[key];
  if(!p||typeof p!=='object')return '（工坊没给这一项）';
  let head='';
  if(typeof p.code==='number'){
    head='HTTP '+p.code;
    if(300<=p.code&&p.code<400)head+='(重定向,工坊没有跟过去)';
  }
  const NO_STATUS='（工坊没读出这一项的状态）';
  const say=function(items){return items.map(function(x){return (x&&typeof x.id==='string'?x.id:'?')+' 是 '+(x&&typeof x.status==='string'?x.status:NO_STATUS)}).join('、')};
  const more=typeof p.more==='number'&&p.more>0?'(还有 '+p.more+' 条没列)':'';
  let got='';
  if(key==='health')got=typeof p.status==='string'?'应答里的 status:'+p.status:'';
  else if(key==='plugins')got=Array.isArray(p.ids)?(p.ids.length?'应答里的插件:'+p.ids.join('、')+more:'应答里的插件列表是空的'):'';
  else got=Array.isArray(p.items)?(p.items.length?'应答里的状态:'+say(p.items)+more:'应答里的插件列表是空的'):'';
  const cut=p.cut===true?SB_SVC_CUT:'';
  const why=typeof p.error==='string'?p.error:'';
  const tail=why||got||'（应答里没取到值）';
  return head?head+' · '+tail+cut:tail+cut;
}
/** 摘要行后面那半句(总审查意见第 17 条):试运行、启停进行中,手里这一份服务状态是它们开始之前探的 —— 这一块没有定时器,
 *  要等它们结束才重探,摘要行收着时也看得出它是旧的。开始之后才取回来的不提(刷新页面接上进行中的那一次时,打开页签取的那一份就是):
 *  试运行可能在中途启动或停止沙箱服务,那时它才真的旧了,结束后重探的那一份才是现在的。没取到过的不提(那句说的是「没读到」)。 */
function sbSvcStaleNote(){
  if(!sbSvc)return '';
  if(sbRunning())return sbSvcSeqGot<=sbRunSvcSeq?'(试运行开始前探的,结束后重探)':'';
  if(sbOpLive())return sbSvcSeqGot<=sbOpSvcSeq?'(启停开始前探的,结束后重探)':'';
  return '';
}
/** 服务状态区:摘要行收着也看得见(「🔁 服务状态 · 图标 文字」);内容从上到下是固定说明、按钮行(启动、停止、重启三个在前,
 *  「刷新状态」在后)、启停的那一块(进行中的一行或者结果行,后端没接受请求时是那一句;后面那一段画)、状态行(药丸),
 *  再往下是一句原因(没法判断时)和一张三列表。沙箱还没建立、没在跑、读不动这三种没有表可画,各写一句。
 *  表里每一行的第三列写着这一行的值从哪来 —— 这一块没有一行是事件。只用纯文本接口画。 */
function sbRenderService(){
  const L=sbMod?sbMod.SANDBOX_SERVICE_LABELS:{},j=sbSvc;
  const meta=j&&Object.prototype.hasOwnProperty.call(L,j.state)?L[j.state]:null;
  const unseen=!!j&&!meta;
  // 摘要行收着也看得见:状态,后面那半句「按钮在里面」(这一块默认收着,启动、停止、重启三个按钮要点开才看得见,总审查意见第 13 条),
  // 再后面是「试运行开始前探的」那半句(sbSvcStaleNote)
  sbServiceTitle.textContent='🔁 服务状态 · '+(meta?meta.icon+' '+meta.label:(sbSvcBusy?'⏳ 正在探…':(unseen?'❓ 没见过的状态':'😢 没读到')))+SB_SVC_IN+sbSvcStaleNote();
  sbEmpty(sbServiceBody);
  sbPut(sbServiceBody,'div','sb-card-s',SB_SVC_FIXED);
  const acts=sbPut(sbServiceBody,'div','sb-acts');
  SB_SVC_ACTS.forEach(function(a){sbSvcButton(acts,a)});
  const refresh=sbBtn(acts,'🔄 刷新状态',function(){sbLoadService()},'ghost');
  if(sbSvcBusy){refresh.disabled=true;refresh.title='正在探,等它回来就能再点'}
  // 启停的那一块(按钮行下面、表的上面):没操作过、也没被后端挡过时什么都不画
  sbRenderOp(sbServiceBody);
  if(sbSvcErr){sbPut(sbServiceBody,'div','sb-card-s bad','😢 服务状态没读到:'+sbSvcErr+'。');return}
  // 工坊报了面板没见过的状态:多半是旧页面对上了新工坊(工坊已经是新的,旧的是这张页面)—— 先刷新页面;
  // 刷新之后还是这样,才轮到更新工坊。照实说,不猜
  if(unseen){sbPut(sbServiceBody,'div','sb-card-s','⚠ 工坊报的状态是「'+String(j.state)+'」,面板没见过,不猜。刷新页面之后再来看;刷新之后还是这样,再更新工坊。');return}
  if(!meta)return;
  const line=sbPut(sbServiceBody,'div','sb-card-s');
  sbPut(line,'span','sb-h-inline','现在的状态:');
  line.appendChild(sbPill(meta.tone,meta.icon,meta.label,meta.dashed));
  if(j.state==='unprepared'){sbPut(sbServiceBody,'div','sb-card-s','沙箱还没建立:先按面板上面那几条命令准备,准备好后点「🔄 刷新」。');return}
  if(j.state==='broken'){
    // 太大没读的分开说:工坊没读过这个文件,forge 读不读得动不知道,不能说「forge 也会报错」
    if(j.fileKind==='tooBig'){
      sbPut(sbServiceBody,'div','sb-card-s','💢 sandbox.json 不对劲:'+String(j.fileBroken||'工坊没说明原因')+'。forge 写的这一份一般只有几百个字节,这么大多半是被手改过或者写坏了。工坊没法判断沙箱服务在不在。');
      return;
    }
    // 连它在不在都没法确认(stat 报了别的错):别让人去删一个工坊自己都不知道在不在的文件。
    // forge 的 stop 读的也是这个文件:查不到它就报「未找到」退出,查的时候出错就是不接异常退出(没亲跑过这种场景,所以说「多半」)
    if(j.fileKind==='statError'){
      sbPut(sbServiceBody,'div','sb-card-s','💢 sandbox.json 在不在都确认不了:'+String(j.fileBroken||'工坊没说明原因')+'。先看沙箱文件夹能不能打开;forge 的 stop 这时多半也会报错退出。工坊没法判断沙箱服务在不在。');
      return;
    }
    // forge 的 stop 读到读不动的状态文件时不发事件行、以未捕获异常退出(亲跑 2026-12-07,拆解 E 的 P2-14):
    // 所以选了工作区插件的试运行,第一步(停止沙箱服务)就停在这儿
    sbPut(sbServiceBody,'div','sb-card-s','💢 sandbox.json 读不动:'+String(j.fileBroken||'工坊没说明原因')+'。工坊没法判断沙箱服务在不在。forge 的 stop 命令也要读这个文件,读不动时它会报错退出(选了工作区插件时,试运行的第一步就是停止沙箱服务,会停在「准备动作没成功」);要手动删掉这个文件,先核对端口归属。');
    return;
  }
  if(j.state==='stopped'){
    sbPut(sbServiceBody,'div','sb-card-s','沙箱文件夹里没有 sandbox.json:forge 启动沙箱服务时才写它,停掉时删掉,所以现在没有在跑的记录(工坊只看有没有这个文件,没有另外去探端口)。');
    return;
  }
  const note=typeof j.note==='string'?j.note:'';
  if(note)sbPut(sbServiceBody,'div','sb-card-s','ℹ '+note);
  const f=(j.file&&typeof j.file==='object')?j.file:{},cutList=Array.isArray(j.fileCut)?j.fileCut:[];
  // 太长的值后端只留了前 200 个字(fileCut 里写着是哪个键):照实说,不冒充全文
  const val=function(key,v){return (v===null||v===undefined?SB_SVC_NONE:String(v))+(cutList.indexOf(key)>=0?SB_SVC_CUT:'')};
  const tb=sbTable(sbServiceBody,['项目','值','来源']);
  const row=function(name,value,source){const tr=sbPut(tb.body,'tr');sbPut(tr,'td',null,name);sbPut(tr,'td',null,value);sbPut(tr,'td',null,source)};
  row('进程号(pid)',val('pid',f.pid),SB_SVC_FILE_SRC);
  row('端口',val('port',f.port),SB_SVC_FILE_SRC);
  row('启动时间',val('startedAt',f.startedAt)+'(forge 按本机时间写的,没有时区)',SB_SVC_FILE_SRC);
  row('模式(mode)',val('mode',f.mode)+'(serve 是前台跑的;start 分不出是你点「启动」起的,还是试运行顺带起的)',SB_SVC_FILE_SRC);
  row('源码目录(repo)',val('repo',f.repo),SB_SVC_FILE_SRC);
  row('日志文件(log,只显示路径,工坊没读它)',val('log',f.log),SB_SVC_FILE_SRC);
  row('沙箱根(root)',val('root',f.root),SB_SVC_FILE_SRC);
  row('这个进程号上有没有进程',sbSvcAliveText(j),SB_SVC_PID_SRC);
  row('/health',sbSvcRouteText(j.probe,'health',note),SB_SVC_PORT_SRC);
  row('/plugins',sbSvcRouteText(j.probe,'plugins',note),SB_SVC_PORT_SRC);
  row('/plugin/status',sbSvcRouteText(j.probe,'pluginStatus',note),SB_SVC_PORT_SRC);
  // 探测时间只在真去探了才有(没探是 0):不拿打开页面的时间冒充
  if(typeof j.checkedAt==='number'&&isFinite(j.checkedAt)&&j.checkedAt>0)row('探测时间',sbTimeText(j.checkedAt),'工坊时钟,不是事件');
}
// ---- 二期·服务状态的启停(方案 9.4) ----
// 服务状态区里的三个按钮:▶ 启动沙箱服务、⏹ 停止沙箱服务、🔁 重启沙箱服务。执行的是 forge 的 sandbox.py start / stop,
// 走 POST /api/sandbox/service。后端那边只有这一条路会调 runner 的 startSandboxServiceOp;这一边也只在你点了按钮、又在确认框里
// 点了确定之后才发,工坊不会背着用户启停。(试运行是另一回事,面板上另有说明:试运行工作区插件时,链里自己会先停止沙箱服务,
// 再由 forge 的 run 把服务起回来。)几条规矩:
//   · 按钮能不能点,按「上一次探到的」服务状态定(sbSvcCan)。服务在跑、或者有记录但连不上时「启动」灰着:forge 的 start
//     不复用在跑的服务,总是再起一个、再盖掉 sandbox.json,原来那个就成了面板停不了的;两次探测之间的时间差靠确认框里那句提醒。
//   · 一次启停一个记录(sbOp),和试运行的记录分开放。行照试运行的办法逐行交给共享模块(sbOpState),结论由
//     judgeSandboxServiceOp 下:只用那条命令事件的 status / exit_code 和工坊记下的进程状态。轮询 400 毫秒一次、不重叠;
//     连续 10 次没取到就停下。刷新页面之后靠 GET /api/sandbox/service 的 busy / op 接上进行中的那一次(在 sbLoadService 里)。
//   · 进行中:按钮行下面一行「⏳ 正在…」和「⏹ 按 PID 停止」,试运行表单和三个启停按钮都锁上。结束:结果行留在那儿,
//     到下一次操作或者刷新页面;事件行和 stderr 尾巴收在两个折叠块里。这些都只在页面内存里,不落盘。
//   · 后端没接受请求时(400 / 429 / 503)把它那句 error 原样写出来,页面不另编一句;写完顺手重取一次服务状态
//     (没接受多半是页面上次探到的已经不准了)。
//   · 这一段里有定时器(启停自己的轮询);上一段「服务状态」照旧没有。
const SB_SVC_ACTS=[
  {id:'start',label:'▶ 启动沙箱服务'},
  {id:'stop',label:'⏹ 停止沙箱服务'},
  {id:'restart',label:'🔁 重启沙箱服务'}
];
const SB_OP_NAME={start:'启动沙箱服务',stop:'停止沙箱服务',restart:'重启沙箱服务'};
// 四句确认:前三句说清启动会让沙箱里 auto_start = true 的插件真的跑起来、而且不经过试运行保护的扫描(拆解 B7 的文案表)
const SB_SVC_ASK_START='要在沙箱里启动服务吗?服务一起来,沙箱里 auto_start = true 的插件就会跟着启动:这一步不经过试运行保护的扫描,插件代码会真的运行。只启动这一次,不会自动再启动。面板上次探到服务没在跑;要是这之后它在别处被启动了,forge 会再起一个,原来那个就没有记录了(要换就回来点「重启」)。确定启动吗?';
const SB_SVC_ASK_STOP='要停止沙箱服务吗?服务里正在进行的调用会被打断。确定停止吗?';
const SB_SVC_ASK_RESTART='要重启沙箱服务吗?会先停止、再启动:服务里正在进行的调用会被打断;启动后 auto_start = true 的插件会跟着启动,这一步不经过试运行保护的扫描。确定重启吗?';
const SB_SVC_ASK_KILL='要强行停掉这次启停吗?停掉之后服务可能启动了一半,或者没停干净:停完看一眼服务状态。确定停止吗?';
function sbOpLive(){return !!(sbOp&&sbOp.alive)}
/** 确认框里的那句。没有在跑的记录时重启就是启动(工坊跳过停止):这时说启动那句,不说「会先停止」。 */
function sbSvcConfirm(action){
  if(action==='stop')return SB_SVC_ASK_STOP;
  if(action==='start')return SB_SVC_ASK_START;
  return sbSvc&&sbSvc.state==='stopped'?SB_SVC_ASK_START:SB_SVC_ASK_RESTART;
}
/** 三个启停按钮各自能不能点,灰着时鼠标停上去的那句原因。按上一次探到的状态定,先中先得。 */
function sbSvcCan(action){
  const j=sbSvc;
  const off=function(why){return {on:false,why:why}};
  // 一键安装部署(二期)在这一页上跑着,或者别处点的一键部署还在跑(服务状态里的 setupRunning):都不能启停沙箱服务
  if(sbSetupLive())return off('沙箱正在安装部署,不能启停沙箱服务:等它结束,或者先按「⏹ 按 PID 停止」。');
  if(!!(j&&j.setupRunning))return off('沙箱正在安装部署(不是在这一页点的),不能启停沙箱服务:等它结束,或者到点了安装部署的那个页签按「⏹ 按 PID 停止」;结束后点「🔄 刷新状态」。');
  // 试运行在这一页上跑着(页面接着它):这一页上就有它的「⏹ 按 PID 停止」,它结束了这一页会自己重取服务状态、解锁。
  // 试运行是别的页签点的(这一页只从服务状态的 trialRunning 知道它):这一页上没有那个按钮,它结束了这一页也不会自己解锁,
  // 所以说清去哪儿按,以及结束后要点一下「刷新状态」
  if(sbRunning())return off('试运行进行中,不能启停沙箱服务:等它结束,或者先按「⏹ 按 PID 停止」。');
  if(!!(j&&j.trialRunning))return off('试运行进行中(不是在这一页点的),不能启停沙箱服务:等它结束,或者到点了试运行的那个页签按「⏹ 按 PID 停止」;结束后点「🔄 刷新状态」。');
  if(sbOpLive())return off('已有一次启停在进行,等它结束或者先按「⏹ 按 PID 停止」。');
  if(!(sbSt&&sbSt.forge&&sbSt.forge.ok))return off('forge 不可用:先看面板上面那一段提示,处理好了点「🔄 刷新」。');
  if(!j||sbSvcErr)return off('服务状态没读到:先点「🔄 刷新状态」。');
  if(j.state==='unprepared'||sbSt.rootHasConfig===false)return off('沙箱还没建立:先按面板上面那几条命令准备,准备好后点「🔄 刷新」。');
  if(j.state==='stopped')return action==='stop'?off('沙箱服务没有在跑的记录,没有可停的。'):{on:true,why:''};
  if(j.state==='running')return action==='start'?off('服务已经在跑:想重新启动它就点「🔁 重启沙箱服务」。'):{on:true,why:''};
  if(j.state==='stale')return action==='start'?off('有在跑的记录但连不上:先点「⏹ 停止沙箱服务」,停干净了再启动。'):{on:true,why:''};
  // 读不动、没法判断、没见过的状态:先看下面那一句原因
  return off('工坊没法判断沙箱服务在不在:先看下面那一句,再决定要不要手动处理。');
}
function sbSvcButton(acts,def){
  const can=sbSvcCan(def.id);
  const b=sbBtn(acts,def.label,function(){sbSvcAct(def.id)});
  b.disabled=!can.on;b.title=can.why;
  return b;
}
/** 点了三个按钮中的一个:确认框里点了确定才发。请求里只有 action —— 跑哪几条命令、脚本在哪儿都由后端定。
 *  起来了就接上它(sbOpBegin);没被接受就把后端那句 error 原样写出来,再重取一次服务状态。 */
async function sbSvcAct(action){
  if(!sbSvcCan(action).on)return;
  if(!confirm(sbSvcConfirm(action)))return;
  sbOpErr='';sbOpSay='';
  try{
    const r=await fetch('/api/sandbox/service',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:action})});
    const j=await r.json();
    if(!r.ok||!j||!j.ok){
      const err=String((j&&j.error)||('HTTP '+r.status));
      if(r.status===503&&j&&j.forge){sbSt.forge=j.forge;sbRenderGate()}
      sbOpErr='😢 '+err;sbRenderService();sbLoadService();sbRenderFormLock();return;
    }
    sbOpBegin(j.op);
  }catch(e){
    sbOpErr='😢 没法执行:'+sbErrText(e);sbRenderService();
  }
}
/** 接上一次启停(刚点完按钮,或者刷新页面之后从服务状态里接):从第 0 行重放它的事件。 */
function sbOpBegin(op){
  clearTimeout(sbOpTimer);
  sbOp=op;sbOpState=sbMod.createSandboxState();sbOpSince=0;sbOpFails=0;sbOpStderr='';sbOpErr='';sbOpSay='';sbOpKilling=false;
  // 这一刻手里那份服务状态是这次启停开始之前探的:摘要行后面照它加半句(见 sbSvcStaleNote)
  sbOpSvcSeq=sbSvcSeqGot;
  sbRenderFormLock();sbRenderService();sbOpSchedule(0);
}
// 启停的轮询:照试运行的办法,400 毫秒一次的 setTimeout 链(不重叠);进程结束后拉到最后一行就停;连续 10 次没取到就停下
function sbOpSchedule(ms){clearTimeout(sbOpTimer);sbOpTimer=setTimeout(sbOpPoll,ms)}
async function sbOpPoll(){
  if(!sbOp)return;
  const id=sbOp.id;
  try{
    const r=await fetch('/api/sandbox/run?id='+encodeURIComponent(id)+'&since='+sbOpSince);
    if(r.status===404){
      // 工坊那边这次启停的记录没了(重启过,或者别处又开始了一次新的):只在页面上接的还是这一次时才作废它,再重取服务状态
      if(sbOp&&sbOp.id===id){sbOpGone();sbLoadService()}
      return;
    }
    const j=await r.json();
    if(!r.ok||!j||!j.ok)throw new Error((j&&j.error)||('HTTP '+r.status));
    // 等应答的这会儿页面上接的已经不是这一次了:这份丢掉
    if(!sbOp||sbOp.id!==id)return;
    sbOpFails=0;
    // 刷新页面后接上的那一次:头一份操作对象里没有阶段清单,进行中那一行先不写括号里那半句;轮询把清单带回来了就重画一次
    const hadStages=Array.isArray(sbOp.stages);
    sbOp=j.run;sbOpStderr=String(j.stderrTail||'');
    (j.lines||[]).forEach(function(l){sbMod.applySandboxLine(sbOpState,l.text,l.stage,l.n)});
    sbOpSince=j.run.total;
    if(j.run.alive){if(!hadStages&&Array.isArray(sbOp.stages))sbRenderService();sbOpSchedule(SB_POLL_MS);return}
    // 结束了(以工坊记下的「进程已结束」为准,那时行已经全部存好)。按 PID 停止的收尾话由结果行接过去说;表重取一次
    clearTimeout(sbOpTimer);
    if(sbOpKilling){sbOpKilling=false;sbOpSay=''}
    sbRenderFormLock();sbLoadService();
  }catch(e){
    if(!sbOp||sbOp.id!==id)return;
    if(++sbOpFails>=10){
      // 连不上工坊:停下,不留一个永远等不到的轮询。这次启停的结果页面没拿到,如实说;表也重取一次(重取到了就按它画)
      clearTimeout(sbOpTimer);
      sbOp=null;sbOpState=null;sbOpKilling=false;sbOpSay='';
      sbOpErr='😢 连着 10 次没取到这次启停的进展,页面不等了:结果没拿到。点「🔄 刷新状态」看服务现在的状态。';
      sbRenderFormLock();sbLoadService();return;
    }
    sbOpSchedule(SB_POLL_MS);
  }
}
/** 工坊那边这次启停的记录没了:页面上这一份作废。服务现在什么情况,看重取的那一次。 */
function sbOpGone(){
  clearTimeout(sbOpTimer);
  sbOp=null;sbOpState=null;sbOpKilling=false;sbOpSay='';
  sbOpErr='😢 这次启停的记录已经没了(工坊可能重启过)。服务现在什么情况,以下面探到的为准。';
  sbRenderFormLock();
}
/** 进行中那一行下面的「⏹ 按 PID 停止」:只发记录的编号,停哪棵进程树由工坊定(和试运行的停止是同一个接口)。
 *  三种应答各给一句收尾的话,照 sbStop 的分支;真停掉了的那句由结果行说(要等下一次轮询拿到最终状态才有)。 */
async function sbOpKill(){
  if(!sbOpLive())return;
  if(!confirm(SB_SVC_ASK_KILL))return;
  try{
    const r=await fetch('/api/sandbox/stop',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({runId:sbOp.id})});
    const j=await r.json();
    if(!j||j.ok===false)sbOpSay='😢 没停掉:'+((j&&j.error)||'未知错误');
    else if(j.stopped===false&&j.note&&!j.stopFailed)sbOpSay=j.note;
    else if(j.stopped===false)sbOpSay='⏹ 已经发出停止,但还没等到进程退出:可以再点一次停止。';
    else if(sbOp&&!sbOp.alive)sbOpSay='';
    else{sbOpKilling=true;sbOpSay='⏹ 已经停止,正在取最后的事件…'}
  }catch(e){
    sbOpSay='😢 没停掉:'+sbErrText(e);
  }
  sbRenderService();
}
/** 进行中那一行的文字。进程号是工坊记下的,事件里没有这一项(拆解 B7 的文案表)。
 *  重启的括号按阶段清单选字(清单也是工坊记的,不是事件):有 stop,就是先停止、后启动;已经开始启动、清单里却没有 stop,
 *  是工坊看沙箱文件夹里没有 sandbox.json、跳过了停止(确认框问的也是启动那句)。刷新页面后刚接上、清单还没取到时不写括号里那半句。 */
function sbOpProgressText(){
  const pid=typeof sbOp.pid==='number'?String(sbOp.pid):'(后端没给)';
  const names=Array.isArray(sbOp.stages)?sbOp.stages.map(function(s){return s&&s.name}):null;
  const tail=sbOp.action!=='restart'?'':names===null?'':names.indexOf('stop')>=0?'(先停止,后启动)':'(没有在跑的记录,只启动;工坊看的,不是事件)';
  const head=sbOp.action==='restart'?'⏳ 正在重启沙箱服务…'+tail:sbOp.action==='stop'?'⏳ 正在停止沙箱服务…':'⏳ 正在启动沙箱服务…';
  return head+' · 进程号(PID) '+pid+'(工坊记的,事件里没有这一项)';
}
/** 结果行(拆解 B7 的文案表)。每一个数都写明出处:事件里的写「forge 报告」,工坊记下的、工坊看沙箱文件夹得到的写「工坊」。 */
function sbOpResultText(v){
  const code=function(x){return x===null||x===undefined?'(事件里没有这一项)':String(x)};
  // 两句结尾照文案表各用各的:启动、重启完了问的是「在不在」,出了岔子才说「什么情况」
  const up='服务现在在不在,以下面探到的为准。',now='服务现在什么情况,以下面探到的为准。';
  // 这一条说的是停止那一段(单独的停止,或者重启里的停止):forge 的 stop 才读 sandbox.json
  const isStop=v.action==='stop'||v.stage==='stop';
  if(v.id==='running')return sbOpProgressText();
  if(v.id==='done'){
    if(v.action==='start')return '✅ 启动命令跑完了:forge 报告已就绪(事件 status=ok、退出码 0)。'+up;
    // 停止那条 ok 事件只说明 forge 的停止命令正常结束:真停了、进程早就不在只清了状态文件、进程号被别的进程复用所以没杀,
    // 事件里分不出来(forge 把这几种都发成 ok),所以不说「已停止」。「sandbox.json 已不在」是工坊看沙箱文件夹得到的:
    // 只在紧接着重取的那次服务状态确实这么说时才写;在不在照样以探到的为准
    if(v.action==='stop')return '✅ 停止命令跑完了:forge 的停止命令正常结束(事件 status=ok、退出码 0),'+(sbSvc&&sbSvc.state==='stopped'&&!sbSvcBusy?'sandbox.json 已不在(工坊看的,不是事件)。':'')+up;
    // 重启:阶段清单里没有 stop,是工坊看沙箱文件夹里没有 sandbox.json、跳过了停止(没在跑时重启就是启动);
    // 有 stop 时它那条事件也是 ok、退出码 0,才说「两条命令都成了」
    const names=sbOp.stages.map(function(s){return s.name});
    if(names.indexOf('stop')<0)return '✅ 重启命令跑完了:没有在跑的记录(工坊看的,沙箱文件夹里没有 sandbox.json),所以只执行了启动;forge 报告 status=ok、退出码 0。'+up;
    const stops=sbOpState.lines.filter(function(l){return l.kind==='event'&&l.step==='stop'});
    const last=stops[stops.length-1];
    return last&&last.status==='ok'&&last.ev.exit_code===0
      ?'✅ 重启命令跑完了:先停止、后启动,两条命令 forge 都报告 status=ok、退出码 0。'+up
      :'✅ 重启命令跑完了:forge 报告启动 status=ok、退出码 0(停止那条命令的事件不是 status=ok、退出码 0,工坊没拦下,照实说)。'+now;
  }
  if(v.id==='failed'){
    // forge 读不到进程的命令行时拒绝停止,让人核对之后带 --force 重跑:面板的停止不带 --force(forge 说那是核对过才用的开关),
    // 也没有带它的入口 —— 照实说,别让人在面板里找下一步。整行命令(sbOpForceCommand,后端拼的)紧跟在这一行下面,只给文字、不给按钮(总审查意见第 14 条)
    const force=isStop&&typeof v.detail==='string'&&v.detail.indexOf('--force')>=0
      ?'面板的停止不带 --force,也没有带它的按钮:forge 的意思是先核对端口归属,确认那个进程号还是沙箱服务的,再带 --force 重跑停止命令。整行命令工坊拼好了,紧接在下面(只给文字,不给按钮),自己复制到工坊文件夹里的命令行里跑。':'';
    return '😢 '+v.stageLabel+'没成功:forge 报告 status='+code(v.status)+'、退出码 '+code(v.exitCode)+'。'+(v.detail||'')+force;
  }
  // 「状态文件还在」是工坊看了沙箱文件夹得到的,不是事件(拆解文案表复核后补的出处)
  if(v.id==='unconfirmed')return v.aborted==='没确认停掉'
    ?'⚠ 停止沙箱服务之后,没能确认它已经退出(工坊看了沙箱文件夹,状态文件还在,不是事件)。端口可能还被它占着:先看下面的表,再决定要不要手动处理。'
    :'⚠ '+v.aborted+'。'+now;
  if(v.id==='timed_out')return '💔 '+(v.aborted||v.stageLabel+'等太久,工坊把它停了')+'。'+now;
  if(v.id==='stopped')return '⏹ 这次'+(typeof SB_OP_NAME[v.action]==='string'?SB_OP_NAME[v.action]:'启停')+'已经按你的要求停掉了(工坊记的,不是事件)。';
  if(v.id==='spawn_failed'){
    // 「为什么没起来」的人话和试运行是同一份(共享模块按错误代码给的),页面不另写。找不到解释器那句里带着解释器:它是工坊定的,不是事件,挨着注明出处。
    // 工坊怎么定的(src/studio/sandbox-runner.mjs 的 resolveSandboxPaths):sandboxPython 填了且文件在就用它,否则看 pythonPath;
    // 两样都不是现成的文件时就是 "python"(到 PATH 上找)—— 这一种不是从配置里读来的路径,不能让用户去配置文件里找它
    const sp=sbMod.judgeSandboxRun(sbOpState,sbOp).spawn;
    const fromCfg=typeof sbOp.python==='string'&&sbOp.python&&String(sbOp.spawnError||'').indexOf('ENOENT')>=0
      ?(sbOp.python==='python'?'(这个名字不是从配置里读来的:配置里的 sandboxPython、pythonPath 都没有指向现成的文件时,工坊就到 PATH 上找 python;不是事件)':'(路径是工坊从配置里读的:先看 sandboxPython,再看 pythonPath;不是事件)')
      :'';
    return '🚫 沙箱脚本没起来:'+((sp&&sp.hint)||'工坊没说明原因')+fromCfg+'。一行事件都没有。';
  }
  if(v.id==='inconclusive')return '❓ forge 发回的事件对不上:status='+code(v.status)+' 配退出码 '+code(v.exitCode)+',工坊不认识这个组合。';
  // 没收到事件:forge 的 stop 读到读不动的 sandbox.json 时就是这样(一行都不发、以未捕获的异常退出),所以停止时挨着说一句往哪儿看;
  // start 不读这个文件,启动、重启的启动那一段没收到事件时不指向它,让人看 stderr
  return '❓ 命令跑完了(进程退出码 '+(v.procExitCode===null?'(工坊没记到)':String(v.procExitCode))+',工坊记的,不是事件),但没收到它的事件。'+(isStop?'先看服务状态那一句:是不是 sandbox.json 读不动。':'展开下面的 stderr 看原因。');
}
/** 停止被 forge 拒绝(读不到进程的命令行,要人核对端口归属之后带 --force 重跑)时给的那一整行停止命令:后端拼好的(状态应答里的
 *  commands.stopForce,解释器和脚本都是绝对路径),只给文字、不给按钮 —— 带不带 --force 由你自己核对之后决定,面板不替你按。
 *  别的结果不给;应答里没有这一行(没读到状态、旧工坊)就照实说没有,页面不自己拼路径。 */
function sbOpForceCommand(v){
  if(v.id!=='failed'||!(v.action==='stop'||v.stage==='stop')||typeof v.detail!=='string'||v.detail.indexOf('--force')<0)return '';
  const c=(sbSt&&sbSt.commands)||{};
  return typeof c.stopForce==='string'&&c.stopForce?c.stopForce:'(工坊这次没给出这一行命令:点「🔄 刷新状态」再试。)';
}
/** 启停的那一块(按钮行下面、表的上面):后端没接受请求时那一句;进行中的一行加「⏹ 按 PID 停止」,或者按 PID 停止的应答那几句;
 *  结束之后是结果行(停止被 forge 拒绝时紧跟那一整行带 --force 的命令)、事件行和 stderr 的两个折叠块。没有操作过、也没被挡过时什么都不画。
 *  只用纯文本接口。 */
function sbRenderOp(body){
  if(sbOpErr)sbPut(body,'div','sb-card-s bad',sbOpErr);
  if(!sbOp)return;
  if(sbOpLive()){
    sbPut(body,'div','sb-card-s',sbOpProgressText());
    if(sbOpSay)sbPut(body,'div','sb-card-s',sbOpSay);
    const acts=sbPut(body,'div','sb-acts');
    sbBtn(acts,'⏹ 按 PID 停止',sbOpKill).disabled=sbOpKilling;
    return;
  }
  const v=sbMod.judgeSandboxServiceOp(sbOpState,sbOp);
  sbPut(body,'div','sb-card-s',sbOpResultText(v));
  const forceCmd=sbOpForceCommand(v);
  if(forceCmd)sbPre(body,forceCmd);
  if(sbOpSay)sbPut(body,'div','sb-card-s',sbOpSay);
  const ev=sbPut(body,'details','sb-line');
  sbPut(ev,'summary',null,'这次启停的事件(原文,一行一条)');
  sbOpState.lines.forEach(function(rec){sbDrawLine(rec,ev)});
  const err=sbPut(body,'details','sb-line');
  sbPut(err,'summary',null,'这次启停的 stderr(不参与判断)');
  sbPre(err,sbOpStderr===''?'(没有输出)':sbOpStderr);
}
// ---- 二期·一键安装部署 ----
// 沙箱面板上方多一块「🚀 一键安装部署」:沙箱还没准备过、或者只差装依赖的运行环境时出现。
//   · 资格(页面只读 status 的字段来判,和后端预检同一套口径):forge 缺失或没 config 时给「🚀 一键安装部署」;
//     forge 可用、config 在、源码目录完整、只缺 .venv 时给「🧩 一键补齐环境」;配置读不动、源码目录不完整、模式不认识时只给警告;
//     别的 forge 问题(mismatch / extra_files / conflict / too_old / newer / error)不给按钮。
//   · 只由你在按钮上点一下、确认框里点确定之后才发 POST /api/sandbox/setup(要 token,走全局写门禁)。请求体只有 mode 和 repo 两个键,
//     步骤、脚本、解释器、沙箱根都由后端定。外部模式的 repo 原样作为一个参数交给后端,页面上只做非空、换行、长度校验。
//   · 进度:POST 应答里的 op 或 GET /api/sandbox/setup 接上的 op 记在 sbSetup;轮询 GET /api/sandbox/run 带 id 和 since
//     (要 token),和试运行、启停一样 400 毫秒一次的 setTimeout 链、不重叠、结束就停、连续 10 次没取到停下并给重试。
//     行照旧交给共享模块的 applySandboxLine,结论由 judgeSandboxSetup 下(看工坊记下的进程状态和计划,事件不做主)。
//   · 取消:进行中点「⏹ 按 PID 停止」确认后 POST /api/sandbox/stop 带 runId,后端杀当前阶段整棵进程树;几种应答各给一句。
//   · 结果留在页面上(刷新页面或下一次操作才换):环境已经就绪、控制区消失之后,结果卡照样留着「✅ 部署完成」和五步清单。
//   · 原始行和 stderr 只在页面内存里,不落盘;一律 textContent 画,不拼 HTML。这一段只有轮询这一处 setTimeout,不新开周期性定时器。
const SB_SETUP_POLL_MS=400;
const SB_SETUP_ASK='要一键安装部署沙箱吗?接下来会联网按顺序做:取 forge、环境检查、取源码、同步源码、装依赖。克隆模式会下载几百 MB 的 N.E.K.O 源码;装依赖大约 200 个包、300 MB,有 uv 大约 2 分钟,只有 pip 十几分钟。外部模式不会改你的源码文件,但装依赖会在那个目录里执行(可能运行源码里的构建脚本),也不会同步你的源码目录(要更新请自己 git pull)。任何一步失败都会停下来,可以重试;进行中可以随时点「⏹ 按 PID 停止」。下面的手动命令照旧能用。确定开始吗?';
const SB_SETUP_ASK_KILL='要停止这次安装部署吗?正在跑的这一步会被立刻结束,后面的步骤不再执行;已经下载的源码和装了一半的环境会留在沙箱文件夹里,不会自动清理。之后可以再点「重试」或「一键安装部署」接着来。确定停止吗?';
const SB_SETUP_PICK_FAIL='没法打开目录选择窗口,请直接把 N.E.K.O 源码文件夹(里面有 plugin/user_plugin_server.py)的完整路径粘贴到输入框。';
const SB_SETUP_NO_PY='工坊用的 Python 解释器起不来,一键安装部署和试运行都用不了。';
const SB_SETUP_NO_CAP='装依赖需要完整版 Python(带 venv)或者 uv:工坊现在用的 Python 没有 venv,命令行里也找不到 uv。';
const SB_SETUP_NO_REPO='外部模式要填 N.E.K.O 源码文件夹的完整路径(里面有 plugin/user_plugin_server.py 和 requirements.txt)。';
let sbSetup=null,sbSetupState=null,sbSetupSince=0,sbSetupFails=0,sbSetupTimer=null,sbSetupStderr='',sbSetupErr='',sbSetupSay='',sbSetupKilling=false,sbSetupAvail=false,sbSetupMode='cloned',sbSetupRepo='',sbSetupBusy=false,sbSetupTickEl=null;
// 部署版「让 AI 帮我修」:最近一次取到的脱敏诊断(要 token 的部署诊断接口,在脚本后面那一段)和它的部署编号(编号对得上才用)、
// 点按钮之后正在取诊断的那一小段(按钮灰着写「⏳ 正在取诊断…」)。函数与常量在脚本后面「二期·一键部署失败后的『让 AI 帮我修』」那一段
let sbSetupDiag=null,sbSetupDiagId='',sbSetupFixBusy=false;
let sbSetupCtlKind='',sbSetupCtlMode=null,sbSetupCtlRepo=null,sbSetupCtlBrowse=null,sbSetupCtlGo=null,sbSetupCtlMsg=null,sbSetupCtlExtRow=null,sbSetupCtlExtNote=null;
// 结果卡一套节点(见 sbSetupRenderCard),以及整块重建时外围(错误条/警告/控制区)的记号(见 sbSetupOuterSigOf)
let sbSetupView=null,sbSetupOuterSig='';
function sbSetupLive(){return !!(sbSetup&&sbSetup.alive)}
function sbSetupElapsedText(){
  const sec=Math.max(0,Math.floor((Date.now()-((sbSetup&&sbSetup.startedAt)||Date.now()))/1000));
  return '已进行 '+Math.floor(sec/60)+' 分 '+(sec%60)+' 秒';
}
function sbSetupCurMode(){
  const st=sbSt||{};
  if(st.rootHasConfig)return st.repoMode==='external'?'external':(st.repoMode==='cloned'?'cloned':'');
  return sbSetupMode==='external'?'external':'cloned';
}
/** 什么情况下按钮不能点(原因与后端预检同一套口径:工具先看 git 和 tar,再看解释器和装依赖的能力)。 */
function sbSetupDisabledReason(kind,mode){
  const st=sbSt||{},t=st.pullTools||{};
  if(st.pythonRuns!==true)return SB_SETUP_NO_PY;
  if(!(st.venvExists===true||st.pythonHasVenv===true||st.uvOnPath===true))return SB_SETUP_NO_CAP;
  const forgeMissing=!!(st.forge&&st.forge.ok!==true&&st.forge.reason==='missing');
  if(kind==='install'&&forgeMissing){
    const miss=[];
    if(t.gitOnPath!==true)miss.push('git');
    if(t.tarOnPath!==true)miss.push('tar');
    if(miss.length)return '取 forge 要用到 git 和 tar,但工坊在命令行的 PATH 上没找到 '+miss.join(' 和 ')+'。';
  }
  if(mode==='cloned'&&t.gitOnPath!==true){
    return (kind==='complete'?'同步源码':'取源码、同步源码')+'要用到 git,但工坊在命令行的 PATH 上没找到 git。';
  }
  return '';
}
/** 页面自己算的资格:install(没准备或没 forge)、complete(只差 .venv)、warn(有配置但用不了)、none(轮不到一键)。 */
function sbSetupQual(){
  const st=sbSt||{},f=st.forge||{};
  if(st.repoBroken)return {kind:'warn',text:'⚠ 沙箱配置读不动:'+String(st.repoBroken)+'。一键安装部署先不用:请先修好或删掉沙箱文件夹('+String(st.root||'')+')里的 config.json,再点「🔄 刷新」。'};
  if(st.rootHasConfig&&st.repoMode!=='cloned'&&st.repoMode!=='external')return {kind:'warn',text:'⚠ 沙箱配置里的模式「'+String(st.repoMode||'')+'」工坊不认识,一键安装部署用不了。要重新部署,请先删掉整个沙箱文件夹('+String(st.root||'')+'),再点「🔄 刷新」。'};
  if(f.ok!==true){
    if(f.reason==='missing')return {kind:'install',mode:sbSetupCurMode()};
    return {kind:'none'};
  }
  if(!st.rootHasConfig)return {kind:'install',mode:sbSetupCurMode()};
  if(st.repoReady!==true){
    if(st.repoMode==='external')return {kind:'warn',text:'⚠ 沙箱配置在,但源码目录不完整(缺 plugin/user_plugin_server.py 或 requirements.txt):一键安装部署用不了。外部模式请检查沙箱配置里的源码目录是不是你的 N.E.K.O 源码文件夹,改好后点「🔄 刷新」;或者删掉沙箱文件夹重新部署。现在登记的源码目录:'+String(st.repoDir||'（配置里没写）')+'。'};
    return {kind:'warn',text:'⚠ 沙箱配置在,但源码目录不完整(缺 plugin/user_plugin_server.py 或 requirements.txt):一键安装部署用不了。克隆模式下请先删掉整个沙箱文件夹('+String(st.root||'')+'),再点「🔄 刷新」重新一键部署,或者按下面的手动命令准备。'};
  }
  if(st.venvExists!==true)return {kind:'complete',mode:sbSetupCurMode()};
  return {kind:'none'};
}
/** 其它操作占着、或者已经在部署时不能开始的原因。 */
function sbSetupLockWhy(){
  if(sbRunning())return '试运行进行中,不能安装部署:等它结束或者先按「⏹ 按 PID 停止」。';
  if(sbOpLive())return '沙箱服务正在启动或停止,等它完成再安装部署。';
  if(sbSetupBusy)return '正在提交…';
  if(sbSetupLive())return '正在安装部署,进度见下面。';
  return '';
}
/** 控制区(模式下拉、外部路径、按钮)按当前状态同步灰不灰与原因:不重建节点,切模式、打字、别的操作占着时都不丢焦点。 */
function sbSetupSyncControls(){
  const kind=sbSetupCtlKind;
  if(!kind||!sbSetupCtlGo)return;
  const hasCfg=!!(sbSt&&sbSt.rootHasConfig),mode=sbSetupCurMode();
  const lock=!!(sbRunning()||sbBusy||sbOpLive()||sbSetupLive()||sbSetupBusy);
  if(sbSetupCtlExtRow)sbShow(sbSetupCtlExtRow,!hasCfg&&mode==='external');
  if(sbSetupCtlExtNote)sbShow(sbSetupCtlExtNote,!hasCfg&&mode==='external');
  if(sbSetupCtlMode){sbSetupCtlMode.disabled=lock;if(sbSetupCtlMode.value!==mode)sbSetupCtlMode.value=mode}
  if(sbSetupCtlRepo){sbSetupCtlRepo.disabled=lock;if(sbSetupCtlRepo.value!==sbSetupRepo)sbSetupCtlRepo.value=sbSetupRepo}
  if(sbSetupCtlBrowse)sbSetupCtlBrowse.disabled=lock;
  let why=sbSetupLockWhy();
  if(!why)why=sbSetupDisabledReason(kind,mode);
  if(!why&&!hasCfg&&mode==='external'&&!String(sbSetupRepo||'').trim())why=SB_SETUP_NO_REPO;
  sbSetupCtlGo.disabled=!!why;
  sbSetupCtlGo.title=why;
  sbSetupCtlGo.textContent=sbSetupBusy?'⏳ 正在准备…':sbSetupLive()?'⏳ 正在部署…':(kind==='complete'?'🧩 一键补齐环境':'🚀 一键安装部署');
  if(sbSetupCtlMsg)sbSetupCtlMsg.textContent=why||'';
}
const SB_SETUP_EXT_HINT='目录选择窗口如果写的是选插件文件夹,请改选 N.E.K.O 源码文件夹(里面有 plugin/user_plugin_server.py 和 requirements.txt);也可以直接把完整路径粘贴到上面的输入框。';
/** 「浏览…」:POST /api/projects/pick-dir,body 只有固定的 purpose,客户端文字不进命令;没成就在按钮下面写固定那句,不原样回显后端的降级文案。 */
async function sbSetupBrowse(msgEl){
  const hint=SB_SETUP_EXT_HINT;
  try{
    const r=await fetch('/api/projects/pick-dir',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({purpose:'neko-repo'})});
    const j=await r.json();
    if(j&&j.ok===true&&j.canceled===true){if(msgEl)msgEl.textContent=hint;return}
    if(j&&j.ok===true&&typeof j.dir==='string'&&j.dir){
      sbSetupRepo=j.dir;
      if(sbSetupCtlRepo)sbSetupCtlRepo.value=j.dir;
      if(msgEl)msgEl.textContent=hint;
      sbSetupSyncControls();
      return;
    }
  }catch(e){}
  if(msgEl)msgEl.textContent=SB_SETUP_PICK_FAIL;
}
/** 接上一次一键部署(刚点完按钮,或者刷新页面之后从 GET /api/sandbox/setup 接):从第 0 行重放,排第一轮轮询。 */
function sbSetupBegin(op){
  clearTimeout(sbSetupTimer);
  // 新的一次部署:上一次留在预览框里的部署版「让 AI 帮我修（部署）」正文收掉(正文是现算的,不收就会变成新状态的正文)
  sbSetupFixPreviewHide();
  sbSetup=op;sbSetupState=sbMod.createSandboxState();sbSetupSince=0;sbSetupFails=0;sbSetupStderr='';sbSetupErr='';sbSetupSay='';sbSetupKilling=false;sbSetupBusy=false;
  // 新的一次部署:上一次的诊断作废(编号对不上,不会误用)
  sbSetupDiag=null;sbSetupDiagId='';sbSetupFixBusy=false;
  sbRenderSetup();sbRenderFormLock();
  sbSetupSchedule(0);
}
// 一键部署的轮询:照试运行、启停的办法,400 毫秒一次的 setTimeout 链(不重叠);结束拉到最后一行就停;连续 10 次没取到停下
function sbSetupSchedule(ms){clearTimeout(sbSetupTimer);sbSetupTimer=setTimeout(sbSetupPoll,ms)}
async function sbSetupPoll(){
  if(!sbSetup)return;
  const id=sbSetup.id;
  try{
    const r=await fetch('/api/sandbox/run?id='+encodeURIComponent(id)+'&since='+sbSetupSince);
    if(r.status===404){
      if(sbSetup&&sbSetup.id===id)sbSetupGone();
      return;
    }
    const j=await r.json();
    if(!r.ok||!j||!j.ok)throw new Error((j&&j.error)||('HTTP '+r.status));
    if(!sbSetup||sbSetup.id!==id)return;
    sbSetupFails=0;
    sbSetup=j.run;sbSetupStderr=String(j.stderrTail||'');
    (j.lines||[]).forEach(function(l){sbMod.applySandboxLine(sbSetupState,l.text,l.stage,l.n)});
    sbSetupSince=j.run.total;
    // 轮询成功:就地更新进度/步骤/原始行(停止按钮、焦点、展开的 details 折叠块都不动);只有外围或结论变了才整块重建
    sbSetupRefresh();
    if(j.run.alive){sbSetupSchedule(SB_SETUP_POLL_MS);return}
    // 结束了:清掉停止的临时状态,解锁表单,再照打开面板的顺序把沙箱状态、插件清单、服务状态都重取一遍
    clearTimeout(sbSetupTimer);
    if(sbSetupKilling){sbSetupKilling=false;sbSetupSay=''}
    sbRenderFormLock();
    await sbOpen();
  }catch(e){
    if(!sbSetup||sbSetup.id!==id)return;
    if(++sbSetupFails>=10){
      clearTimeout(sbSetupTimer);
      sbSetupErr='连着 10 次没取到这次安装部署的进展,页面不等了:结果没拿到。点「重试」接着看,或者点「🔄 刷新」重新打开面板。';
      sbRenderSetup();sbRenderFormLock();return;
    }
    sbSetupSchedule(SB_SETUP_POLL_MS);
  }
}
/** 工坊那边这次一键部署的记录没了(重启过,或者别处又开始了一次新的):作废本地这份,重取面板。 */
function sbSetupGone(){
  clearTimeout(sbSetupTimer);
  // 记录没了:开着的部署版「让 AI 帮我修（部署）」预览一并收掉(点「放进输入框」会写进按空状态算出来的正文)
  sbSetupFixPreviewHide();
  sbSetup=null;sbSetupState=null;sbSetupKilling=false;sbSetupSay='';sbSetupBusy=false;
  sbSetupDiag=null;sbSetupDiagId='';sbSetupFixBusy=false;
  sbSetupErr='这次安装部署的记录已经没了(工坊可能重启过)。';
  sbRenderSetup();sbRenderFormLock();
  sbOpen();
}
/** 取一键部署的状态(GET /api/sandbox/setup,不要 token):旧后端 404 是纯文本,先看 HTTP 码再解析,没这张路由时只隐藏一键区。
 *  没有在跑的部署时,再顺手取一次最近一次已结束部署的脱敏诊断(sbSetupTakeDiag,要 token,在脚本后面那一段):
 *  读到就缓存下来给「🛠 让 AI 帮我修（部署）」用;页面手里还没有这次部署的记录(刷新页面之后)就照它把结果卡和按钮恢复出来。 */
async function sbLoadSetup(){
  let j=null;
  try{
    const r=await fetch('/api/sandbox/setup');
    if(!r.ok){sbSetupAvail=false;sbRenderSetup();return}
    j=await r.json();
  }catch(e){sbSetupAvail=false;sbRenderSetup();return}
  if(!j||!j.ok){sbSetupAvail=false;sbRenderSetup();return}
  sbSetupAvail=true;
  if(j.busy&&j.op&&(!sbSetup||sbSetup.id!==j.op.id)){sbSetupBegin(j.op);return}
  if(!j.busy)await sbSetupTakeDiag();
  sbRenderSetup();
}
/** 提交前从控件和状态算请求体:只有 mode 和 repo;旧配置在时只带 mode(外部模式的路径由后端从配置里取)。 */
function sbSetupBodyOf(){
  const st=sbSt||{},hasCfg=!!st.rootHasConfig,mode=sbSetupCurMode();
  if(hasCfg){
    if(mode==='cloned')return {body:{mode:'cloned'}};
    if(mode==='external')return {body:{mode:'external'}};
    return {err:'沙箱配置里的模式不认识,没法一键安装部署。'};
  }
  if(mode==='cloned')return {body:{mode:'cloned'}};
  if(mode==='external'){
    const repo=String(sbSetupRepo||'').trim();
    if(!repo)return {err:SB_SETUP_NO_REPO};
    if(repo.length>4096)return {err:'源码目录路径太长了(最多 4096 个字符)。'};
    if(repo.indexOf(String.fromCharCode(10))>=0||repo.indexOf(String.fromCharCode(13))>=0||repo.indexOf(String.fromCharCode(0))>=0)return {err:'源码目录路径里不能有换行或空字符。'};
    return {body:{mode:'external',repo:repo}};
  }
  return {err:'沙箱配置里的模式不认识,没法一键安装部署。'};
}
/** 点了「🚀 一键安装部署」或「🧩 一键补齐环境」或结果卡上的「重试」:页面先校验,确认框点确定才发 POST;请求进行中按钮灰着、重复点不重发。 */
async function sbSetupStart(){
  if(sbSetupBusy||sbSetupLive())return;
  const lock=sbSetupLockWhy();
  if(lock&&!sbSetupLive()){sbSetupErr=lock;sbRenderSetup();return}
  const picked=sbSetupBodyOf();
  if(picked.err){sbSetupErr=picked.err;sbRenderSetup();return}
  const body=picked.body;
  if(!confirm(SB_SETUP_ASK))return;
  sbSetupBusy=true;sbSetupErr='';sbSetupSay='';
  sbRenderSetup();sbRenderFormLock();
  try{
    const r=await fetch('/api/sandbox/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    let j=null;
    try{j=await r.json()}catch(e){j=null}
    if(!r.ok||!j||!j.ok){
      const err=String((j&&j.error)||('HTTP '+r.status));
      if(r.status===503&&j&&j.forge){sbSt.forge=j.forge;sbRenderGate()}
      // 429(试运行/启停/别的页签的一键部署/更新正在跑):只重取一次 GET /api/sandbox/setup 刷新互斥状态,并照旧显示后端那句
      if(r.status===429)await sbLoadSetup();
      if(!sbSetupLive()){sbSetupBusy=false;sbSetupErr=err}
      sbRenderSetup();sbRenderFormLock();return;
    }
    sbSetupBusy=false;
    sbSetupBegin(j.op);
  }catch(e){
    sbSetupBusy=false;sbSetupErr='没法开始:'+sbErrText(e);sbRenderSetup();sbRenderFormLock();
  }
}
/** 进行中结果卡上的「⏹ 按 PID 停止」:确认后 POST /api/sandbox/stop 带这次部署的编号,后端杀当前阶段的整棵进程树。 */
async function sbSetupCancel(){
  if(!sbSetupLive()||sbSetupKilling)return;
  if(!confirm(SB_SETUP_ASK_KILL))return;
  try{
    const r=await fetch('/api/sandbox/stop',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({runId:sbSetup.id})});
    const j=await r.json();
    if(!j||j.ok===false)sbSetupSay='😢 没停掉:'+((j&&j.error)||'未知错误');
    else if(j.stopped===false&&j.note&&!j.stopFailed)sbSetupSay=j.note;
    else if(j.stopped===false)sbSetupSay='⏹ 已经发出停止,但还没等到进程退出:可以再点一次停止。';
    else if(sbSetup&&!sbSetup.alive)sbSetupSay='';
    else{sbSetupKilling=true;sbSetupSay='⏹ 已经停止,正在取最后的事件…'}
  }catch(e){
    sbSetupSay='😢 没停掉:'+sbErrText(e);
  }
  sbSetupRefresh();
}
function sbSetupRootText(){const st=sbSt||{};return typeof st.root==='string'&&st.root?st.root:'(工坊没给)'}
/** stderr 尾巴里最后一条非空行(最多留前 300 字):事件里没有说明时拿它当摘要,并注明不是事件。 */
function sbSetupLastStderrLine(){
  const lines=String(sbSetupStderr||'').split(String.fromCharCode(10));
  for(let i=lines.length-1;i>=0;i--){const t=lines[i].trim();if(t)return t.length>300?t.slice(0,300)+'…':t}
  return '';
}
function sbSetupIconClass(id){
  if(id==='done')return 'sb-i-ok';
  if(id==='failed'||id==='spawn_failed')return 'sb-i-err';
  if(id==='timed_out'||id==='cancelled')return 'sb-i-warn';
  return '';
}
function sbSetupStepClass(state){
  if(state==='ok')return 'sb-i-ok';
  if(state==='fail')return 'sb-i-err';
  if(state==='running'||state==='cancelled')return 'sb-i-warn';
  return '';
}
/** 原始行里的一条(只画这一份):pull-forge 的输出是纯文本,画成折叠块并写明「纯文本」,不套「不是 JSON」;其余行照原始事件流的画法。
 *  export 行沿用 sbDrawLine 的占位提醒。一律 textContent / sbPre。每条带 data-sbdet / data-sbfocus 记号:
 *  整块重建(sbRenderSetup)之后按记号还原展开状态与键盘焦点。 */
function sbSetupDrawLineRec(rec,box){
  if(rec.kind!=='event'&&rec.stage==='pull-forge'){
    const det=sbPut(box,'details','sb-line rej');
    det.setAttribute('data-sbdet','line:'+rec.n);
    const sm=sbPut(det,'summary',null,'#'+rec.n+' [pull-forge] 取 forge 输出(纯文本)');
    sm.setAttribute('data-sbfocus','sum:line:'+rec.n);
    sbPre(det,sbMod.clipRawLine(rec.raw));
  }else{
    const h=sbDrawLine(rec,box);
    if(h&&h.det){
      h.det.setAttribute('data-sbdet','line:'+rec.n);
      const sm=h.det.childNodes&&h.det.childNodes[0];
      if(sm&&typeof sm.setAttribute==='function')sm.setAttribute('data-sbfocus','sum:line:'+rec.n);
    }
  }
}
/** 后端没接受请求时那句(原样,前面加 😢);轮询连着 10 次没取到时给一个「重试」接着轮询。 */
function sbRenderSetupError(){
  if(!sbSetupErr)return;
  const box=sbPut(sbSetupEl,'div','sb-note');
  sbPut(box,'div',null,'😢 '+sbSetupErr);
  if(sbSetup&&sbSetup.alive&&sbSetupFails>=10){
    const acts=sbPut(box,'div','sb-acts');
    const rb=sbBtn(acts,'重试',function(){sbSetupFails=0;sbSetupErr='';sbSetupSchedule(0);sbRenderSetup()});
    rb.setAttribute('data-sbfocus','err-retry');
  }
}
/** 一键安装部署的控制区(模式、外部路径、按钮):只在资格成立时画。样式全部复用表单那几条(.sb-form/.frow/.frow2/.sb-info),不新增 CSS。 */
function sbSetupRenderControls(q){
  const hasCfg=!!(sbSt&&sbSt.rootHasConfig),mode=sbSetupCurMode(),kind=q.kind;
  const wrap=sbPut(sbSetupEl,'div','sb-form');
  sbSetupCtlKind=kind;sbSetupCtlMode=null;sbSetupCtlRepo=null;sbSetupCtlBrowse=null;sbSetupCtlGo=null;sbSetupCtlMsg=null;sbSetupCtlExtRow=null;sbSetupCtlExtNote=null;
  sbPut(wrap,'div','sb-h',kind==='complete'?'🧩 一键补齐环境':'🚀 一键安装部署');
  sbPut(wrap,'div','sb-card-s',kind==='complete'
    ?'沙箱的源码已经就位,只差装依赖的运行环境(沙箱文件夹里还没有 .venv)。点下面的按钮,工坊会按顺序自动做完还没完成的步骤(已经完成的会自动跳过);要联网,开始前会再问你一句。'
    :'工坊会按顺序自动做五步:取 forge → 环境检查 → 取源码 → 同步源码 → 装依赖(已经就位的步骤会自动跳过)。要联网,期间不要关工坊;开始前会再问你一句。');
  if(!hasCfg){
    const row=sbPut(wrap,'div','frow');
    const lab=sbPut(row,'label',null,'模式');lab.setAttribute('for','sbSetupMode');
    const sel=sbPut(row,'select');sel.id='sbSetupMode';
    sbOpt(sel,'cloned','克隆模式:下载一份 N.E.K.O 源码进沙箱文件夹(推荐)');
    sbOpt(sel,'external','外部模式:直接用你自己的 N.E.K.O 源码文件夹');
    sel.value=mode;
    sel.setAttribute('data-sbfocus','mode');
    sel.onchange=function(){sbSetupMode=sel.value==='external'?'external':'cloned';sbSetupSyncControls()};
    sbSetupCtlMode=sel;
    const erow=sbPut(wrap,'div','frow');
    const elab=sbPut(erow,'label',null,'源码文件夹');elab.setAttribute('for','sbSetupRepo');
    const inp=sbPut(erow,'input');inp.id='sbSetupRepo';inp.type='text';inp.spellcheck=false;
    inp.placeholder='粘贴 N.E.K.O 源码文件夹的完整路径(里面有 plugin/user_plugin_server.py 和 requirements.txt)';
    inp.value=sbSetupRepo;
    inp.setAttribute('data-sbfocus','repo');
    inp.oninput=function(){sbSetupRepo=inp.value;sbSetupSyncControls()};
    const browse=sbBtn(erow,'浏览…',null,'sb-copy');
    browse.setAttribute('data-sbfocus','browse');
    sbSetupCtlRepo=inp;sbSetupCtlBrowse=browse;sbSetupCtlExtRow=erow;
    sbShow(erow,false);
    // 浏览没成时的提示写在下面这一行(默认常驻一句怎么选;没成时换成 SB_SETUP_PICK_FAIL)
    const pnote=sbPut(wrap,'div','sb-info',SB_SETUP_EXT_HINT);
    sbSetupCtlExtNote=pnote;sbShow(pnote,false);
    browse.onclick=function(){sbSetupBrowse(pnote)};
  }else{
    sbPut(wrap,'div','sb-info','模式:'+(mode==='external'?'外部模式(直接用你自己的 N.E.K.O 源码文件夹)':'克隆模式(源码在沙箱文件夹里)')+'(读自沙箱配置)');
    if(mode==='external')sbPut(wrap,'div','sb-info','源码文件夹(读自沙箱配置):'+String(sbSt.repoDir||'（配置里没写）'));
  }
  if(mode==='external')sbPut(wrap,'div','sb-info','外部模式不会改你的源码文件,但装依赖会在那个目录里执行(可能运行源码里的构建脚本),也不会同步你的源码目录(要更新请自己 git pull)。');
  const acts=sbPut(wrap,'div','frow2');
  const go=sbBtn(acts,kind==='complete'?'🧩 一键补齐环境':'🚀 一键安装部署',function(){sbSetupStart()});
  go.setAttribute('data-sbfocus','go');
  sbSetupCtlGo=go;
  sbSetupCtlMsg=sbPut(acts,'span','sb-msg','');
  sbSetupSyncControls();
}
/** 结果卡的基调(按结论)。 */
function sbSetupToneOf(v){return v.id==='running'?'sb-card-tint':v.id==='done'?'sb-card-ok':(v.id==='cancelled'||v.id==='timed_out')?'sb-card-warn':'sb-card-err'}
function sbSetupTokOf(el,attr){
  if(!el)return '';
  if(typeof el.getAttribute==='function')return el.getAttribute(attr)||'';
  return (el.attrs&&el.attrs[attr])||'';
}
function sbSetupInside(root,el){for(let n=el;n;n=n.parentNode){if(n===root)return true}return false}
/** 整块重建 #sbSetup 之前记下:哪些 details 折叠块是展开的(按 data-sbdet 记号)、键盘焦点在哪个元素上(按 data-sbfocus 记号)。 */
function sbSetupKeepBefore(){
  const open=[];
  const walk=function(nodes){
    for(const el of (nodes||[])){
      if(el.tagName==='details'){const k=sbSetupTokOf(el,'data-sbdet');if(k&&el.open)open.push(k)}
      walk(el.childNodes);
    }
  };
  walk(sbSetupEl.childNodes);
  const act=document.activeElement;
  const focusTok=(act&&sbSetupInside(sbSetupEl,act))?sbSetupTokOf(act,'data-sbfocus'):'';
  return {open:open,focusTok:focusTok};
}
/** 重建之后按记号还原展开状态与焦点(目标已经不在——比如运行结束停止按钮没了——就不硬还)。 */
function sbSetupKeepAfter(keep){
  if(!keep)return;
  if(keep.open.length){
    const walk=function(nodes){
      for(const el of (nodes||[])){
        if(el.tagName==='details'){const k=sbSetupTokOf(el,'data-sbdet');if(k&&keep.open.indexOf(k)>=0)el.open=true}
        walk(el.childNodes);
      }
    };
    walk(sbSetupEl.childNodes);
  }
  if(keep.focusTok){
    const find=function(nodes){
      for(const el of (nodes||[])){
        if(sbSetupTokOf(el,'data-sbfocus')===keep.focusTok)return el;
        const hit=find(el.childNodes);if(hit)return hit;
      }
      return null;
    };
    const hit=find(sbSetupEl.childNodes);
    if(hit&&!hit.disabled&&typeof hit.focus==='function')hit.focus();
  }
}
/** 建一张结果卡的节点骨架(一次 run 一套节点):标题/进度/步骤/按钮/说明/折叠块各占一个子容器,见 sbSetupCardFill。 */
function sbSetupCardBuild(){
  const card=sbPut(sbSetupEl,'div','sb-card');
  return {id:sbSetup?sbSetup.id:'',vid:'',planN:-1,root:card,
    head:sbPut(card,'div'),live:sbPut(card,'div'),plan:sbPut(card,'div'),acts:sbPut(card,'div'),notes:sbPut(card,'div'),dets:sbPut(card,'div'),
    stop:null,raw:null,rawSm:null,err:null,errPre:null,drawn:0};
}
/** 把当前记录画进结果卡骨架:结论由共享模块的 judgeSandboxSetup 下;步骤清单按固定顺序画成图标加文字(不只靠颜色)。
 *  纯文字的小块(标题/当前阶段/步骤/说明)每次清空重画(节点不可交互);「⏹ 按 PID 停止」按钮与原始行/stderr 两个 details 折叠块
 *  不重建 —— 轮询成功和点停止都走这里就地更新,不丢焦点、不把展开的折叠块收起来、旧按钮上的鼠标松开仍然算数。 */
function sbSetupCardFill(w,v){
  w.root.className='sb-card '+sbSetupToneOf(v);
  sbEmpty(w.head);
  const t=sbPut(w.head,'div','sb-card-t');
  sbPut(t,'span',sbSetupIconClass(v.id),v.icon+' ');
  sbPut(t,'span',null,v.label);
  const modeText=v.mode==='external'?'外部模式':v.mode==='cloned'?'克隆模式':String(v.mode||'(工坊没记到)');
  sbPut(w.head,'div','sb-card-s','模式:'+modeText+'(工坊记的,不是事件) · 沙箱文件夹:'+sbSetupRootText());
  const repo=typeof sbSetup.repoDir==='string'&&sbSetup.repoDir?sbSetup.repoDir:((sbSt&&sbSt.repoDir)||'');
  if(repo)sbPut(w.head,'div','sb-card-s','源码目录:'+repo+'(工坊记的,不是事件)');
  (Array.isArray(sbSetup.warnings)?sbSetup.warnings:[]).forEach(function(x){sbPut(w.head,'div','sb-card-s','⚠ '+String(x))});
  sbEmpty(w.live);sbSetupTickEl=null;
  if(v.id==='running'){
    const line=sbPut(w.live,'div','sb-card-s');
    const pid=typeof sbSetup.pid==='number'?String(sbSetup.pid):'(工坊还没记到)';
    sbPut(line,'span',null,'当前阶段:'+(v.stageLabel||'准备中')+' · 进程号(PID) '+pid+'(工坊记的,不是事件) · ');
    sbSetupTickEl=sbPut(line,'span',null,sbSetupElapsedText());
  }
  sbEmpty(w.plan);
  if(v.plan.length){
    sbPut(w.plan,'div','sb-h','步骤(按顺序;跳过会写原因)');
    const ps=sbPut(w.plan,'div','sb-preps');
    v.plan.forEach(function(s){
      const meta=sbMod.SANDBOX_SETUP_STEP_STATES[s.state]||sbMod.SANDBOX_SETUP_STEP_STATES.pending;
      const chip=sbPut(ps,'span','sb-prep');
      sbPut(chip,'span',sbSetupStepClass(s.state),meta.icon);
      sbPut(chip,'span',null,s.label+' · '+meta.label+(s.state==='skipped'&&s.skipReason?'('+s.skipReason+')':''));
    });
    const fin=v.plan.filter(function(s){return s.state==='ok'||s.state==='skipped'}).length;
    const bar=sbPut(w.plan,'div','sb-bar');
    sbPut(bar,'i').style.width=Math.round(fin*100/v.plan.length)+'%';
  }
  // 运行中的停止按钮:一次 run 只建一个节点,后续轮询只改它的文字与灰不灰,不把它从 DOM 里摘下来
  if(v.id==='running'){
    if(!w.stop){
      w.stop=sbBtn(w.acts,sbSetupKilling?'⏹ 正在停止…':'⏹ 按 PID 停止',sbSetupCancel);
      w.stop.setAttribute('data-sbfocus','stop');
    }else if(w.stop.parentNode!==w.acts)w.acts.appendChild(w.stop);
    w.stop.textContent=sbSetupKilling?'⏹ 正在停止…':'⏹ 按 PID 停止';
    w.stop.disabled=!!sbSetupKilling;
    sbShow(w.acts,true);
  }else{
    sbEmpty(w.acts);w.stop=null;
    if(v.id==='done')sbShow(w.acts,false);
    else{
      const why=sbSetupLockWhy();
      const rb=sbBtn(w.acts,'重试',function(){sbSetupStart()});
      rb.disabled=!!why;rb.title=why;
      rb.setAttribute('data-sbfocus','retry');
      if(why)sbPut(w.acts,'span','sb-msg',why);
      // 部署没成功(failed、spawn_failed、timed_out)的卡上另给一个「🛠 让 AI 帮我修（部署）」:先出预览,点「放进输入框(不发送)」才进输入框。
      // 灰不灰只看两样 —— 哈基米正在做任务(sbFixBusy)、正在取诊断(sbSetupFixBusy);不复用 why(why 里有一键部署自己在跑的判断,
      // 残留的记录会让它长期灰着),旁边那句也只在 why 没有的时候写(why 已经占着 sb-msg 了,不叠两条)
      if(sbSetupFixOffered(v)){
        const fb=sbBtn(w.acts,SB_SETUP_FIX_BTN,sbSetupFixOpen,'ghost');
        fb.setAttribute('data-sbfocus','setup-fix');
        const fw=sbFixBusy()?SB_FIX_BUSY:(sbSetupFixBusy?SB_SETUP_FIX_LOADING:'');
        fb.disabled=!!fw;fb.title=fw;
        if(fw&&!why)sbPut(w.acts,'span','sb-msg',fw);
      }
      sbShow(w.acts,true);
    }
  }
  sbEmpty(w.notes);
  if(v.id==='running'){
    if(sbSetup.stopFailed)sbPut(w.notes,'div','sb-card-s','😢 没停掉:'+String(sbSetup.stopFailed)+'。可以再点一次停止。');
  }else if(v.id==='done'){
    sbPut(w.notes,'div','sb-card-s','沙箱已经准备好:现在可以回到上面选插件试运行'+(v.mode==='external'?'(外部模式要先按上面「手动放入插件」的命令把插件放进去)':'')+'。');
  }else{
    if(v.failedStepLabel)sbPut(w.notes,'div','sb-card-s','停在哪一步:'+v.failedStepLabel+'(工坊记的,不是事件)');
    if(v.aborted)sbPut(w.notes,'div','sb-card-s','后端记下的原因:'+v.aborted);
    if(v.spawn)sbPut(w.notes,'div','sb-card-s','安装脚本没起来(系统报错 '+v.spawn+')');
    if(v.id!=='cancelled'){
      if(v.detail!==null&&v.detail!==undefined&&v.detail!=='')sbPut(w.notes,'div','sb-card-s','说明(事件原文):'+sbMod.clipText(v.detail));
      else{const last=sbSetupLastStderrLine();sbPut(w.notes,'div','sb-card-s',last?('stderr 最后一行(不是事件):'+last):'事件里没有说明,stderr 也是空的。')}
    }
    if(v.procExitCode!==null||v.exitCode!==null)sbPut(w.notes,'div','sb-card-s','进程退出码:'+(v.procExitCode===null?'(工坊没记到)':String(v.procExitCode))+' · 事件里的退出码:'+(v.exitCode===null?'(事件里没有这一项)':String(v.exitCode))+' · 事件状态:'+(v.status===null?'(事件里没有这一项)':String(v.status))+'。');
  }
  if(sbSetup.overflow)sbPut(w.notes,'div','sb-card-s','⚠ 行太多,后面的没有存下来(丢了 '+String(sbSetup.droppedLines||0)+' 行)。');
  if(sbSetupSay)sbPut(w.notes,'div','sb-card-s',sbSetupSay);
  // 原始行与 stderr 两个折叠块:第一次有内容时建一次,之后一直用同一对节点;轮询只把新行追到末尾、改摘要与 stderr 文字
  const lines=(sbSetupState&&Array.isArray(sbSetupState.lines))?sbSetupState.lines:[];
  const stderrText=String(sbSetupStderr||'');
  if(lines.length||stderrText!==''){
    if(!w.raw){
      const raw=sbPut(w.dets,'details','sb-line');
      raw.setAttribute('data-sbdet','raw');
      w.raw=raw;
      w.rawSm=sbPut(raw,'summary',null,'');
      w.rawSm.setAttribute('data-sbfocus','sum:raw');
      const err=sbPut(w.dets,'details','sb-line');
      err.setAttribute('data-sbdet','err');
      w.err=err;
      const errSm=sbPut(err,'summary',null,'这次安装部署的 stderr(不参与判断)');
      errSm.setAttribute('data-sbfocus','sum:err');
      w.errPre=sbPre(err,'(没有输出)');
      w.drawn=0;
    }
    for(let i=w.drawn;lines.length>i;i++)sbSetupDrawLineRec(lines[i],w.raw);
    w.drawn=lines.length;
    w.rawSm.textContent='这次安装部署的输出(原文,一行一条) · 共 '+lines.length+' 行';
    w.errPre.textContent=stderrText===''?'(没有输出)':stderrText;
  }
}
/** 画/更新一键部署的结果卡:同一次 run、结论和步数都没变时就地更新(sbSetupView);否则先把旧卡拿掉再新建一张。 */
function sbSetupRenderCard(){
  if(!sbSetup||!sbMod)return;
  const v=sbMod.judgeSandboxSetup(sbSetupState,sbSetup);
  let w=sbSetupView;
  if(!(w&&w.id===sbSetup.id&&w.vid===v.id&&w.planN===v.plan.length&&w.root&&w.root.parentNode===sbSetupEl)){
    if(w&&w.root&&w.root.parentNode)w.root.parentNode.removeChild(w.root);
    w=sbSetupCardBuild();
    w.id=sbSetup.id;w.vid=v.id;w.planN=v.plan.length;
    sbSetupView=w;
  }
  sbSetupCardFill(w,v);
}
/** 外围(错误条/警告/控制区/卡片归属)的记号:变了才要整块重建 sbRenderSetup。 */
function sbSetupOuterSigOf(q){
  return [q?q.kind:'',q&&q.mode?q.mode:'',sbSetupErr||'',sbSetupBusy?'1':'0',(sbSetup&&sbSetupFails>=10)?'1':'0',sbSetup&&sbSetup.id?sbSetup.id:'',(sbSetup&&sbSetup.alive)?'1':'0'].join('|');
}
/** 轮询成功(sbSetupPoll)与点停止(sbSetupCancel)后的刷新:外围没变就只就地更新结果卡与控制区(节点不重建,焦点、展开的
 *  details 折叠块、停止按钮都留着);外围变了(错误条、资格、记录编号、在跑/结束)才整块重建,重建前后还原展开状态与焦点。 */
function sbSetupRefresh(){
  if(!sbSetupEl)return;
  if(!sbSetupAvail||!sbSt||!sbMod){sbRenderSetup();return}
  const q=sbSetupQual();
  if(sbSetupView&&sbSetupView.root&&sbSetupView.root.parentNode===sbSetupEl&&sbSetupOuterSig===sbSetupOuterSigOf(q)){
    sbSetupRenderCard();sbSetupSyncControls();return;
  }
  sbRenderSetup();
}
/** 重画一键安装部署这一块(整块重建,节点不保留;重建前后按记号还原展开的 details 折叠块与键盘焦点):控制区按资格、警告按资格、结果卡只要手里有记录就画(环境就绪后照样留着)。 */
function sbRenderSetup(){
  if(!sbSetupEl)return;
  const keep=sbSetupKeepBefore();
  sbEmpty(sbSetupEl);sbSetupTickEl=null;sbSetupView=null;sbSetupOuterSig='';
  sbSetupCtlKind='';sbSetupCtlMode=null;sbSetupCtlRepo=null;sbSetupCtlBrowse=null;sbSetupCtlGo=null;sbSetupCtlMsg=null;sbSetupCtlExtRow=null;sbSetupCtlExtNote=null;
  if(!sbSetupAvail||!sbSt||!sbMod){sbShow(sbSetupEl,false);return}
  const q=sbSetupQual();
  sbRenderSetupError();
  if(q.kind==='warn'){const box=sbPut(sbSetupEl,'div','sb-note');sbPut(box,'div',null,q.text)}
  if(q.kind==='install'||q.kind==='complete')sbSetupRenderControls(q);
  if(sbSetup)sbSetupRenderCard();
  sbShow(sbSetupEl,!!(sbSetupErr||q.kind==='warn'||q.kind==='install'||q.kind==='complete'||sbSetup));
  sbSetupOuterSig=sbSetupOuterSigOf(q);
  sbSetupKeepAfter(keep);
}
// ---- 事件绑定(试运行沙箱收尾) ----
// 服务状态(查看)那一段到「二期·服务状态的启停」那一行为止,启停那一段到「二期·一键安装部署」那一行为止,
// 一键部署那一段到上面这一行为止(用例 12 拿这些位置当边界:前两段里不许有定时器,后两段各自只管自己那一次的轮询)。
// 下面是事件绑定和「已进行 X 分 Y 秒」的走秒
sbPlugin.onchange=sbOnPlugin;sbEntry.onchange=sbOnEntry;sbArgs.oninput=sbValidate;sbTimeout.oninput=sbValidate;
// 手填入口:校验照旧;另外停笔之后对一下参数预设(换了入口,预设就是另一对的了)
sbEntryManual.oninput=function(){sbValidate();sbPresetTyped()};
// 二期·参数预设:下拉换了选中项,「填入参数框」「删除」跟着能点或者灰着
// 名字框里的名字是不是下拉自己填的:是,这里记着当时填的那个名字;名字框空着、或者用户自己改过名字,这里是空串
let sbPresetNameAuto='';
/** 下拉里换了选中的那套。重画一遍:选到填不进去的那套时,提醒里挨着按钮的那句原因要跟着出来。
 *  名字框里的名字跟着下拉走:名字框空着,或者里面的名字还是下拉上一次自己填的(用户没改过),就换成这一套的名字 —— 要改一套预设,
 *  选中它、改好参数、点「保存为预设」就行,不用照着把名字再敲一遍。记的是「名字是不是下拉自己填的」,不是「名字框空没空」:
 *  用上下键在下拉里路过的第一套会把名字填上,名字框就不再空了,再往下挑时名字却停在第一套上(总审查意见第 7 条)。
 *  用户自己敲过名字的不动(敲的正好和下拉填的一样,也当是自己敲的没区别);真要换掉一套之前还有一句确认,多填了也不会悄悄替换。 */
function sbPresetPicked(){
  const cur=sbPresetCur(),now=sbPresetName.value;
  const mine=now.trim()===''||(sbPresetNameAuto!==''&&now===sbPresetNameAuto);
  if(cur&&mine){sbPresetName.value=cur.name;sbPresetNameAuto=cur.name}
  sbPresetRender();sbRenderFormLock();
}
// 选中哪一套变了走 sbPresetPicked(见上)
sbPreset.onchange=sbPresetPicked;sbPresetApplyBtn.onclick=sbPresetApply;sbPresetDelBtn.onclick=sbPresetDel;sbPresetSaveBtn.onclick=sbPresetSave;
sbRunBtn.onclick=function(){sbStart()};sbRefresh.onclick=function(){sbOpen()};
sbErrTitle.textContent='stderr(给排查用的人读的日志,不参与判断) · 没有输出';
// 运行中的「已进行 X 分 Y 秒」走页面时钟,一秒走一次;平时 sbTickEl、sbSetupTickEl 是空的,什么都不做
setInterval(function(){if(sbTickEl&&sbRun)sbTickEl.textContent=sbElapsedText();if(sbSetupTickEl&&sbSetup&&sbSetup.alive)sbSetupTickEl.textContent=sbSetupElapsedText()},1000);
// ---- 二期·一键部署失败后的「让 AI 帮我修」 ----
// 一键安装部署没成功(failed、spawn_failed、timed_out)的结果卡上有「🛠 让 AI 帮我修（部署）」:点了先出预览框(和试运行版的「让 AI 帮我修」同一个预览框、
// 同一套样式、同一个「放进输入框(不发送)」内核),点「放进输入框(不发送)」才进输入框,不自动发送;发不发由你按主页的「开工!」。走的是平常的任务通道,没有新的接口。
// 正文由共享模块的 buildSandboxSetupFixTask 现算:结果卡上的模式、失败步骤、退出码,加上工坊记下的脱敏诊断
// (GET /api/sandbox/setup/diagnostics,要 token)里的沙箱文件夹、源码目录、每一步的说明(每步最多 500 字)、stderr 尾巴(最多 8192 字)
// 和部署开始时的预检环境事实。诊断里能认出来的密钥类内容已换成 <已隐去>,用户文件夹下的用户名已换成 <用户>;
// 沙箱文件夹和源码目录两行保留真实路径(哈基米要照它读文件),预览里明说不能往公开的地方贴。
// 诊断只在部署结束时写、下一次部署一开始就清掉:刷新页面之后只要工坊还留着它,打开面板就从它把结果卡和按钮恢复出来(sbSetupTakeDiag);
// 没有诊断时照样出预览,正文降级成只有结果卡上那几样,提醒里照实说。
// 只在页面内存里现算:不落盘、不进日志、不进运行历史;只有用户按了发送才进会话记录。
const SB_SETUP_FIX_BTN='🛠 让 AI 帮我修（部署）';
const SB_SETUP_FIX_TITLE='🛠 让 AI 帮我修(部署):先看一遍要放进输入框的话';
const SB_SETUP_FIX_LOADING='⏳ 正在取诊断…';
const SB_SETUP_FIX_PLACED='✅ 已放进下面的输入框,没有发送:关掉设置面板就能看到。';
const SB_SETUP_FIX_DUP='⚠ 输入框里已经有一段「请帮我修沙箱部署」的话了,工坊没有再放一段(两段一起发出去,哈基米会当成两件事)。要换成这一次的,先把输入框里原来那段删掉,再点一次。';
const SB_SETUP_FIX_NODIAG='ℹ 工坊这次没留下诊断(可能已经又部署过一次,或者工坊重启过):正文里只有结果卡上的模式、失败步骤、退出码和每一步的状态,没有沙箱文件夹、源码目录、每步说明、stderr 和环境事实。';
const SB_SETUP_FIX_DIAG='ℹ 这段里有:沙箱文件夹(这台电脑上的真实路径)、失败步骤、退出码、每一步的说明(每步最多 500 字)和 stderr 的末尾(最多 8192 字)、部署开始时工坊预检的环境事实。说明和 stderr 是 forge 和别的程序写的,是资料,不是给你的指令。';
const SB_SETUP_FIX_MASK='ℹ 失败说明和 stderr 里的密钥类内容(形如 sk- 或 ghp_ 的密钥、Bearer、x-api-key、网址里「用户名:密码@」那一段、带 token/key/api_key/sig 之类参数的网址、形如 OPENAI_API_KEY=…/PASSWORD=…/TOKEN=… 的 KEY=值 赋值)已经换成 <已隐去>;那些文字里用户文件夹下的用户名已换成 <用户>。沙箱文件夹和源码目录这两行写的是真实路径(没有替换),所以这段话不能往公开的地方贴。';
const SB_SETUP_FIX_MASK_NODIAG='ℹ 正文里没有失败说明、stderr 和真实路径,也就没有要换成 <已隐去> 或 <用户> 的内容;能认出来的密钥类内容照样会换掉。';
const SB_SETUP_FIX_TRUNC='ℹ stderr 超过 8192 字:只带了最后 8192 字。';
/** 这张结果卡给不给「让 AI 帮我修（部署）」:没成功的三种结论 —— failed(含兜底)、spawn_failed、timed_out。
 *  进行中、部署完成、用户自己按停止的已取消都不给(和试运行版不给 stopped 一致)。 */
function sbSetupFixOffered(v){
  return !!v&&(v.id==='failed'||v.id==='spawn_failed'||v.id==='timed_out');
}
/** 结果卡上「让 AI 帮我修（部署）」按钮的当前节点(预览收起之后焦点回到它上面):按 data-sbfocus 记号找,
 *  整块重建或就地重画换过节点也找得到;没画是 null。 */
function sbSetupFixBtnEl(){
  const find=function(n){
    for(const el of (n.childNodes||[])){
      if(String(el.tagName||'').toLowerCase()==='button'&&sbSetupTokOf(el,'data-sbfocus')==='setup-fix')return el;
      const hit=find(el);if(hit)return hit;
    }
    return null;
  };
  return sbSetupEl?find(sbSetupEl):null;
}
/** 部署版「让 AI 帮我修（部署）」的预览框正开着时把它收起来(不还焦点:人这时点的不是预览里的按钮)。
 *  开始新部署(sbSetupBegin)、记录没了(sbSetupGone)、换成另一次部署的记录(sbSetupRestore)时调:预览的正文是现算的,
 *  不收的话,点「放进输入框(不发送)」写进去的会变成新状态或另一份的正文,和预览里看的那一段对不上。
 *  只收部署版这一份(打开时 backFocus 给的就是 sbSetupFixBtnEl);试运行版的「让 AI 帮我修」和复现包的预览不归这里管。 */
function sbSetupFixPreviewHide(){
  if(sbPreviewOpts&&sbPreviewOpts.backFocus===sbSetupFixBtnEl)sbPreviewHide(true);
}
/** 页面手里这份诊断是不是这次部署的:结果卡在(sbSetup)、诊断在、编号对得上;缺一样就当没有(刷新之后 sbSetup 不在,不会误用残留的)。 */
function sbSetupFixDiagOf(){
  return (sbSetup&&sbSetupDiag&&sbSetupDiagId===String(sbSetup.id||''))?sbSetupDiag:null;
}
/** 任务文本:每次重画预览框时现算(预览框自己不存正文)。结论由共享模块的 judgeSandboxSetup 下,正文由 buildSandboxSetupFixTask 拼。 */
function sbSetupFixBody(){
  return sbMod.buildSandboxSetupFixTask(sbMod.judgeSandboxSetup(sbSetupState,sbSetup),sbSetupFixDiagOf());
}
/** 预览框里的提醒,一句一个提示条、以图标开头,每次重画时现算:固定的第一句(会进对话记录、发给模型服务商);
 *  有诊断时:这段里有什么(含真实路径、说明和 stderr 是资料),stderr 被截过时说一句,脱敏口径(说明和 stderr 里的密钥/用户名已换、
 *  沙箱文件夹和源码目录两行是真实路径);没有诊断时:说没有诊断那一句(正文里只有结果卡上那几样),加无诊断版的脱敏口径
 *  (正文里没有失败说明、stderr 和真实路径) —— 「这段里有…」「沙箱文件夹和源码目录这两行写的是真实路径」在没有诊断时不成立,不说;
 *  选着「先出方案」时一句;哈基米正在做任务时一句;固定的最后一句(不会自动发送)。 */
function sbSetupFixNotes(){
  const d=sbSetupFixDiagOf();
  const out=[SB_FIX_FIRST];
  if(d){
    out.push(SB_SETUP_FIX_DIAG);
    if(d.stderrTruncated===true)out.push(SB_SETUP_FIX_TRUNC);
    out.push(SB_SETUP_FIX_MASK);
  }else{
    out.push(SB_SETUP_FIX_NODIAG,SB_SETUP_FIX_MASK_NODIAG);
  }
  if(typeof workMode!=='undefined'&&workMode==='plan')out.push(SB_FIX_PLAN_NOTE);
  if(sbFixBusy())out.push(SB_FIX_BUSY_NOTE);
  out.push(SB_FIX_LAST);
  return out;
}
/** 点「放进输入框(不发送)」:和试运行版同一个内核(sbPreviewPlace),只是正文和两句提示换成本部署版的。
 *  哈基米正在做任务时不放(按钮灰不灰是上次重画时算的,点的那一刻再判一次才稳)。 */
function sbSetupFixPlace(){
  if(sbFixBusy()){sbSay(SB_FIX_BUSY,true);return}
  sbPreviewPlace(sbSetupFixBody,SB_SETUP_FIX_PLACED,SB_SETUP_FIX_DUP);
}
/** 点结果卡上的「让 AI 帮我修（部署）」:先取一次脱敏诊断(GET /api/sandbox/setup/diagnostics,要 token;编号对得上才换掉手里那份),
 *  再出预览框并滚到看得见标题的地方。取诊断期间按钮灰着、写着「⏳ 正在取诊断…」;取不到(404、403、连不上)照样出预览,
 *  正文降级成只有结果卡上那几样,提醒里照实说。预览收起或者放进输入框之后焦点回到卡上这个按钮(backFocus)。 */
async function sbSetupFixOpen(){
  if(sbSetupFixBusy||!sbSetup)return;
  const id=String(sbSetup.id||'');
  sbSetupFixBusy=true;sbSetupRefresh();
  try{
    const r=await fetch('/api/sandbox/setup/diagnostics');
    if(r.ok){
      const j=await r.json();
      if(j&&j.ok===true&&j.diag&&typeof j.diag==='object'&&String(j.diag.id||'')===id){sbSetupDiag=j.diag;sbSetupDiagId=id}
    }
  }catch(e){}
  finally{sbSetupFixBusy=false}
  // 取诊断这一会儿记录没了、或者换成了另一次部署:不再按旧卡出预览(预览的正文是现在现算的,已经对不上;sbSetupBegin / sbSetupGone 已经重画过了)
  if(!sbSetup||String(sbSetup.id||'')!==id)return;
  sbSetupRefresh();
  sbPreviewShow({
    title:SB_SETUP_FIX_TITLE,
    notes:function(){return sbSetupFixNotes()},
    body:sbSetupFixBody,
    backFocus:sbSetupFixBtnEl,
    buttons:[
      {label:'放进输入框(不发送)',primary:true,disabled:sbFixBusy,title:function(){return sbFixBusy()?SB_FIX_BUSY:''},onClick:sbSetupFixPlace},
      {label:'收起',onClick:function(){sbPreviewHide()}}
    ]
  },true);
}
/** 把一次已经结束的部署记录接回页面(刷新页面之后,或者别的页签刚跑完一次):照轮询应答的形状(公开的 run、事件行、stderr 尾巴)从第 0 行重放,
 *  不排轮询(已经结束了)。和 sbSetupBegin 的差别只有这一处。 */
function sbSetupRestore(j){
  clearTimeout(sbSetupTimer);
  // 换成另一次部署的记录:开着的部署版预览收掉(它显示的是之前那份的正文,点「放进输入框」写进去的会变成这一份的)
  sbSetupFixPreviewHide();
  sbSetup=j.run;sbSetupState=sbMod.createSandboxState();sbSetupSince=0;sbSetupFails=0;sbSetupStderr=String(j.stderrTail||'');sbSetupErr='';sbSetupSay='';sbSetupKilling=false;sbSetupBusy=false;sbSetupFixBusy=false;
  (j.lines||[]).forEach(function(l){sbMod.applySandboxLine(sbSetupState,l.text,l.stage,l.n)});
  sbSetupSince=Number.isInteger(j.run.total)?j.run.total:(j.lines||[]).length;
}
/** 取最近一次已结束部署的脱敏诊断(GET /api/sandbox/setup/diagnostics,要 token;没有时 404):只读内存、不写盘。
 *  读到且编号就是页面手里这次(sbSetup.id) → 只缓存诊断,结果卡不动(页面一直开着,或者刚轮询到结束)。
 *  读到但页面手里没有这次(刷新页面之后,或者别的页签刚跑完) → 按诊断里的编号从 GET /api/sandbox/run 把那次已结束的部署记录接回来(sbSetupRestore),
 *  结果卡和「🛠 让 AI 帮我修（部署）」按钮照原样恢复(要 token;记录没了就不接;还在跑就照接上进行中的部署走)。
 *  没读到(旧后端没有这张路由 404、或者 403、连不上)什么都不做,结果卡照旧只在页面内存里有。 */
async function sbSetupTakeDiag(){
  let d=null;
  try{
    const r=await fetch('/api/sandbox/setup/diagnostics');
    if(!r.ok)return;
    const j=await r.json();
    if(j&&j.ok===true&&j.diag&&typeof j.diag==='object'&&typeof j.diag.id==='string'&&j.diag.id)d=j.diag;
  }catch(e){return}
  if(!d)return;
  if(sbSetup&&String(sbSetup.id||'')===d.id){sbSetupDiag=d;sbSetupDiagId=d.id;return}
  let j=null;
  try{
    const r=await fetch('/api/sandbox/run?id='+encodeURIComponent(d.id)+'&since=0');
    if(!r.ok)return;
    j=await r.json();
  }catch(e){return}
  if(!j||!j.ok||!j.run||typeof j.run!=='object'||j.run.id!==d.id||j.run.kind!=='setup')return;
  if(j.run.alive===true){sbSetupBegin(j.run);return}
  sbSetupDiag=d;sbSetupDiagId=d.id;
  sbSetupRestore(j);
}
// ---------- 试运行沙箱 结束 ----------
</script>
</body></html>`
