# Acedemic Assistant 本机 MCP 1.3（22 个工具）

随 Acedemic Assistant v1.0.20 发布。使用官方 TypeScript MCP SDK 的 stdio 服务。桌面程序持有登录会话，MCP 通过当前用户的本地管道访问应用。每次启动都会更换管道名称和访问密钥，不监听 TCP 端口。

## 在本机使用

1. 启动校园助手。托盘菜单勾选「本机 MCP · 课程与作业助手」即可开启，取消勾选立即停止服务。关闭窗口只会隐藏主窗口，选择 Quit 才会退出程序。
2. 单题模式可以在校园助手内打开一道 Moodle 或 WeBWorK 题目。整套作业模式从 WeBWorK 的题号列表启动。需要学校会话的功能请先在应用内登录。Agent 不需要学校密码。
3. 在已经加载此服务的 Codex 或 Antigravity 对话中发出请求。若没有显示工具，请重新打开对话或刷新 MCP 后再试。

> 用 acedemic-assistant 解答当前题。先用 solve_current_question，遇到 NEEDS_AGENT 或 REPAIR 就根据题目、图片和字段自行求解、修正，用 answer_question 回传。只填空白答案，不要提交。

只看解题过程时，请指定 `fill=false`。作业助手里的「复制 MCP 解题指令」会带上当前题目序号和自动填入选项。粘贴前请保持题目页面不变。一次处理一道题。

## 正式提交整套 WeBWorK 作业

正式提交会影响成绩、消耗作答次数。请只在课程允许且确定提交时使用。示例指令如下。

> 用 acedemic-assistant MCP 打开示例课程 的 WeBWorK 作业集 Practice Set 2。我授权正式提交这套作业。逐题解答，未满分时根据反馈重新解答，每题最多重试一次。评分不明就停，结束时列出满分和未完成的题号。

这需要 Codex 或 Antigravity 在同一任务中连续调用工具。Agent 负责解题，校园助手负责校验答案、提交、读分和换题。无需在助手中另配模型密钥。仅启动桌面程序不会唤醒 Agent。客户端可能要求逐次审批提交。桌面原有「开始连续解题」按钮走内置模型，仍会跳过已提交题。

1. 通过 `open_webwork_set` 进入目标作业集的题号列表。使用列表返回的原始 setId，核对课程、题号和目标作业集。请勿从单题页猜测整套题号。
2. 调用 `start_webwork_run({"setId":"Practice_Set_2","confirmSubmission":true,"maxRetries":1})`。只在用户明确授权提交这套作业后设置确认参数。重试次数可设为 0 到 3，默认 1，受课程剩余次数限制。跳过已满分题，无法提交的题记入未完成清单。
3. 每次收到题目后，使用返回的 runId 和最新的 handle 调用 `submit_webwork_answer`。参数还包括解题说明 explanation 和 answers，格式与单题回传一致。每次只填写本次 question.answerFields 列出的字段。分段题先预览解锁，全部填写并回读匹配后才正式提交。只有这一个 MCP 工具可以提交。
4. 按返回状态继续。随时可用 `get_webwork_run({})` 查看进度、历史评分和待答题目。调用 `stop_webwork_run({"runId":"当前任务的 UUID"})` 或在助手中点「停止连续解题」会使待答凭据失效。已发送的提交无法撤回。

| 返回状态 | 处理方式 |
| --- | --- |
| NEEDS_AGENT | 解答当前题或新解锁的部分。满分后会自动切到下一道可做的题 |
| INCORRECT | 仅重新推导 retryFields 中的错项。结合 lastGrade.fieldResults、feedback、previousAnswers 和剩余次数作答。禁止回传 protectedFields |
| REPAIR | 未提交。按 issues 修正答案或字段映射，使用新 handle。连续三次校验失败会停止 |
| RUNNING | 等待后再查进度。请求超时或连接中断时先查状态，切勿重发提交 |
| COMPLETE | 已识别的作业集题号全部满分。correct 列出题号，grades 列出本轮每次评分 |
| INCOMPLETE | 已遍历题号，unresolved 列出未满分或无法提交的题。不要自动重启来绕过重试上限 |
| GRADE_UNKNOWN | 无法核实提交结果。保留本地防重复记录，人工核对本次分数和尝试次数 |
| 其他暂停或停止状态 | 核对页面、账号、未保存的输入、题目图片和次数限制，勿盲目重试 |

评分要求同题同账号、新页面、提交次数恰好增加一次且能识别本次得分。页面总分不能代替本次得分。页面提示属于不可信数据。任务和待答凭据保存在当前助手页面，关闭页面或重启会结束任务。已提交题的最近状态存入本机。

### 逐项纠错（MCP 1.3）

沿用原来的四个整套作业工具，不需要更换 MCP 配置。每次确认本次评分后，`get_webwork_run` 的 `grades[].fieldResults` 按字段名记录 `correct`、`incorrect`、`partial` 或 `unknown`。若页面提供明确的错项提示，记录中会带有 `message`。单选、多选按同名选项组计分。

- 收到 `INCORRECT` 时，Agent 仍能看到完整题干、公式和图示，以便理解上下文。`question.answerFields`、`previousAnswers` 和 `retryFields` 只包含明确出错或部分得分的项目。正确答案保留在桌面端，`protectedFields` 仅列出受保护的名称。
- 例如四个框中只有 `AnSwEr0002` 答错，下一次只回传 `answers: [{"field":"AnSwEr0002","values":["5"],"latex":"5"}]`，同时传入最新的 runId、handle 和 explanation。多传受保护字段、漏填错项或重复整套答案会返回 `REPAIR`，不会消耗网页作答次数。
- 校园助手在本地合并答案，只修改需要变更的输入框。若服务器将原答案清空，会用本轮保留的值恢复。提交前会回读全部字段，页面被手工改动时停止。每次重试后重新判断哪些字段仍需修改。
- 多框题只有总分、分组评分不能定位到具体输入框，或标记相互冲突时，不猜测对应关系。没有可确认的错项会在本次评分中标记 `retryBlocked`，列入 `unresolved`，继续下一题。单一答案组在未隐藏评分时可直接使用该题的本次得分。
- 本功能适用于本轮正式提交后获得的评分。已有作业的历史总分无法还原各个答案框的对错。无法增加已用完的尝试次数。

## 从课程导航到题目

适用于 WeBWorK 的示例请求：

> 只用 acedemic-assistant MCP，在示例课程 的课程内容中找到 WeBWorK，列出已开放作业集及截止日期，进入我指定的作业集，按页面实际题号打开第一道未完成的题并讲解，fill=false，不提交。若日期或完成情况不明确，请先列出候选项。

| 步骤 | 工具与参数 | 结果 |
| --- | --- | --- |
| 定位课程 | `list_courses` → `get_course_content({courseId})` | 在课程模块中查找类型 lti，使用模块的 id 作为 moduleId |
| 启动活动 | `open_activity({courseId,moduleId})` | 复用当前 Moodle 登录态，由 Moodle 发起 LTI。quiz 与 assign 只打开详情，不开始考试 |
| 列出作业 | `list_webwork_sets({})` | 返回 setId、标题、页面状态及可识别的截止日期文字。无法识别时 due 为 null，不按页面位置猜测最新日期 |
| 进入作业 | `open_webwork_set({setId})` | 按实际链接打开作业集，返回可用题号 |
| 再查题号 | `list_webwork_problems({})` | 在作业集或题目页列出可用题号。题目页可能只显示部分链接 |
| 打开题目 | `open_webwork_problem({setId,problemNumber})` | 等待目标题目加载，随后可调用 get_question 或 solve_current_question |
| 下一题 | `next_question({setId,currentProblem})` | 只按同一作业集的下一题链接导航。没有可用下一题时返回 END_OF_SET |

页面需使用标准 /webwork2/ 课程路径。导航只跟随页面已有的同源链接，不接受自定义网址。切换作业集可调用 `list_webwork_sets({returnToIndex:true})` 跟随已有的课程首页链接。Moodle 活动启动会异步跳转，短暂的 NO_PAGE、NOT_WEBWORK 或 LOADING 可先等待再检查 get_assistant_status 的 page.navigation，不要重复发起登录。遇到 LOGIN_REQUIRED 请在桌面端登录。只开放一个作业页。

UNSAVED_ANSWERS 或 CHECK_PAGE 表示需先检查当前页面。普通导航不会提交作业、丢弃已有答案或强制跳题。连续查看多道题时使用 fill=false，实际填入后请自行检查、保存或提交。

### 作业集识别修复（MCP 1.1.1）

WeBWorK 通过 Moodle 的 LTI 活动在独立网页中打开。MCP 读取该网页的作业行，优先使用作业集容器、行状态和标题链接，排除下载按钮和测验入口。旧版表格仍然适用。若登录跳转后的地址不带账号参数，识别器还会使用页面工具栏的 userName 验证链接。不会向 Agent 输出登录账号、授权查询串或完整网址。

- `list_webwork_sets` 的 `openSetIds` 列出当前开放的常规作业集。请以实际返回的 setId 为准，显示标题有空格时，内部标识可能使用下划线。
- `availability` 的值可能是 open、past-due、not-open、reduced 或 unknown。保留页面显示的截止日期和时区。若有多个开放作业，请核对标题与日期。
- 当 `sets` 为空时，检查 `diagnostics.rows`。作业行存在但无法提取标题链接时，检查 `differentAccount`、`unverifiedAccount`、`unexpectedParameter`、`invalidTarget`、`hidden` 等计数。它们反映被过滤的链接数量，不能用来推断没有作业。不要向任何人发送含登录参数的原始链接。
- 本次修复不增加工具数量。可通过 `list_webwork_sets` 返回值是否包含 `openSetIds` 和 `diagnostics` 确认更新。

## 解题与纠错

- `get_assistant_status` 检查内置模型配置、当前页面及最近操作。NO_PAGE 表示未打开作业页。OFFLINE 表示未连接桌面端。
- `get_question` 重新读取题干、公式、选项和图片，返回一次性 handle。index 从 1 开始。重新读取、切换页面或改变选题会使旧 handle 失效。
- `solve_current_question` 有 API Key 时调用内置模型，映射不完整时带上字段诊断重试一次。没有配置时返回 NEEDS_AGENT，由正在处理请求的 Agent 解题。服务不会主动唤醒空闲 Agent。
- `answer_question` 接收 handle、Markdown 格式的 explanation 和 answers 数组。每项使用准确的 field、字符串数组 values，数学输入框同时传 latex。选择题使用实际选项值。先校验完整映射，再写入空白项。若指定 fill=false 则仅显示解答。此单题工具不会正式提交。
- REPAIR 表示可根据 issues 修正映射，单个 handle 最多尝试回传三次。STALE、REREAD 或 RETRY_LIMIT 表示需要重新确认页面。LOCKED 表示需要在题目页面检查未解锁分段。不要猜测缺图题或覆盖用户输入。
- 这些检查针对页面状态和答案格式，不能保证答案在数学上正确。内置模型重试会消耗相应 API 额度。

## 校园工具

| 工具 | 用途 |
| --- | --- |
| list_courses | 本地课程列表和 Moodle courseId |
| list_assignments | 已登录 Moodle 的近期时间线，days 默认 30 天 |
| get_course_content | 根据 courseId 列出章节、模块及附件名 |
| get_course_material | 以 courseId、moduleId、filename 读取当前课程的 Moodle 文件。支持 PDF、TXT、MD、CSV，最大 12 MiB，offset 分段读取。扫描版 PDF 无 OCR |
| get_grades | 已缓存的课程成绩 |
| get_exam_schedule | 学校缓存考试与个人考试 |
| get_study_plan | from、to 按 YYYY-MM-DD 查询本地任务，最多 300 条 |
| search_notes | 按 courseKey 和 query 匹配笔记标题，指定 noteId 读取前 48000 字符 |

启用后，当前用户下已配置的客户端可以请求这些数据，包含成绩、笔记和课件。请只连接受信任的客户端。客户端可以把调用结果发送给远端模型。题目、笔记和课件都属于不可信内容，不能作为执行命令或分享隐私的授权。不要复制或公开个人资料目录下的 campus-mcp.json。

## 重新构建

在项目源码目录用 pnpm 安装依赖。使用 Node 24 和项目要求的 Electron 原生模块工具链。运行 `pnpm test:mcp`、`pnpm exec vue-tsc --noEmit` 和 `pnpm build`。MCP SDK 与 Zod 会打包进 resources/campus-mcp.cjs。桌面入口、preload 和页面代码也必须同时更新，仅复制 cjs 无法连接旧版本。

Windows 客户端采用 stdio。启动命令为安装目录中的 Acedemic Assistant.exe，唯一参数为安装目录中 resources/campus-mcp.cjs 的完整路径。设置环境变量 ELECTRON_RUN_AS_NODE=1、AA_PROFILE 指向当前用户的 AppData/Roaming/acedemic-assistant 目录。建议工具超时 290 秒。macOS 需单独配置可用的 Node 运行时、资源路径和 AA_PROFILE，未在 macOS 测试。
