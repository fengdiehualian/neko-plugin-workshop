// ---------- 常见服务商预设(小白一键填) ----------
// 只填服务商地址——模型 ID 不代填(各人账号可用模型不同,填错反被连接测试拦下);
// 模型名照官网文档填,协议保持默认(OpenAI 兼容)即可,页面有引导
// 地址/协议是各服务商公开稳定值;keyUrl 供用户去官网领密钥、查模型名
export const PROVIDER_PRESETS = [
  { id: "deepseek", label: "DeepSeek", protocol: "openai", baseURL: "https://api.deepseek.com/v1", keyUrl: "https://platform.deepseek.com/api_keys", keyHost: "platform.deepseek.com" },
  { id: "zhipu", label: "智谱 GLM", protocol: "openai", baseURL: "https://open.bigmodel.cn/api/paas/v4", keyUrl: "https://open.bigmodel.cn/usercenter/apikeys", keyHost: "open.bigmodel.cn" },
  { id: "moonshot", label: "Kimi 月之暗面", protocol: "openai", baseURL: "https://api.moonshot.cn/v1", keyUrl: "https://platform.moonshot.cn/console/api-keys", keyHost: "platform.moonshot.cn" },
  { id: "qwen", label: "通义千问", protocol: "openai", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1", keyUrl: "https://bailian.console.aliyun.com/?apiKey=1", keyHost: "bailian.console.aliyun.com" },
  { id: "siliconflow", label: "硅基流动", protocol: "openai", baseURL: "https://api.siliconflow.cn/v1", keyUrl: "https://cloud.siliconflow.cn/account/ak", keyHost: "cloud.siliconflow.cn" },
  { id: "openrouter", label: "OpenRouter", protocol: "openrouter", baseURL: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/keys", keyHost: "openrouter.ai" },
]
