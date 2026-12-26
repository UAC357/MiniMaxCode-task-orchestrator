# MiniMaxCode-task-orchestrator
任务拆解调度是一款多模型协作插件：主 Agent 先把复杂任务拆成带依赖和验收标准的子任务，你在侧边页为每个子任务选择模型并确认，插件再按分配并发交给不同模型的子代理执行，实时回写进度与结果，并支持独立验收与汇总交付。
## 环境要求
- MiniMax Code 桌面版（使用本地对话；SSH / 云端会话不显示侧边栏）
- Node.js 18 或更新版本，并已加入 PATH（终端执行 `node --version` 能显示版本号）
## 安装
1. 下载或克隆本仓库：
2. 找到插件目录，确认里面直接包含 `.minimax-plugin/plugin.json`（不要多套一层文件夹）。
3. 把整个插件目录复制到 MiniMax Code 的本地插件目录：
   - Windows：`C:\Users\<你的用户名>\.minimax\plugins\task-orchestrator\`
   - macOS / Linux：`~/.minimax/plugins/task-orchestrator/`
4. 等待几秒让 MiniMax Code 自动识别；打开插件列表，确认「任务拆解调度」已出现并处于启用状态。若没有出现，重启一次桌面端再查看。
