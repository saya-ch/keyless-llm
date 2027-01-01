# keyless-llm 只读体检报告

- 审计对象：`saya-ch/keyless-llm`，worktree 分支 `saya-ch/audit-keyless-llm-health`，HEAD `7bc2a7d`（与 `origin/master` 同步，审计基于最新 master 内容）。
- 审计日期：2027-01-01。
- 方式：通读全部源码（server.mjs 1399 行、lib/、scripts/ 14 个脚本、web/、docs/、6 个 workflow）+ 快照数据核对 + **离线实测**（`node --check`、test-gate 13/13 通过、test_protocols 以本地 mock 上游复现 15/17，两处失败均已定位根因；日志/状态机/failover/stream 默认值均用临时目录里的真实网关进程取证，未改动仓库任何源码，未产生上游请求）。

## 总体结论

**健康度：良好偏上（B+）。** 架构清晰（单进程、零依赖、协议 pivot 设计合理），CI 自动化闭环用心（发现→验证→巡检三层分工明确、快照幂等提交带并发竞争处理、CI 防误报阈值），密钥面干净（无泄漏）。主要短板集中在**「发现/巡检层的产出没有回到配置层」**：快照里 `suggestDead` 的死来源、`model_missing` 的死模型长期无人处理，README 数字与实现脱节，另有 2 个会影响可用性的运行时 bug（failover 选型、stream 默认值）和 1 个观测 bug（requests.log）。

---

## 一、架构与数据流

```
                     ┌─────────────────── 发现层（每日，GitHub Actions）───────────────────┐
  discover.yml (4:23 UTC)      discover-aggregators.yml (6:17)      discover-community.yml (7:17)
  agent 全网搜索                GitHub 聚合清单抓取                    Reddit/HN/V2EX/GitHub 社区动态
        │ candidates.json             │ candidates-aggregators.json        │ candidates-community.json
        └──────────────┬───────────────┴────────────────────────────────────┘
                       ▼
        validate-source.mjs 实测（三态：keyless / limited / not-keyless）
                       │ 不通过 → snapshots/rejected.json 黑名单（30 天 TTL，供三条线去重）
                       ▼
              人工收录 → providers.json（10 个来源定义，freeRule 声明免费判定）
                       ▲
  validate-source.yml（PR 硬门禁：改 providers.json 的 PR 必须实测通过）

                     ┌─────────────────── 巡检层（定时）───────────────────┐
  probe.yml (3:17 UTC)  → probe-sources.mjs → snapshots/status.json（failStreak / suggestDead 防误报）
  tools-check.yml (周一 5:00) → probe-tools.mjs → snapshots/tools.json（结构化 tool_calls 实测）

                     ┌─────────────────── 运行时（server.mjs，单进程）───────────────────┐
  启动: loadProviders → staticModels 注册 registry（key = <来源>/<模型>）
        refreshModels(true) 拉各来源 live /models 并入（TTL 30 分钟，MODELS_TTL）
  请求: 三协议入口（/v1/chat/completions、/v1/messages、/v1/responses）
        → 协议转换（pivot = OpenAI Chat；anthropic-messages / openai-responses / ai-horde / opencode 适配）
        → 模型解析 resolveKey（全名 / 裸名 / 后缀别名）
        → callWithRotation：auto=评分调度 scoreModel（健康度>TPS/TTFT>ctx>tools>冷却>空闲），
          普通=指定模型 + maxAttempts=2 转移；lib/gate.mjs 按来源限并发（3，罩到响应头为止）
        → 状态机 markResult：429→limited 600s（尊重 Retry-After）、403→blocked 3600s、5xx→limited 60s、
          其余 4xx→unknown 不误伤；「200 但空内容」单独 markEmpty
        → 两段超时（TTFT 12s / 总超时 30s，流式 75s）
  观测: /v1/status（控制台 10s 轮询）、/health、logs/proxy.log（JSON 行）、内存 requestLog
```

**数据流核对结论**：候选来源 → 探活 → 快照 → 模型目录这条链路本身是通的；但「快照 → 配置回写」这一段断链（见问题 1/9），快照只做记录不做动作。

---

## 二、CI 工作流核对

| workflow | 触发 | permissions | 并发 | 超时 | 失败告警 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| probe.yml | cron 3:17 UTC + push 改 providers.json | contents: write（push 快照必需） | group: probe，不取消 | 20min | ✗ 仅 `::error::` | 与 README 一致 ✓ |
| discover.yml | cron 4:23 UTC + 手动 | contents: write | group: discover | 30min | ✗ | 网关自举+自检写 summary，设计好 ✓ |
| discover-aggregators.yml | cron 6:17 UTC | contents: write | 独立 group | 20min | ✗ | **README 未记载** |
| discover-community.yml | cron 7:17 UTC + GITHUB_TOKEN | contents: write | 独立 group | 25min | ✗ | **README 未记载** |
| tools-check.yml | 每周一 5:00 UTC | contents: write | 独立 group | 20min | ✗ | bad verdict 只 console.warn，**CI 永远绿** |
| validate-source.yml | PR 改 providers.json + 手动 | contents: read ✓ | — | 15min | 门禁本身即告警 | ✓ 最小权限正确 |

- schedule 四条线 3:17/4:23/6:17/7:17 错峰 ✓；快照提交用「soft reset 到远端最新 + 重放 + 4 次重试」处理跨 workflow 并发竞争 ✓（probe.yml:70-81 及各 discover 同款）。
- CI 全部用 `node-version: "20"`，而 README 徽章与快速开始写 **Node 22+**（6 处 workflow vs README.md:9,38）——至少是不一致；若真依赖 22 特性则 CI 结果不可信。
- 无任何 workflow 跑测试：test-gate.mjs / test_protocols.mjs（离线、mock、零额度成本）不在 CI 里，测试腐化无人知晓（见问题 17）。

---

## 三、问题清单

严重度：🔴 高（影响可用性/运维闭环）· 🟡 中（功能缺陷/数据过期）· 🟢 低（打磨项）

### 🔴 H1 三个来源已连续失败 22~67 轮，`suggestDead` 没有任何机制响应
- 位置：`snapshots/status.json`（chat failStreak=22、opencode=59、aihorde=67，均 suggestDead=true）× `providers.json:156-184`（opencode/aihorde/chat `enabled: true`）
- 后果：probe 每天照常向死来源发请求（纯烧探测流程）；opencode 每天还要起网关、aihorde 每天白打 2 次异步任务；auto 调度仍会把它们排进候选（评分靠冷却压分，但 unknown 状态照样进池）。README:73 说 opencode「停用观察中」、README:85 说它「整体关闭」，配置却一直开着——已经互相矛盾两个多月。
- 建议：① 立即处置：复核后把 aihorde / opencode（以及 429 恒定的 chat）`enabled: false` 或删除；② 闭环：probe.yml 在校验快照后对 `suggestDead` 汇总，连续 N 天为真时自动开 issue（本仓库已有 github-actions[bot] 提交身份，开 issue 零成本）。

### 🔴 H2 定时任务失败/退化无告警
- 位置：全部 6 个 workflow；`scripts/probe-sources.mjs:253`（仅 `healthy===0 && dying.length` 才 exit 1——若全员失败但 failStreak 未到阈值，CI 仍绿）
- 后果：master 的快照链断了（token 失效、push 冲突、脚本异常）不会有任何人收到通知，全靠 GitHub 默认的失败邮件（对 scheduled workflow 不可靠）。
- 建议：每个 push 型 workflow 末尾加失败通知步骤（`if: failure()` 开 issue 或 IM webhook）；tools-check 的 `tools_rejected`/`model_missing` 汇总也应在 job summary 里显性告警而不是 console.warn。

### 🟡 M1 普通模式的失败转移按 LRU 选模型，不看健康度
- 位置：`server.mjs:277-287`（pickModel：`ordered.sort(lastUsedAt)` 后取首个）
- 证据（实测）：先让 ok-model 出过流量后请求 limited-model，第 2 次尝试会排到从未验证过的 blocked-model 之前——403 打满 maxAttempts 后客户端直接拿到 403；`scripts/test_protocols.mjs` 的「failover on 429」在带前置流量的完整跑法下确定性失败（15/17）。单请求隔离跑时侥幸命中 healthy 模型，掩盖了问题。
- 建议：pickModel 的候选排序复用 `scoreModel()`（auto 与普通模式统一），或至少在 `available()` 之上按 healthy > unknown 排序。一行级改动，可用性收益大。

### 🟡 M2 `/v1/chat/completions` 缺省 stream 语义违反 OpenAI 规范
- 位置：`server.mjs:923`（`const stream = body.stream !== false`）
- 证据（实测）：不带 `stream` 字段的请求返回 `Content-Type: text/event-stream`。OpenAI 协议缺省是非流式，标准 SDK（openai-python/js、多数 agent 框架）不发 stream 字段时会按 JSON 解析而失败。Anthropic（server.mjs:1010）与 Responses（1104）两个 handler 都是 `=== true`，唯独 OpenAI 入口反了。
- 建议：改为 `body.stream === true`。test_protocols 未覆盖缺省场景，修复时补一条用例。

### 🟡 M3 requests.log 永远不会被创建（实测证实）
- 位置：`server.mjs:1340-1360`——`log()` 与 `logReq()` 共用模块级 `logStream`；启动时 `log()` 先建了 proxy.log 的流，之后 `logReq()` 判 `!logStream` 恒假，请求记录全部追加进 proxy.log。实测运行日志目录只有 proxy.log（含 10 条 `requested/used` 记录），requests.log 不存在。
- 建议：拆成两个 stream 变量（或一个按名字缓存的 map）。

### 🟡 M4 refreshModels / probeModel 的 fetch 无超时
- 位置：`server.mjs:189`（refreshModels 逐来源拉 /models）、`server.mjs:380`（probeModel）。全项目只有 callUpstream 有两段超时，这两处裸 fetch。
- 后果：`/v1/models` 会 `await refreshModels()`（server.mjs:1206）——一个挂死的上游能把模型列表接口拖到 undici 默认超时（分钟级）；探测循环（`for ... await probeModel`）卡住后 `probing` 恒为 true，后续所有 /v1/probe 返回 busy 直到进程重启。
- 建议：两处加 `AbortSignal.timeout(10000)`。

### 🟡 M5 自己的并发闸会把模型误判进 600 秒冷却
- 位置：`server.mjs:718-721`（排队满 throw `UpstreamError(429, "provider_busy")`）→ `server.mjs:881`（catch 里统一 `markResult(key, 429)` → limited 600s）
- 后果：闸是按来源计的；单来源瞬时并发打满（3 在途 + 8 排队）时，auto 的每次尝试都会把「当次被跳过的模型」标成 429 冷却——最多 6 个模型白白冷却 10 分钟，加剧假性来源瘫痪。
- 建议：catch 里识别 `type === "provider_busy"`，跳过 markResult（或给 5~10 秒的微冷却）。

### 🟡 M6 models.catalog.json 停更两个月，且代码根本不读它
- 位置：`models.catalog.json`（generated_at=2026-10-25）× `server.mjs:43`（`catalogPath` 定义后全文无引用，仅 1 处）× `scripts/build_catalog.py:5-6`（硬编码 `C:/workspace/keyless-llm/raw`，且读的 `providers["opencode"]["models"]` 与仓库 providers.json 结构不同——它是一次性机器本地产物生成器）
- 建议：三选一：删除 catalog + catalogPath + build_catalog.py（若无消费方）；或接入 CI 定期重建并在 README 说明用途；或至少在文件头注明「静态快照，生成于某日，供参考」。

### 🟡 M7 静态模型清单过期，探测与 tools 巡检在烧死模型的额度
- 位置：`providers.json:13-29`（kilo 15 个 staticModels 中 9 个已 404）× `snapshots/tools.json`（model_missing×9：north-mini-code / dots-3-note / laguna-s / laguna-xs / flint / beam-free / xingchen / liquid / ovh Mistral-Nemo；tools_rejected×2：llm7/mistral-Nemo-Instruct-2407、ovh/Qwen2.5-VL-72B-Instruct）
- 后果：每周 tools-check 对已知 404 的模型白打请求；llm7 的 tools_rejected 未回写 `tools:false`，auto 准入判定（`KEYLESS_AUTO_REQUIRE_TOOLS`）拿不到实测结论。
- 建议：probe-tools 结果自动生成配置修订 PR（或 issue 列出应改项）；tools_rejected → `tools:false`、连续 model_missing → 移出 staticModels。

### 🟡 M8 README / docs 与实现不一致（六处）
1. `README.md:73`「合计 **7 个启用来源**」——providers.json 实为 **9 个 enabled**（缺 aihorde、opencode）；「免费模型 30+ 个」vs status.json 实测 53 free。
2. `README.md:73,85` opencode「停用观察中 / 整体关闭」vs `providers.json:156` enabled:true（见 H1）。
3. README 徽章与快速开始 **Node 22+** vs 6 个 workflow 全是 node 20。
4. `README.md:366` 控制台「没有构建步骤、没有 CDN 依赖——断网也照常打开」vs `web/index.html:8-9` 引用 **Google Fonts CDN**（media=print 异步、不阻塞渲染，断网仍可用，但「零 CDN」表述不实，且字体请求会把用户 IP 交给 Google）。
5. 自动化章节表格（README.md:250-255）只列 4 个 workflow，漏 discover-aggregators.yml 与 discover-community.yml（各自每天在跑、每天在提交）。
6. `README.md:56` `python scripts/make_lnk.py` 宣称生成 `C:\Users\<你>\Desktop\keyless-llm.lnk`——`scripts/make_lnk.py:10,82-84` 硬编码 `C:\Users\20655\Desktop\ccgo2dsapi.lnk` 作模板与输出路径，换台机器直接崩。另外 `docs/免鉴权大模型服务清单.md:89`「OpenCode 默认停用」也与 providers.json 不符。
- 建议：逐条对齐；「25/31」首屏截图与「7 个启用来源」等具体数字改为不随时间腐烂的表述（或注明「截稿时数据」）。

### 🟢 L1 provider_busy 之外的失败转移目标可能跨到「待验证」模型（与 M1 同根，auto 模式不受影响）
### 🟢 L2 responses 流的多工具调用会串参
- `server.mjs:600`：`response.function_call_arguments.delta` 一律映射 `tool_calls[0]`，忽略事件里的 `output_index/item_id`；上游一次流式返回多个 function_call 时参数会拼进第一个调用。上游实际很少这样发，低概率。
### 🟢 L3 authorize 非 timing-safe
- `server.mjs:1306-1310` 字符串 `===` 比较。仅监听 127.0.0.1，实际风险极低；换 `crypto.timingSafeEqual` 属一行加固。
### 🟢 L4 readJson 无请求体上限 + 解析失败静默变 `{}`
- `server.mjs:1324-1329`：超大 body 会吃内存（本机场景）；JSON 坏体静默变 `{}` 后仍会向上游发起空 messages 请求，白烧一次配额。建议限制 2MB 并对空 messages 直接 400。
### 🟢 L5 日志无轮转
- `logs/proxy.log` append-only 无限增长（requests.log 因 M3 根本没分开）。建议按天/按大小轮转，保留 N 份。
### 🟢 L6 launch.ps1 端口接管判定过宽
- `launch.ps1:58`：命令行含 `server\.mjs` 即可被 `Stop-Process -Force`——其它目录（含其它 worktree）的 server.mjs 实例会被误杀。建议匹配本仓库 Entry 的完整路径。
### 🟢 L7 discover-community 候选不剥 markdown 反引号
- `scripts/discover-community.mjs:56-62,68`：实测 candidates-community.json 里有尾随反引号的 base（``https://api.cheapestimagen.com/v1` ``），validate 会打错地址。extractUrls 剥 `,.)]` 但没剥 `` ` ``（discover-with-agent 的 extractLines 剥了）。
### 🟢 L8 测试断言过期且未进 CI
- `scripts/test_protocols.mjs:124`：查 `m.id === "limited-model"`，而 /v1/status 的 id 是 `mock/limited-model`——结构性永假；`:118` 的 failover 断言受 M1 影响。test-gate.mjs 13/13 通过。两者均为离线 mock、零额度，建议修好断言后挂进 probe.yml（或单独 test workflow）。
### 🟢 L9 spawn 死导入
- `server.mjs:13` import spawn 全文未用。

### 安全面核查结论（无泄漏）
- 出厂默认密钥是 16 字符 `sk-…` 公开常量，README:109/382 同值出现、控制台明文展示——设计如此（挡本机其它程序），非泄漏。
- `providers.json:176` aihorde `apiKey: "0000000000"` 是 AI Horde 官方文档公开的匿名 key，注释已写明；`server.mjs:646` 是 `p.apiKey || "0000000000"` 引用，非硬编码凭据（已做字节级核验）。
- workflow secrets（AGENT_API_KEY 等）全部走 `${{ secrets.* }}` 注入，未落盘；GITHUB_TOKEN 只喂给 GitHub API 搜索调用。
- 路径遍历：/vendor/ 白名单正则 + basename，URL 规范化后无法逃逸 ✓。XSS：控制台 11 处 innerHTML 槽位全部经 `esc()` 或静态串 ✓。SSRF：validate-source.mjs 会向候选 URL 发 POST 且无内网地址过滤，但候选产自 CI 侧 agent/聚合清单、runner 无内网价值——列为低风险纵深防御项（可加私网 IP 黑名单）。
- 历史提交未扫描（本次只读 HEAD 快照口径）；按需可另跑一次 history 扫描。
- 提示一句（非缺陷）：lib/opencode.mjs 的官方客户端指纹伪装属灰色地带，docs/opencode-free-lane.md 已如实披露来源与原理，风险自担的口径是清楚的。

---

## 四、数据新鲜度核对

| 数据 | 最新时间 | 评价 |
| --- | --- | --- |
| snapshots/status.json | 2026-12-31 11:16 UTC（审计前 1 天） | ✓ 新鲜，env=ci 标注 ✓ |
| snapshots/tools.json | 2026-12-28 | ✓ 新鲜，但结论未回写 providers.json（M7） |
| snapshots/rejected.json | 2026-12-31 | ✓ 30 天 TTL 去重生效 |
| candidates*.json ×3 | 2026-12-31 | ✓ |
| models.catalog.json | **2026-10-25** | ✗ 停更 2 个月，且代码零引用（M6） |
| providers.json staticModels | 含 9 个已 404 模型 | ✗ 过期（M7） |
| README 数字（7 来源/30+ 模型/25-31 截图） | — | ✗ 与 status.json（9 enabled/53 free）脱节（M8） |

---

## 五、维护建议

### 立即（一次小 PR 能做完）
1. 处置 H1：aihorde / opencode / chat 置 `enabled:false`（或删除），providers.json 顶部加一行「来源处置记录」注释。
2. 修 M1（pickModel 用 scoreModel 排序）+ M2（stream 默认值）+ M3（requests.log）+ M4（两处 fetch 超时）+ M5（provider_busy 不进冷却）——五个都是小 diff。
3. README 对齐 M8 六处；顺带把 Node 版本口径统一（CI 升 22 或 README 降 20）。
4. 删除或接活 models.catalog.json（M6）。

### 短期（1~2 周）
5. 给 6 个 workflow 加失败告警：`if: failure()` 步骤开 issue（标题带 workflow 名 + run id），H2 闭环；probe.yml 对 `suggestDead` 连续 N 天的来源自动开处置 issue（H1 的自动化版）。
6. tools-check 结果回写链路（M7）：issue 或自动 PR 修订 providers.json。
7. 把 test-gate + test_protocols（修好 L8 断言）挂进 CI——纯离线 mock，零额度零成本，防测试再腐化。
8. 加一个轻量 `test.yml`（或并入 probe.yml）：`node --check server.mjs` + 两个测试文件。

### 中期（节奏性维护）
9. staticModels 自动修剪：probe 连续 K 轮 model_missing 的模型从 staticModels 摘除，做成每月一次的「修剪 PR」。
10. 日志轮转 + 服务器侧观测：proxy.log 已是结构化 JSON 行，不需要任何埋点即可直接分析（例：`jq -r 'select(.level=="warn") | .msg' logs/proxy.log | sort | uniq -c | sort -rn`）——符合「用量观测走服务器侧」的既有口径；README 故障排查节可补两条 jq 命令。
11. 发布流程：目前 master 直接可用，无 tag/release；建议每次大改打 `v*` tag + GitHub Release（README 徽章带版本），让「launch.ps1 下载即用」有稳定锚点。
12. 每周 digest：把三条 discover 线 + probe + tools 的快照汇总成一条周报 issue（git log 已经全是机器提交，人只看 digest），替代逐 commit 复核。

---

## 附：已排除的疑点（避免后人复查）

- `server.mjs:646` 与 `lib/opencode.mjs:100` 在文本工具输出中呈现为脱敏占位符，经字节级核验分别为 `p.apiKey || "0000000000"`（公开匿名 key 引用）与 `V2_COMPLETION_LIMIT` 常量引用，均非密钥。
- `/v1/status` 不回显密钥（server.mjs:1288-1294 只返回 required/builtin 布尔）✓；requestLog 只存元信息不存 prompt/响应体 ✓（server.mjs:77-84）。
- gate.mjs 两条路径（fetch 抛错 / 正常响应头）都正确 release，无槽位泄漏；test-gate 13/13 实测通过。
- 快照 push 竞争处理（soft reset + 4 次重试）逻辑正确，且各 discover 线只读 rejected.json 避免写冲突的设计到位。

---

## 执行记录（2027-01-01，「立即」档已实施）

分支 `maintenance/immediate-tier`（自 master 7bc2a7d 切出），逐项提交，未 push、未开 PR。

| 提交 | 内容 |
| --- | --- |
| docs: 只读体检报告 | 本报告入库 |
| fix(providers) H1 | chat / opencode / aihorde 置 enabled:false，providers.json 顶部新增 `_dispositionLog` 处置记录（2026-12-31 口径） |
| fix(gateway) M1 | pickModel 转移目标排序改用 scoreModel（与 auto 同一套健康度评分，空闲分保留轮转效果） |
| fix(gateway) M2 | /v1/chat/completions 缺省 stream 改 `=== true`（OpenAI 规范默认非流式），recordRequest 的 stream 字段同步对齐，test_protocols 补缺省用例 |
| fix(gateway) M3 | logReq 独立 requests.log 流（openLog 助手），不再与 proxy.log 共用 |
| fix(gateway) M4 | refreshModels / probeModel 两处 fetch 加 `AbortSignal.timeout(10000)` |
| fix(gateway) M5 | callWithRotation catch 识别 `provider_busy` 跳过 markResult，避免本网关并发闸把模型级联标进 600s 冷却 |
| chore M6 | 删除 models.catalog.json、scripts/build_catalog.py、server.mjs 的 catalogPath 配置与 FREE_NOSUFFIX 死常量 |
| docs(readme) M8 | 六处口径对齐 + launch.ps1 提示语 |
| test L8 | test_protocols 状态机断言改按 model 字段匹配（原断言结构性永假） |

**两项决策的理由**：
- **Node 版本选「README 降到 20」**：仓库代码未使用任何 Node 22 独有 API（fetch、AbortSignal.timeout、structuredClone 在 20 均可用），CI 六个 workflow 已在 node 20 上稳定跑了两个多月（快照每天都在提交）；统一到 20 让文档与 CI 承诺一致。反向升 CI 到 22 反而制造「用户环境 ≠ CI 环境」的回归面，没有对应收益。
- **M6 选「删除」**：models.catalog.json 自 2026-10-25 停更、代码零引用（catalogPath 定义后全文无使用），README 也从未提及；唯一生成器 build_catalog.py 硬编码作者机器专属路径且读取的是另一套 providers.json 结构，没有「接活」价值。相关概念常量 FREE_NOSUFFIX 在 server.mjs 中同样零引用，一并清理。

**验证结果（2027-01-01，本地 mock 上游，零上游流量）**：
- `node scripts/test-gate.mjs`：13/13 通过。
- `node scripts/test_protocols.mjs`：**18/18 通过**（修复前 15/17）——新增 `openai default non-stream` PASS；原失败的 `failover on 429`（M1 生效）与 `state machine limited`（L8 断言修正）转 PASS。
- M3 旁证：测试运行日志目录出现独立的 requests.log（10 条请求记录），proxy.log 中请求记录为 0 条。
- `node --check server.mjs` 通过。
