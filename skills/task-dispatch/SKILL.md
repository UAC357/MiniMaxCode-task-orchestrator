---
name: task-dispatch
description: |
  把一个复杂任务拆解成子任务并放进「任务拆解」侧边页，由用户（或你建议）给每个子任务选模型，再按确认后的分配分发给不同模型的子代理执行并汇总验收。Use this skill when the user asks to 拆解任务 / 拆分任务 / 分给不同模型 / 多模型协作 / 多agent协作 / "break this down and dispatch to different models", or when a task clearly splits into a retrieval part, a build part and a check part. Do NOT use it for a small single-step request that one model can finish directly, and do NOT use it when the user only wants a plan written down without execution.
---

# 任务拆解调度

主 Agent 负责拆解、调度和汇总，执行交给子代理，每个子任务可以用不同模型（类似多 agent 协作）。拆解不要派给子代理：子代理看不到主对话和用户的完整上下文。

## 工作方式（任务拆解面板流程）

需要 routing MCP 工具（`get_plan` / `save_plan` / `confirm_plan` / `update_task`）。`sessionId` 取当前上下文 `<agent-context>` 里的 `sessionId`。如果这些工具不可用（面板没启用），按文末「没有面板时」的降级方式做。

### 1. 拆解

单个小动作（读一个文件、回答一个问题、改一处代码）直接做。值得拆的是：任务有多个可以独立验收的部分；需要大量检索、会挤占主对话上下文；或者用户明确要求多模型/多 agent 协作。每个子任务是一次独立会话，拆碎反而更慢。

每个子任务写清：
- `id`：`t1`、`t2`… 唯一
- `title`：一句话标题
- `goal`：目标、输入、产出位置、验收标准
- `role`：要动手做产出用 `builder`，只要信息用 `scout`，只做判断用 `verifier`
- `dependsOn`：依赖哪些子任务 id；没有依赖的可以同批并行
- `model` / `effort`：按下面的路由表给出建议；用户会在面板里逐项改

### 路由表（按角色的默认建议）

| 角色 | 派给谁 | 建议模型 | effort |
| --- | --- | --- | --- |
| 拆解与汇总 | 主 Agent（你） | 当前会话模型 | — |
| 主力执行 | `task-orchestrator:builder` | `minimax/MiniMax-M4` | `high` |
| 轻量检索 | `task-orchestrator:scout` | 继承当前会话模型 | 不传 |
| 独立验收 | `task-orchestrator:verifier` | `minimax/MiniMax-M3` | `on` |

按需给每个子任务建议模型：简单只读检索用轻量模型，改代码/写文件用主力模型，做判断用独立模型，简单的动作用更便宜的模型。模型键格式是 `provider/model`；拿不准就留空让子任务继承当前会话模型。`minimax/MiniMax-M4` 必须给 effort（low/medium/high/xhigh/max/default），`minimax/MiniMax-M3` 用 on/off；不需要 effort 的模型不要传。

### 2. 保存拆解，让用户在面板里分配模型

调用 `save_plan` 保存本次拆解（覆盖本会话上一份），参数：`sessionId`、`goal`、`tasks`。保存后告诉用户：拆解已放进右侧「任务拆解」面板，可以在那里给每个子任务换模型，再点「确认分配」。用户也可能直接说「按默认执行」。

### 3. 读取确认后的分配并分发

用户确认后（面板会填入执行提示，或用户直接说确认），调用 `get_plan`。当 `plan.status` 是 `confirmed` 或 `running` 时，按每个子任务的 `model`、`effort` 分发：

- 用 `task` 工具，`agent_name` 用子任务的 `agent`（如 `task-orchestrator:builder`）；`model` 为空就不传，表示继承当前会话模型；传了 `model` 就按子任务的 `effort` 传。
- 没有依赖冲突、互不依赖的子任务在同一条消息里一起发起；有 `dependsOn` 的等依赖完成后再发。
- 每个 prompt 自包含：子任务目标、用户关键约束、已知事实、产出位置与格式、验收标准、返回格式。子代理看不到主对话。
- 子任务开始前调 `update_task` 置 `running`；完成后置 `done` 并把一两句结果摘要写进 `result`；失败置 `failed` 并写原因。面板靠这个显示进度。
- 如果 `plan.status` 还是 `draft`：提醒用户在面板里确认，或问一句「用建议的模型直接执行吗？」；得到同意后按 `tasks` 里的 model/effort 直接分发。

### 4. 汇总

把结果合成一个答复：结论、产出路径、每个子任务由哪个角色和模型完成、哪些没验证。不要把子代理原文整段贴回来，也不要把「未验证」说成「已完成」。关键产出可在拆解时加一个 `verifier` 子任务；不通过把缺陷发回 builder 修，最多两轮。

## Output contract

- 保存进面板的拆解清单：子任务、角色、建议模型、依赖
- 每个子任务的状态和产出位置
- 最终汇总：结论、产出路径、验证情况、遗留问题，并标明哪个模型完成了哪部分

## Failure handling

- `get_plan` / `save_plan` 等工具不可用：走文末降级方式。
- 子任务报 `MODEL_SELECTION_INVALID` 或缺 effort：不要猜别的模型键。告诉用户哪个子任务的模型不可用，请用户在面板里换模型或选「继承当前会话模型」，然后把该子任务的 `update_task` 置 `failed`。
- 子任务只回「完成了」但没有产出路径或证据：派 verifier 核对或让它补证据，不要直接采信。
- 子代理报告需要用户决定的问题：停下来问用户，不要替用户决定。
- 并发已满 `SUBAGENT_CONCURRENCY_LIMIT`：等已发起的结束再发，不要重复发同一个。
- 子任务失败：先看原因，补上下文或改 prompt 再重试一次，不要无脑重试第三次。

## 没有面板时（降级）

如果 `save_plan` 等 routing 工具不可用，或用户明确说不要用面板：直接按你的拆解清单用 `task` 分发（模型按路由表或用户当次指定），汇总时说明每个子任务用了哪个模型；用户想换某个子任务的模型，问清楚后再发。

## Examples

Input: 「帮我把这个仓库的构建脚本迁到 pnpm，并确认测试还能跑」

Output: 拆解给面板

| # | 子任务 | 角色 | 建议模型 | 依赖 |
| --- | --- | --- | --- | --- |
| t1 | 列出仓库里的构建脚本、依赖声明和 CI 配置 | scout | 继承当前会话模型 | — |
| t2 | 迁移到 pnpm 并更新 CI 配置 | builder | MiniMax-M4 · high | t1 |
| t3 | 跑测试，确认没有回归 | verifier | MiniMax-M3 · on | t2 |

保存后告诉用户在「任务拆解」面板里给 t1/t2/t3 换模型并确认；确认后按批次分发并更新状态，最后汇总并说明测试是否真的跑过。
