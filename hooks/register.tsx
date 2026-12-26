import type { Register, RenderTree } from '@minimax/mcode-plugin-extension';
import { Box, Button, Progress, Select, Spinner, Tag, Text } from '@minimax/mcode-plugin-extension/ui';

import type { ModelInfo, Plan, PlanTask, PlanView } from './state';

export { state } from './state';

const EFFORT_OPTIONS = [
  { value: '', label: '不传' },
  { value: 'on', label: 'on' },
  { value: 'off', label: 'off' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
  { value: 'default', label: 'default' },
];

const RECOMMENDED_EFFORT: Record<string, string> = {
  'minimax/MiniMax-M4': 'high',
  'minimax/MiniMax-M3': 'on',
};

const CONFIRM_TEXT = '我已确认子任务分配，请按「任务拆解」面板里的模型开始分发执行。';

type TagTone = 'success' | 'warning' | 'danger' | 'accent' | undefined;

function textOf(result: { content: readonly { type: string; text?: unknown }[] }): string {
  return result.content
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text.trim() : ''))
    .filter(Boolean)
    .join('\n');
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)) || '未知错误';
}

function recommendedEffort(model: string): string {
  return model ? RECOMMENDED_EFFORT[model] ?? '' : '';
}

function planTag(status: Plan['status']): { label: string; tone: TagTone } {
  if (status === 'draft') return { label: '待确认分配', tone: 'warning' };
  if (status === 'confirmed') return { label: '已确认，等待执行', tone: undefined };
  if (status === 'running') return { label: '执行中', tone: 'accent' };
  if (status === 'done') return { label: '已完成', tone: 'success' };
  if (status === 'failed') return { label: '有子任务失败', tone: 'danger' };
  return { label: status, tone: undefined };
}

function taskTag(status: PlanTask['status']): { label: string; tone: TagTone } {
  if (status === 'running') return { label: '执行中', tone: 'accent' };
  if (status === 'done') return { label: '已完成', tone: 'success' };
  if (status === 'failed') return { label: '失败', tone: 'danger' };
  return { label: '待执行', tone: undefined };
}

function effortProblem(model: string, effort: string, models: ModelInfo[]): string {
  if (!model) return '';
  const info = models.find((item) => item.value === model);
  if (!info) return '';
  if (info.effortRequired) {
    if (!effort) return `需要 effort：${info.effortValues.join(' / ')}`;
    if (info.effortValues.length > 0 && !info.effortValues.includes(effort)) {
      return `effort 只能是 ${info.effortValues.join(' / ')}`;
    }
    return '';
  }
  if (effort) return '这个模型不需要 effort，请选「不传」';
  return '';
}

function bandSummary(view: PlanView): string {
  if (view.status === 'loading') return '读取中…';
  if (view.status === 'error') return '读取失败';
  const plan = view.plan;
  if (!plan) return '还没有拆解';
  const total = plan.tasks.length;
  if (plan.status === 'draft') return `${total} 个子任务 · 待确认模型`;
  if (plan.status === 'confirmed') return `${total} 个子任务 · 已确认`;
  if (plan.status === 'running') {
    const settled = plan.tasks.filter((task) => task.status === 'done' || task.status === 'failed').length;
    return `执行中 ${settled}/${total}`;
  }
  if (plan.status === 'done') return `${total} 个子任务已完成`;
  return '有子任务失败';
}

export const register: Register = (on) => {
  on('session.start', async (ctx) => {
    await ctx.ui.open({ id: 'task-plan', title: '任务拆解' });
    await ctx.ui.close('model-routing');
    const before = ctx.state.get('planView');
    try {
      const result = await ctx.mcp.call('routing', 'get_plan', { sessionId: ctx.session.id });
      const text = textOf(result);
      if (result.isError) throw new Error(text || '读取任务拆解失败');
      const payload = JSON.parse(text) as { plan?: Plan | null; models?: ModelInfo[]; modelSource?: string };
      await ctx.state.set('planView', {
        status: 'ready',
        reason: '',
        plan: payload.plan ?? null,
        models: payload.models ?? [],
        modelSource: payload.modelSource ?? '',
        drafts: before.status === 'ready' ? before.drafts : {},
        saving: false,
        saveError: '',
      });
    } catch (error) {
      if (before.status === 'loading') {
        await ctx.state.set('planView', { ...before, status: 'error', reason: messageOf(error) });
      }
    }

    ctx.clock.every(3000, async () => {
      try {
        const result = await ctx.mcp.call('routing', 'get_plan', { sessionId: ctx.session.id });
        const text = textOf(result);
        if (result.isError) return;
        const payload = JSON.parse(text) as { plan?: Plan | null; models?: ModelInfo[]; modelSource?: string };
        const current = ctx.state.get('planView');
        const nextPlan = payload.plan ?? null;
        const nextModels = payload.models ?? [];
        const nextSource = payload.modelSource ?? '';
        if (
          current.status === 'ready' &&
          JSON.stringify(current.plan) === JSON.stringify(nextPlan) &&
          JSON.stringify(current.models) === JSON.stringify(nextModels) &&
          current.modelSource === nextSource
        ) {
          return;
        }
        const ids = new Set((nextPlan?.tasks ?? []).map((task) => task.id));
        const drafts: Record<string, { model: string; effort: string }> = {};
        if (nextPlan?.status === 'draft') {
          for (const [id, draft] of Object.entries(current.drafts)) {
            if (ids.has(id)) drafts[id] = draft;
          }
        }
        await ctx.state.set('planView', {
          ...current,
          status: 'ready',
          reason: '',
          plan: nextPlan,
          models: nextModels,
          modelSource: nextSource,
          drafts,
        });
      } catch {
        return;
      }
    });
  });

  on('ui.render', { site: 'pane', id: 'task-plan' }, async (ctx, _e, next) => {
    const view = ctx.state.get('planView');

    const refresh = async () => {
      await ctx.state.set('planView', { ...ctx.state.get('planView'), status: 'loading', reason: '', saveError: '' });
      try {
        const result = await ctx.mcp.call('routing', 'get_plan', { sessionId: ctx.session.id });
        const text = textOf(result);
        if (result.isError) throw new Error(text || '读取任务拆解失败');
        const payload = JSON.parse(text) as { plan?: Plan | null; models?: ModelInfo[]; modelSource?: string };
        await ctx.state.set('planView', {
          status: 'ready',
          reason: '',
          plan: payload.plan ?? null,
          models: payload.models ?? [],
          modelSource: payload.modelSource ?? '',
          drafts: {},
          saving: false,
          saveError: '',
        });
      } catch (error) {
        await ctx.state.set('planView', { ...ctx.state.get('planView'), status: 'error', reason: messageOf(error) });
      }
    };

    const confirm = async () => {
      const current = ctx.state.get('planView');
      if (!current.plan) return;
      const tasks = current.plan.tasks.map((task) => {
        const draft = current.drafts[task.id];
        return { id: task.id, model: draft ? draft.model : task.model, effort: draft ? draft.effort : task.effort };
      });
      await ctx.state.set('planView', { ...current, saving: true, saveError: '' });
      try {
        const result = await ctx.mcp.call('routing', 'confirm_plan', { sessionId: ctx.session.id, tasks });
        const text = textOf(result);
        if (result.isError) throw new Error(text || '确认失败');
        const payload = JSON.parse(text) as { plan?: Plan | null; models?: ModelInfo[]; modelSource?: string };
        await ctx.state.set('planView', {
          ...ctx.state.get('planView'),
          status: 'ready',
          reason: '',
          plan: payload.plan ?? null,
          models: payload.models ?? [],
          modelSource: payload.modelSource ?? '',
          drafts: {},
          saving: false,
          saveError: '',
        });
        const filled = await ctx.prompt.fill({ text: CONFIRM_TEXT, mode: 'append' });
        if (filled.written) {
          await ctx.ui.toast('已确认分配，按回车把执行提示发给 Agent', { tone: 'success' });
        } else {
          await ctx.ui.toast('已确认分配，但输入框没能写入；请手动对 Agent 说：已确认子任务分配，请开始执行。', { tone: 'warning' });
        }
      } catch (error) {
        await ctx.state.set('planView', { ...ctx.state.get('planView'), saving: false, saveError: messageOf(error) });
        await ctx.ui.toast(`确认失败：${messageOf(error)}`, { tone: 'danger' });
      }
    };

    const fillRun = async () => {
      const filled = await ctx.prompt.fill({ text: CONFIRM_TEXT, mode: 'append' });
      if (!filled.written) {
        await ctx.ui.toast('没能写入输入框，请手动对 Agent 说：已确认子任务分配，请开始执行。', { tone: 'warning' });
      }
    };

    const sections: RenderTree[] = [
      Text({ size: 'lg', weight: 'semibold', children: '任务拆解' }),
      Text({
        size: 'sm',
        tone: 'secondary',
        children: '主 Agent 拆解后，给每个子任务选模型；确认后按这里的分配分发。',
      }),
    ];

    if (view.status === 'loading') {
      sections.push(Spinner({ label: '读取任务拆解…' }));
    } else if (view.status === 'error') {
      sections.push(
        Box({
          direction: 'column',
          border: true,
          radius: 'md',
          padding: '4',
          gap: '3',
          children: [
            Tag({ label: '读取失败', tone: 'danger' }),
            Text({ size: 'base', children: view.reason }),
            Button({ key: 'retry-load', label: '重试', icon: 'refresh', onPress: refresh }),
          ],
        }),
      );
    } else if (!view.plan) {
      sections.push(
        Box({
          direction: 'column',
          border: true,
          radius: 'md',
          padding: '4',
          gap: '3',
          children: [
            Text({ size: 'sm', weight: 'medium', children: '还没有拆解结果' }),
            Text({
              size: 'sm',
              tone: 'secondary',
              children: '对 Agent 说「用任务拆解调度拆解这个任务」，拆解清单会出现在这里；也可以点下面按钮把提示词填进输入框。',
            }),
            Button({
              key: 'fill-decompose',
              label: '填入拆解提示',
              icon: 'edit',
              onPress: async () => {
                const filled = await ctx.prompt.fill({
                  text: '请用任务拆解调度把这个任务拆成子任务，放进右侧「任务拆解」面板，让我给每个子任务选模型：',
                  mode: 'append',
                });
                if (!filled.written) {
                  await ctx.ui.toast('没能写入输入框，请直接对 Agent 说：用任务拆解调度拆解这个任务。', {
                    tone: 'warning',
                  });
                }
              },
            }),
          ],
        }),
      );
    } else {
      const plan = view.plan;
      const tasks = plan.tasks;
      const settled = tasks.filter((task) => task.status === 'done' || task.status === 'failed').length;
      const goalChildren: RenderTree[] = [
        Text({ size: 'sm', weight: 'medium', children: '任务目标' }),
        Text({ size: 'base', children: plan.goal || '（未写总目标）' }),
        Box({
          direction: 'row',
          wrap: true,
          gap: '2',
          align: 'center',
          children: [
            Tag(planTag(plan.status)),
            Text({ size: 'xs', tone: 'secondary', children: `${tasks.length} 个子任务` }),
          ],
        }),
      ];
      if (plan.status === 'running') {
        goalChildren.push(
          Progress({
            label: '执行进度',
            value: settled,
            max: tasks.length,
            valueText: `${settled} / ${tasks.length}`,
          }),
        );
      }
      sections.push(
        Box({
          direction: 'column',
          border: true,
          radius: 'md',
          padding: '4',
          gap: '3',
          children: goalChildren,
        }),
      );

      const editable = plan.status === 'draft';
      const cardList: RenderTree[] = tasks.map((task) => {
        const draft = view.drafts[task.id];
        const model = draft ? draft.model : task.model;
        const effort = draft ? draft.effort : task.effort;
        const info = view.models.find((item) => item.value === model);
        const modelOptions = [
          { value: '', label: '继承当前会话模型' },
          ...view.models.map((item) => ({ value: item.value, label: item.label })),
        ];
        if (model && !info) modelOptions.push({ value: model, label: `${model}（不在可选列表里）` });
        const problem = effortProblem(model, effort, view.models);
        const children: RenderTree[] = [
          Box({
            direction: 'row',
            wrap: true,
            gap: '2',
            align: 'center',
            justify: 'between',
            children: [
              Text({ size: 'base', weight: 'medium', children: `${task.id} · ${task.title}` }),
              Tag(taskTag(task.status)),
            ],
          }),
          Text({ size: 'xs', tone: 'secondary', children: `角色：${task.roleTitle} · ${task.agent}` }),
        ];
        if (task.goal) {
          children.push(Text({ size: 'sm', tone: 'secondary', maxLines: 3, children: task.goal }));
        }
        if (task.dependsOn.length > 0) {
          children.push(Text({ size: 'xs', tone: 'secondary', children: `依赖：${task.dependsOn.join('、')}` }));
        }
        if (editable) {
          children.push(
            Select({
              key: `model-${task.id}`,
              label: '这个子任务用哪个模型',
              value: model,
              options: modelOptions,
              onSelect: async (value) => {
                const current = ctx.state.get('planView');
                await ctx.state.set('planView', {
                  ...current,
                  drafts: {
                    ...current.drafts,
                    [task.id]: { model: value, effort: recommendedEffort(value) },
                  },
                  saveError: '',
                });
              },
            }),
          );
          children.push(
            Select({
              key: `effort-${task.id}`,
              label: 'effort',
              value: effort,
              options: EFFORT_OPTIONS,
              onSelect: async (value) => {
                const current = ctx.state.get('planView');
                const base = current.drafts[task.id] ?? { model: task.model, effort: task.effort };
                await ctx.state.set('planView', {
                  ...current,
                  drafts: { ...current.drafts, [task.id]: { model: base.model, effort: value } },
                  saveError: '',
                });
              },
            }),
          );
          if (problem) {
            children.push(Tag({ label: '需要调整', tone: 'warning' }));
            children.push(Text({ size: 'sm', tone: 'secondary', children: problem }));
          } else if (model && info && info.verified) {
            children.push(Tag({ label: '已实测', tone: 'success' }));
          } else if (model && !info) {
            children.push(
              Text({
                size: 'xs',
                tone: 'secondary',
                children: '未实测：模型不可用或缺 effort 时子任务会直接失败，不会回退。',
              }),
            );
          }
        } else {
          children.push(
            Text({
              size: 'sm',
              children: `模型：${model ? (info ? info.label : model) : '继承当前会话模型'} · effort：${effort || '不传'}`,
            }),
          );
          if (task.result) {
            children.push(Text({ size: 'sm', tone: 'secondary', maxLines: 4, children: `结果：${task.result}` }));
          }
        }
        return Box({
          key: task.id,
          direction: 'column',
          border: true,
          radius: 'md',
          padding: '4',
          gap: '3',
          children,
        });
      });
      sections.push(...cardList);

      if (editable) {
        const blockers = tasks.filter((task) => {
          const draft = view.drafts[task.id];
          return Boolean(effortProblem(draft ? draft.model : task.model, draft ? draft.effort : task.effort, view.models));
        }).length;
        const hasChanges = Object.keys(view.drafts).length > 0;
        const confirmChildren: RenderTree[] = [
          Text({ size: 'sm', weight: 'medium', children: '确认分配' }),
          hasChanges
            ? Tag({ label: '有未确认的改动', tone: 'warning' })
            : Text({
                size: 'sm',
                tone: 'secondary',
                children: '可以用主 Agent 建议的模型，也可以逐项改；确认后按这里的模型分发。',
              }),
        ];
        if (blockers > 0) {
          confirmChildren.push(Tag({ label: `${blockers} 个子任务需要调整`, tone: 'warning' }));
        }
        confirmChildren.push(
          Button({
            key: 'confirm-plan',
            label: view.saving ? '确认中…' : '确认分配',
            icon: 'check',
            tone: 'primary',
            disabled: view.saving || blockers > 0,
            onPress: confirm,
          }),
        );
        confirmChildren.push(
          Button({ key: 'reload-plan', label: '重新读取', icon: 'refresh', variant: 'plain', onPress: refresh }),
        );
        if (view.saveError) {
          confirmChildren.push(Tag({ label: '确认失败', tone: 'danger' }));
          confirmChildren.push(Text({ size: 'sm', tone: 'secondary', children: view.saveError }));
        }
        sections.push(
          Box({
            direction: 'column',
            border: true,
            radius: 'md',
            padding: '4',
            gap: '3',
            children: confirmChildren,
          }),
        );
      } else {
        const runChildren: RenderTree[] = [
          Text({ size: 'sm', weight: 'medium', children: '执行状态' }),
          Text({
            size: 'sm',
            tone: 'secondary',
            children:
              plan.status === 'confirmed'
                ? '分配已确认。把执行提示发给 Agent 后，这里会显示每个子任务的进度。'
                : plan.status === 'running'
                  ? '主 Agent 正在按确认的分配分发执行。'
                  : plan.status === 'done'
                    ? '所有子任务已完成。'
                    : '有子任务失败，原因见上面的卡片。',
          }),
        ];
        if (plan.status === 'confirmed') {
          runChildren.push(
            Button({ key: 'fill-run', label: '填入执行提示', icon: 'edit', onPress: fillRun }),
          );
        }
        runChildren.push(
          Button({ key: 'reload-plan', label: '重新读取', icon: 'refresh', variant: 'plain', onPress: refresh }),
        );
        sections.push(
          Box({
            direction: 'column',
            border: true,
            radius: 'md',
            padding: '4',
            gap: '3',
            children: runChildren,
          }),
        );
      }
    }

    return Box({
      direction: 'column',
      gap: '4',
      children: [...sections, await next()],
    });
  });

  on('ui.render', { site: 'above-prompt' }, (ctx) => {
    const view = ctx.state.get('planView');
    return Box({
      direction: 'row',
      wrap: true,
      gap: '2',
      align: 'center',
      children: [
        Text({ size: 'sm', weight: 'medium', children: '任务拆解调度' }),
        Text({ size: 'sm', tone: 'secondary', children: bandSummary(view) }),
        Button({
          key: 'open-task-plan',
          label: '打开任务面板',
          icon: 'kanban',
          onPress: () => ctx.ui.open({ id: 'task-plan', title: '任务拆解', focus: true }),
        }),
      ],
    });
  });
};
