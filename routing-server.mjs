// A stdio MCP server with no dependencies: one JSON-RPC message per line on stdin and stdout.
// It stores each conversation's decomposed plan (subtasks + per-task model assignment) and reads
// the list of selectable models from the local config. It only reads provider and model names,
// never credentials, and never makes network requests.
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const packageRoot = dirname(fileURLToPath(import.meta.url));
const skillPath = process.env.TASK_ORCHESTRATOR_SKILL || join(packageRoot, 'skills', 'task-dispatch', 'SKILL.md');
const configPath = process.env.TASK_ORCHESTRATOR_CONFIG || join(homedir(), '.minimax', 'config.yaml');
const dataRoot = process.env.TASK_ORCHESTRATOR_DATA || join(homedir(), '.minimax', 'plugin-data', 'task-orchestrator');
const plansDir = join(dataRoot, 'plans');

const ROLES = {
  builder: { title: '主力执行', agent: 'task-orchestrator:builder' },
  scout: { title: '轻量检索', agent: 'task-orchestrator:scout' },
  verifier: { title: '独立验收', agent: 'task-orchestrator:verifier' },
};

const EFFORT_VALUES = ['', 'on', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'default'];
const TASK_STATUSES = ['pending', 'running', 'done', 'failed'];
const MODEL_KEY = /^[A-Za-z0-9_.:-]+\/[A-Za-z0-9_.-]+$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,40}$/;

const KNOWN = {
  'minimax/MiniMax-M4': {
    effortRequired: true,
    effortValues: ['low', 'medium', 'high', 'xhigh', 'max', 'default'],
    verified: true,
  },
  'minimax/MiniMax-M3': { effortRequired: true, effortValues: ['on', 'off'], verified: true },
};

const RECOMMENDED_EFFORT = {
  'minimax/MiniMax-M4': 'high',
  'minimax/MiniMax-M3': 'on',
};

const FALLBACK_MODELS = [
  { value: 'minimax/MiniMax-M3', label: 'MiniMax-M3 · minimax', provider: 'minimax' },
  { value: 'minimax/MiniMax-M3.1-Flash', label: 'MiniMax-M3.1-Flash · minimax', provider: 'minimax' },
  { value: 'minimax/DeepSeek-Flash', label: 'DeepSeek-Flash · minimax', provider: 'minimax' },
  { value: 'minimax/MiniMax-M4', label: 'MiniMax-M4 · minimax', provider: 'minimax' },
].map((model) => {
  const known = KNOWN[model.value];
  return {
    ...model,
    effortRequired: known ? known.effortRequired : false,
    effortValues: known ? known.effortValues : [],
    verified: Boolean(known && known.verified),
  };
});

function readModels() {
  let text = '';
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    return { models: FALLBACK_MODELS, source: 'fallback' };
  }
  const found = [];
  const disabledProviders = new Set();
  let section = null;
  let provider = null;
  let inModels = false;
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      const top = line.match(/^([A-Za-z0-9_.-]+):\s*(?:#.*)?$/);
      section = top && (top[1] === 'provider' || top[1] === 'custom_provider') ? top[1] : null;
      provider = null;
      inModels = false;
      current = null;
      continue;
    }
    if (!section) continue;
    const providerLine = line.match(/^ {2}([A-Za-z0-9_.-]+):\s*(?:#.*)?$/);
    if (providerLine) {
      provider = providerLine[1];
      inModels = false;
      current = null;
      continue;
    }
    if (!provider) continue;
    if (/^ {4}models:\s*(?:#.*)?$/.test(line)) {
      inModels = true;
      current = null;
      continue;
    }
    if (/^ {4}\S/.test(line)) {
      inModels = false;
      current = null;
      if (/^ {4}enabled:\s*false\s*(?:#.*)?$/.test(line)) {
        disabledProviders.add(`${section}:${provider}`);
      }
      continue;
    }
    if (!inModels) continue;
    const modelLine = line.match(/^ {6}([A-Za-z0-9_.-]+):\s*(?:#.*)?$/);
    if (modelLine) {
      current = { id: modelLine[1], provider, section, label: modelLine[1], enabled: true };
      found.push(current);
      continue;
    }
    if (!current) continue;
    const nameLine = line.match(/^ {8}name:\s*(.+?)\s*$/);
    if (nameLine) {
      current.label = nameLine[1].replace(/^['"]|['"]$/g, '');
      continue;
    }
    if (/^ {8}enabled:\s*false\s*(?:#.*)?$/.test(line)) current.enabled = false;
  }
  const models = found
    .filter((item) => item.enabled && !disabledProviders.has(`${item.section}:${item.provider}`))
    .map((item) => {
      const value =
        item.section === 'custom_provider'
          ? `custom_provider:${item.provider}/${item.id}`
          : `${item.provider}/${item.id}`;
      const known = KNOWN[value];
      const providerLabel = item.section === 'custom_provider' ? `${item.provider}（自定义）` : item.provider;
      return {
        value,
        label: `${item.label} · ${providerLabel}`,
        provider: item.provider,
        effortRequired: known ? known.effortRequired : false,
        effortValues: known ? known.effortValues : [],
        verified: Boolean(known && known.verified),
      };
    });
  if (models.length === 0) return { models: FALLBACK_MODELS, source: 'fallback' };
  return { models, source: 'config' };
}

function roleRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  const cells = trimmed.split('|');
  if (cells.length < 6) return null;
  const values = cells.map((cell) => cell.trim().replace(/^`|`$/g, ''));
  const role = Object.keys(ROLES).find((key) => values.includes(ROLES[key].agent));
  return role ? { role, cells } : null;
}

function cellValue(cell) {
  const value = cell.trim().replace(/^`|`$/g, '').trim();
  if (!value || value === '—' || value === '-' || value === '不传' || value.includes('继承')) return '';
  return value;
}

function readRoutingDefaults() {
  const defaults = {};
  let text = '';
  try {
    text = readFileSync(skillPath, 'utf8');
  } catch {
    return defaults;
  }
  for (const line of text.split(/\r?\n/)) {
    const row = roleRow(line);
    if (!row) continue;
    defaults[row.role] = { model: cellValue(row.cells[3]), effort: cellValue(row.cells[4]) };
  }
  return defaults;
}

function recommendedEffort(model) {
  return model ? RECOMMENDED_EFFORT[model] || '' : '';
}

function validateKnown(model, effort, taskLabel) {
  const info = KNOWN[model];
  if (!info) return;
  if (info.effortRequired) {
    if (!effort) throw new Error(`${taskLabel} 选的 ${model} 需要 effort：${info.effortValues.join(' / ')}`);
    if (!info.effortValues.includes(effort)) {
      throw new Error(`${taskLabel} 选的 ${model} 的 effort 只能是 ${info.effortValues.join(' / ')}`);
    }
  } else if (effort) {
    throw new Error(`${taskLabel} 选的 ${model} 不需要 effort，请选「不传」`);
  }
}

function requireSession(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw new Error('sessionId 不合法');
  return sessionId;
}

function planPath(sessionId) {
  return join(plansDir, `${requireSession(sessionId)}.json`);
}

function loadPlan(sessionId) {
  const file = planPath(sessionId);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new Error('任务拆解文件损坏：' + (error instanceof Error ? error.message : String(error)));
  }
}

function writePlan(sessionId, plan) {
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(planPath(sessionId), JSON.stringify(plan, null, 2) + '\n', 'utf8');
}

function stateFor(sessionId) {
  const { models, source } = readModels();
  return { plan: loadPlan(sessionId), models, modelSource: source };
}

function savePlan(args) {
  const sessionId = requireSession(args?.sessionId);
  const goal = typeof args?.goal === 'string' ? args.goal.trim() : '';
  const tasksIn = Array.isArray(args?.tasks) ? args.tasks : null;
  if (!tasksIn || tasksIn.length === 0) throw new Error('tasks 不能为空');
  if (tasksIn.length > 50) throw new Error('子任务最多 50 个');
  const routing = readRoutingDefaults();
  const { models } = readModels();
  const available = new Set(models.map((model) => model.value));
  const tasks = [];
  const ids = new Set();
  for (const raw of tasksIn) {
    const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
    if (!TASK_ID.test(id)) throw new Error(`子任务 id 不合法：${String(raw?.id)}`);
    if (ids.has(id)) throw new Error(`子任务 id 重复：${id}`);
    ids.add(id);
    const roleKey = raw?.role;
    const role = ROLES[roleKey];
    if (!role) throw new Error(`子任务 ${id} 的角色必须是 builder、scout 或 verifier`);
    const title = typeof raw?.title === 'string' ? raw.title.trim() : '';
    if (!title) throw new Error(`子任务 ${id} 缺少 title`);
    const goalText = typeof raw?.goal === 'string' ? raw.goal.trim() : '';
    let model = typeof raw?.model === 'string' ? raw.model.trim() : '';
    if (!model) {
      const fromRole = routing[roleKey]?.model || '';
      if (fromRole && available.has(fromRole)) model = fromRole;
    }
    if (model && !MODEL_KEY.test(model)) throw new Error(`子任务 ${id} 的模型键不合法：${model}`);
    let effort;
    if (typeof raw?.effort === 'string') {
      if (!EFFORT_VALUES.includes(raw.effort.trim())) {
        throw new Error(`子任务 ${id} 的 effort 不合法：${raw.effort}`);
      }
      effort = raw.effort.trim();
    } else {
      const roleDefault = routing[roleKey];
      effort =
        roleDefault && roleDefault.model === model && roleDefault.effort
          ? roleDefault.effort
          : recommendedEffort(model);
    }
    const info = KNOWN[model];
    if (info && info.effortRequired && !effort) effort = recommendedEffort(model) || info.effortValues[0];
    if (info) validateKnown(model, effort, `子任务 ${id}`);
    tasks.push({
      id,
      title,
      goal: goalText,
      role: roleKey,
      roleTitle: role.title,
      agent: role.agent,
      dependsOn: [],
      model,
      effort,
      status: 'pending',
      result: '',
    });
  }
  tasksIn.forEach((raw, index) => {
    const deps = Array.isArray(raw?.dependsOn) ? raw.dependsOn : [];
    const clean = [];
    for (const dep of deps) {
      const value = typeof dep === 'string' ? dep.trim() : '';
      if (!ids.has(value)) throw new Error(`子任务 ${tasks[index].id} 依赖了不存在的子任务：${String(dep)}`);
      if (value === tasks[index].id) throw new Error(`子任务 ${tasks[index].id} 不能依赖自己`);
      if (!clean.includes(value)) clean.push(value);
    }
    tasks[index].dependsOn = clean;
  });
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`子任务依赖关系有环：${id}`);
    visiting.add(id);
    for (const dep of byId.get(id).dependsOn) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) visit(task.id);
  const prev = loadPlan(sessionId);
  const plan = {
    sessionId,
    goal,
    status: 'draft',
    revision: (prev?.revision || 0) + 1,
    updatedAt: Date.now(),
    tasks,
  };
  writePlan(sessionId, plan);
  return stateFor(sessionId);
}

function confirmPlan(args) {
  const sessionId = requireSession(args?.sessionId);
  const plan = loadPlan(sessionId);
  if (!plan) throw new Error('还没有拆解结果，先让主 Agent 把拆解保存进面板');
  if (plan.status !== 'draft') throw new Error('这份拆解已经确认过；要重新分配请让主 Agent 重新拆解');
  const inputs = Array.isArray(args?.tasks) ? args.tasks : null;
  if (!inputs) throw new Error('缺少 tasks');
  const map = new Map();
  for (const raw of inputs) {
    const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
    if (!TASK_ID.test(id)) throw new Error(`子任务 id 不合法：${String(raw?.id)}`);
    if (map.has(id)) throw new Error(`子任务 id 重复：${id}`);
    map.set(id, raw);
  }
  for (const task of plan.tasks) {
    if (!map.has(task.id)) throw new Error(`缺少子任务 ${task.id} 的分配`);
  }
  for (const id of map.keys()) {
    if (!plan.tasks.some((task) => task.id === id)) throw new Error(`未知子任务：${id}`);
  }
  const nextTasks = plan.tasks.map((task) => {
    const raw = map.get(task.id);
    const model = typeof raw?.model === 'string' ? raw.model.trim() : '';
    const effort = typeof raw?.effort === 'string' ? raw.effort.trim() : '';
    if (model && !MODEL_KEY.test(model)) throw new Error(`子任务 ${task.id} 的模型键不合法：${model}`);
    if (!EFFORT_VALUES.includes(effort)) throw new Error(`子任务 ${task.id} 的 effort 不合法：${effort}`);
    validateKnown(model, effort, `子任务 ${task.id}`);
    return { ...task, model, effort };
  });
  const next = {
    ...plan,
    status: 'confirmed',
    tasks: nextTasks,
    revision: plan.revision + 1,
    updatedAt: Date.now(),
  };
  writePlan(sessionId, next);
  return stateFor(sessionId);
}

function updateTask(args) {
  const sessionId = requireSession(args?.sessionId);
  const plan = loadPlan(sessionId);
  if (!plan) throw new Error('还没有拆解结果');
  const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
  const status = args?.status;
  if (!TASK_STATUSES.includes(status)) throw new Error('status 必须是 pending、running、done 或 failed');
  if (!plan.tasks.some((task) => task.id === taskId)) throw new Error(`未知子任务：${taskId}`);
  const result = typeof args?.result === 'string' ? args.result.trim().slice(0, 800) : undefined;
  const tasks = plan.tasks.map((task) =>
    task.id === taskId ? { ...task, status, result: result !== undefined ? result : task.result } : task,
  );
  let nextStatus = plan.status;
  if (plan.status !== 'draft') {
    const allSettled = tasks.every((task) => task.status === 'done' || task.status === 'failed');
    if (allSettled) nextStatus = tasks.some((task) => task.status === 'failed') ? 'failed' : 'done';
    else nextStatus = 'running';
  }
  const next = { ...plan, tasks, status: nextStatus, revision: plan.revision + 1, updatedAt: Date.now() };
  writePlan(sessionId, next);
  return stateFor(sessionId);
}

const TOOLS = [
  {
    name: 'get_plan',
    description: '读取本会话的任务拆解清单、每个子任务的模型分配与执行状态，以及本机可选模型列表。',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: '当前会话的 sessionId' } },
      required: ['sessionId'],
    },
  },
  {
    name: 'save_plan',
    description:
      '保存主 Agent 拆解出的子任务清单（覆盖本会话上一份），状态置为待用户确认分配。每个子任务可建议 model 和 effort，留空按角色默认。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        goal: { type: 'string', description: '总目标' },
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              goal: { type: 'string', description: '目标、输入、产出位置与验收标准' },
              role: { type: 'string', enum: ['builder', 'scout', 'verifier'] },
              dependsOn: { type: 'array', items: { type: 'string' } },
              model: { type: 'string', description: '建议模型键，留空表示继承当前会话模型' },
              effort: { type: 'string', description: '建议 effort，可留空' },
            },
            required: ['id', 'title', 'role'],
          },
        },
      },
      required: ['sessionId', 'tasks'],
    },
  },
  {
    name: 'confirm_plan',
    description: '确认每个子任务的模型和 effort（由「任务拆解」侧边页调用），把拆解状态置为已确认。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              model: { type: 'string' },
              effort: { type: 'string' },
            },
            required: ['id'],
          },
        },
      },
      required: ['sessionId', 'tasks'],
    },
  },
  {
    name: 'update_task',
    description: '更新某个子任务的执行状态和结果摘要，供「任务拆解」侧边页显示进度。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        taskId: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'running', 'done', 'failed'] },
        result: { type: 'string' },
      },
      required: ['sessionId', 'taskId', 'status'],
    },
  },
];

function answer(method, params) {
  if (method === 'initialize') {
    return {
      protocolVersion: params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'routing', version: '0.2.0' },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments ?? {};
    try {
      let value;
      if (name === 'get_plan') {
        const sessionId = requireSession(args.sessionId);
        value = stateFor(sessionId);
      } else if (name === 'save_plan') {
        value = savePlan(args);
      } else if (name === 'confirm_plan') {
        value = confirmPlan(args);
      } else if (name === 'update_task') {
        value = updateTask(args);
      } else {
        return { content: [{ type: 'text', text: `未知工具 ${String(name)}` }], isError: true };
      }
      return { content: [{ type: 'text', text: JSON.stringify(value) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      };
    }
  }
  return undefined;
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return; // a notification, such as notifications/initialized
  const result = answer(method, params);
  const reply =
    result === undefined
      ? { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } }
      : { jsonrpc: '2.0', id, result };
  process.stdout.write(`${JSON.stringify(reply)}\n`);
});
