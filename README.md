# dsh-local-llm

本机 ollama 的桥。让 agent 像调 `web_search` 那样调本地模型——**零 API 花费**。

四个工具：

| 工具 | 干什么 | 默认模型 |
|---|---|---|
| `local_llm_status` | 看 ollama 通不通、装了哪些、谁占着显存 | — |
| `local_vision` | 看图（认字、认布局、读截图） | `qwen3-vl:4b` |
| `local_code` | 出代码草稿（毛坯，不直接交付） | `qwen2.5-coder:7b` |
| `local_summary` | 压缩长文本（日志、文档、聊天记录） | `qwen2.5-coder:7b` |

## 为什么需要这层

没有桥之前，调本地模型得手写：

```powershell
$b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($img))
$body = @{ model='qwen3-vl:4b'; prompt='...'; images=@($b64); stream=$false } | ConvertTo-Json
Invoke-RestMethod -Uri "http://127.0.0.1:11434/api/generate" -Method Post -Body $body ...
```

能跑，但每次重来一遍，而且没法在「看一眼这张图」这种自然意图里直接用上。
有了工具，就是一次函数调用。

## 先决条件

```powershell
# 1. 装 ollama 并拉模型（模型大小见上面的选型表）
ollama pull qwen3-vl:4b        # 识图，3.3 GB
ollama pull qwen2.5-coder:7b   # 代码 + 摘要，4.7 GB

# 2. 确认它起来了
curl http://127.0.0.1:11434/api/tags
```

显存小于 6 GB 的卡，`qwen3-vl:4b` 是唯一能全 GPU 跑的视觉模型；
8b 会有一半算力挤到 CPU 上（实测 47% / 53%），慢 4 倍以上。

## 装

克隆到任意目录（下称 `$PLUGIN`），再把它接进 DSH profile：

```powershell
$PLUGIN = "D:\plugins\dsh-local-llm"   # 换成你放的地方
git clone https://github.com/BLDT-36/dsh-local-llm $PLUGIN

# 1. junction 进 profile（Windows 用 Junction，无需管理员）
$nm = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules"
New-Item -ItemType Junction -Path "$nm\dsh-local-llm" -Target $PLUGIN -Force

#    macOS / Linux 用软链：
#    ln -s "$PLUGIN" ~/.dsh/profiles/desktop/node_modules/dsh-local-llm
```

2. 编辑 `~/.dsh/profiles/desktop/package.json`，两处各加一条：

```jsonc
{
  "dependencies": {
    "dsh-local-llm": "link:D:/plugins/dsh-local-llm"   // ← 你的实际路径
  },
  "dsh": {
    "profile": {
      "bundles": [ /* ...原有项... */ "dsh-local-llm" ]
    }
  }
}
```

3. 重启 DSH。工具列表里出现 `local_llm_status` 就成功了。

> 为什么不直接 `npm install`：DSH 的插件目录是本机路径，
> `link:` 协议 + junction 的组合能让 DSH 加载器把它当成普通依赖，
> 同时你改源码立刻生效，不用重新打包。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_LOCAL_LLM_URL` | `http://127.0.0.1:11434` | 换成远程推理机时用 |
| `DSH_LOCAL_LLM_VISION` | `qwen3-vl:4b` | |
| `DSH_LOCAL_LLM_CODE` | `qwen2.5-coder:7b` | |
| `DSH_LOCAL_LLM_TEXT` | `qwen2.5-coder:7b` | |

## 选型：为什么视觉用 4b 不是 8b

本机 RTX 3060 Laptop，**6144 MiB 显存，系统已占 3039 MiB**，实际可用约 3 GB。

| 模型 | 体积 | 实测 processor | 速度 |
|---|---|---|---|
| `qwen3-vl:4b` | 3.3 GB | **100% GPU** | 37～83 tok/s |
| `qwen3-vl:8b` | 6.2 GB | **47% CPU / 53% GPU** | 11.3 tok/s |
| `qwen2.5-coder:7b` | 4.7 GB | 19% CPU / 81% GPU | 13.5～37 tok/s |

8b 有一半算力被挤到 CPU 上，慢 4 倍以上，而识图任务 4b 已经够用
（实测能正确读出截图里 "Advanced settings" 标题和整段副标题文字）。
8b 留着，需要更强理解时手动传 `model: "qwen3-vl:8b"`。

**注意：这个表是在 RTX 3060 Laptop（6 GB）上量的。**
显存更大的卡，8b 能全量装下，那时候 8b 的慢速问题就不存在了，
可以自己传 `model` 试——本插件不替你挑，默认值只是这台机器的答案。

## ⚠️ 踩过的坑（本机实测，不是推测）

### 1. qwen3-vl 的 thinking 会吃光整个 token 预算

`num_predict` 给 20 / 30 / 60 / 120 / 200，**正文全部为空**，`done_reason=length`，
所有预算都被思考填满。给到 2000 才出正文（那时 thinking 约 1500 字符）。

本插件的处理：**先按调用方预算跑；若正文空且被截断，自动抬到 4000 重试一次**，
并在返回的脚注里标「正文空→已自动抬预算重试」。多花一次时间，但不会再给出空结果。

### 2. `think:false` 和 `/no_think` 对 qwen3-vl 无效

`/api/generate` 与 `/api/chat` 都试过，thinking 照样跑（52～231 字符不等）。
**别指望关掉它**，只能给足预算 + 把 thinking 从结果里剥掉（它对你没用，但耗时是真的）。

### 3. `qwen2.5-coder` 没有 thinking，所以摘要默认用它

`thinking=0`，正常出正文。写代码探针用它最稳。

同一个摘要任务（56 字报错日志，要「根因」）三模型对比：

| 模型 | 耗时 | thinking | 实际输出 |
|---|---|---|---|
| `qwen3-vl:4b` | 11.2 s | 1676 字 | **空的**（900 预算全被思考吃掉） |
| `qwen2.5-coder:7b` | **9.7 s** | 0 | 四条干净要点 |
| `qwen35-4b:32k` | 19.0 s | 0 | 把思考过程当正文吐出来，成垃圾 |

⇒ 摘要这种「短输入、短输出」的任务，thinking 是纯亏。
所以 `DSH_LOCAL_LLM_TEXT` 默认 `qwen2.5-coder:7b`，不是 qwen3-vl。

### 4. `qwen35-4b:32k` 会把思考过程写进正文

它没有 `thinking` 字段（日志里显示 0），但正文以 `Thinking Process:` 开头、
把「分析请求 → 分析输入 → 草稿 1 → 草稿 2 → 最终方案」整段吐出来。
**不要拿它做摘要或短答**，预算给多少它就说多少。

## 边界：它替不掉我

本地 4b/7b 的中文表达比云端模型差一个量级，**只会「看」和「抄」，不会「想」**。

- 认字、认布局、读截图 → 用它
- 出代码毛坯、正则、一次性脚本 → 用它，但输出要审
- 需要推理、判断美感、看懂复杂图表关系 → 别用它
- 要交付的代码 → 它出草稿，我改

用它的真正收益是**省上下文**，不是省钱：几十张图 / 几千行日志先让本地筛一遍，
只把结论拿进来。

## 测试

```powershell
cd $PLUGIN
npm run check   # node --check 四个文件
npm test        # 18 项：纯函数 + 工具契约 + 真实链路
```

服务没起时 `[3] 真实链路` 会跳过而不是失败。

## 它不做什么

- 不下载模型（那是 ollama 的事）
- 不碰云端 API，**零花费**，也不会把你的图或日志发出去
- 不做推理：4b/7b 只会看和抄，要判断力还是得用大模型

设计上它就是一个**前置过滤器**——把画几万 token 的图和几万行的日志先在这儿过一遍，
只把结论塞进对话。
