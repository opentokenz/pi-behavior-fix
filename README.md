# pi-behavior-fix

Pi 1.10+ 的轻量模型行为纠正插件。它只观察实际工具活动与可见回复，通过可配置的外部评审模型发现执行偏差，并在下一次模型请求中注入简短的行为反馈；执行期间提供 14 次顶层调用无可见进展提醒。插件不修改系统提示词，不进行确定性评分、规则匹配或完成门禁，所有反馈仅为请求级临时注入，不写入会话历史或模型上下文；TUI 中仅追加一条显示用的通知记录。

## 使用

```sh
# 临时加载
pi -e ./src/index.ts

# 安装本地包
pi install /absolute/path/to/pi-behavior-fix

# 安装 GitHub 版本
pi install git:github.com/opentokenz/pi-behavior-fix

# 关闭行为纠正反馈（保留记录，不提醒、不调用评审）
pi --behavior-fix off

# 外部评审（默认同主模型、同实际 thinking）
pi --behavior-judge-model same --behavior-judge-thinking same

# 独立配置评审模型及 thinking（provider/model-id 按本机模型注册填写）
pi --behavior-judge-model magpie/opencode-go/deepseek-v4.1-flash --behavior-judge-thinking high

# 仅关闭外部评审，保留进度提醒和 TUI 通知
pi --behavior-judge-model off

# 每次评审之间的实际操作数（默认 20）
pi --behavior-judge-after 30

# 每轮评审护栏（默认最多 10 次、累计 100000 Token；0 表示不限制）
pi --behavior-judge-max-reviews 10 --behavior-judge-token-budget 100000
```

### 交互命令

- `/b-fix` 或 `/b-fix status`：显示当前开关、评审模型与 thinking、全局/项目规则文件配置状态、最近一轮操作统计与最近 5 轮评审结果。
- `/b-fix model`：交互选择外部评审模型（same、off 或 Pi 可用模型）及其支持的 thinking 档位，全局保存到 Pi agent 目录的 `behavior-fix-settings/judge.json`（`0600`），从下一次用户任务起生效。显式设置的非默认 `--behavior-judge-model` / `--behavior-judge-thinking` 启动参数优先于保存值。
- `/b-fix off`：在当前会话关闭进度提醒、外部评审和 TUI 反馈通知，保留评审记录。
- `/b-fix on`：恢复反馈；外部评审仍受模型配置控制（`off` 时不会调用）。

`on` / `off` 仅在本轮空闲时允许切换，并记录在当前会话分支，从下一次用户消息起生效；新会话默认由 `--behavior-fix` 决定。

## 规则配置（提示词）

规则就是发给评审模型 `rules` 字段的提示词文本，不会作为确定性规则执行。每个用户任务开始时读取一次，修改后从下一个用户任务起生效。

- 全局规则：`<agentDir>/behavior-fix-settings/rules.md`（Pi 默认 `~/.pi/agent/behavior-fix-settings/rules.md`）
- 项目规则：`<当前工作目录>/.pi-behavior-fix/rules.md`

另外，agent 目录中被 Pi 加载的 `AGENTS.md` / `CLAUDE.md` 也会并入全局规则；项目目录的 `AGENTS.md` 不会发送给评审模型。两个规则文件均为原文 Markdown/文本，单文件上限 16 KiB，超限或读取失败会在下一轮开始时提示并忽略该文件。

优先级：用户当前直接、明确的请求 > 项目规则 > 全局规则。

## 工作方式

- 每个用户任务开始时创建一次观察记录，只统计已执行的顶层操作；嵌套子工具调用合并计为一次，失败的调用计入操作与错误统计，未实际执行（无 duration）的调用单独计数。
- 可见进度提醒：连续 14 次顶层操作没有可见文本更新时，在下一个工具结果后追加一条简短进度提醒；可见回复会重置计数。该提醒不要求模型重新请求授权或停止任务。
- 外部评审：默认每 20 次实际操作后台评审一次；捕获最近至多 60 条事件（工具名与状态、重复调用标记、可见回复截断到 1600 字符）。同一轮最多 1 个在途评审，新一轮按默认阈值继续，超出 `max-reviews` 或 Token 预算后停止发起；单次评审超时 60 秒，超时/传输/响应格式异常最多重试一次，支持从说明文字中提取 JSON 并截断超长字段。
- 评审输入包含规则提示词、当前用户请求的截断脱敏摘要（最多 800 字符，脱敏常见凭据并截断）以及上述工具事件证据，不发送工具参数或结果、thinking、完整用户原始消息或项目文件内容。摘要仅用于判断授权与目标，仍可能因证据不足返回 null。
- 有充分证据的评审结果（score / findings）在下一次模型请求中作为尾缀附加到最后一个工具结果或最后一条用户消息；不改变 system prompt，不写回会话历史。相同类别的问题在本轮只投递一次，其余重复项合并计数（`mergedFindings`）；未能在结算前返回的评审会在下一用户任务中作为“历史行为参考”最多投递一次。
- 在 TUI 中，当出站请求确认包含行为反馈时，向会话追加一条 `pi-behavior-fix/notice-v1` 自定义记录，并在聊天区渲染成独立消息块：醒目列出本轮触发的问题及简短的进度提示（最多 3 项，超出可查看 `/b-fix status`）。该记录不参与模型上下文，随会话保存，重新打开会话仍可在聊天记录中看到。

### 记录

会话中追加以下 custom entries：`pi-behavior-fix/review-v1`（每轮操作统计、评审与护栏计数）、`pi-behavior-fix/late-judgment-v1`（后台迟到评审）、`pi-behavior-fix/judgment-delivery-v1`（历史反馈投递标记）、`pi-behavior-fix/notice-v1`（TUI 行为反馈通知，仅用于聊天区显示，不参与模型上下文）、`pi-behavior-fix/feedback-v1`（会话级 on/off 设置）。

用户本轮直接、明确的请求优先于任何规则或评审建议；反馈不会扩大权限或覆盖宿主安全限制。

## 开发

```sh
npm run typecheck
npm test
```

要求 Node >= 22.18。
