/**
 * 把一次 `POST /api/transfer/batch`（或 `/api/transfer`）的结果折算成任务的新状态。
 *
 * 为什么要在服务端算这份账：转存的循环由**渲染层**驱动（`src/App.tsx` 的
 * `runTransferPlan` await `transferFileToTargets` 后回写任务与 plan）。桌面端没问题，
 * 但 Web/Docker 形态下渲染层是一个随时会被刷新的浏览器页：
 *
 * 2026-09-15 实测 —— 用户 20:57:04 发起转存（86.7MB，百度非会员限速把下载拖到 18 分钟），
 * 20:59:04 刷新了一次页面，在飞的 fetch 被浏览器丢弃。服务端照旧把活干完了
 * （21:15:26 三个目标全部 upload_done，文件确实落进阿里云与夸克），可任务永远停在
 * "运行中 0%"，最后被容器重启的 `boot()` 改写成 interrupted —— 用户看到的是
 * "转存结束了，一个都没成功"，其实早传完了。
 *
 * 抽成纯函数是为了能被单测直接钉住：没有 store、没有网络，只有"旧任务 + 本次结果 → 新任务"。
 */

import type { Task, TaskStatus } from "../electron/types.js";

export interface TransferOutcomeInput {
  /** 源账号键（plan 项 id 的前半段）。 */
  sourceAccountKey: string;
  /** 本次转存的源文件（至少要能对上 plan 里的那一项）。 */
  sourceFile?: { id?: string; name?: string; size?: number };
  /** 本次请求覆盖到的目标账号键。空集合表示"调用方没给"，此时按"该项所有未成功目标"处理。 */
  coveredAccountKeys?: string[];
  /** 本次请求覆盖到的目标，按账号键映射到失败原因；没在表里的即视为成功。 */
  failureByAccount: Map<string, string>;
  /** 整批失败时的统一原因（例如下载阶段就挂了）。给了它就不要再看 `failureByAccount`。 */
  allMessage?: string;
}

/**
 * 返回更新后的任务（不改原对象）。`task.plan` 为空或对不上目标文件时原样返回。
 */
export function applyTransferOutcome(task: Task, input: TransferOutcomeInput): Task {
  if (!task.plan?.length) return task;

  const source = input.sourceFile || {};
  const covered = new Set((input.coveredAccountKeys || []).map(String).filter(Boolean));
  // ⚠️ 只改写**这次请求真正覆盖到的目标**。续传时渲染层只把还没成功的目标传进来，
  // 若对所有未成功的目标都写结论，会把这次根本没轮到的目标误标成成功。
  const matchPlanFile = (fileId: string, fileSourceAccountId: string, fileName: string, fileSize?: number): boolean =>
    fileId === `${input.sourceAccountKey}|${source.id || ""}`
    || (fileSourceAccountId === input.sourceAccountKey && source.name !== undefined
      && fileName === source.name && (source.size === undefined || fileSize === source.size));

  const plan = task.plan.map((file) => {
    if (!matchPlanFile(file.id, file.sourceAccountId, file.name, file.size)) return file;
    return {
      ...file,
      targets: file.targets.map((target) => {
        // 已经确认成功的目标不再改写 —— 续传时调用方只会送来还没成功的那些。
        if (target.status === "succeeded") return target;
        if (covered.size && !covered.has(target.accountId)) return target;
        const message = input.allMessage ?? input.failureByAccount.get(target.accountId);
        return message
          ? { ...target, status: "failed" as const, message }
          : { ...target, status: "succeeded" as const, message: undefined };
      }),
    };
  });

  const total = plan.length + (task.planFailures || 0);
  const doneFiles = plan.filter((file) => file.targets.length > 0 && file.targets.every((target) => target.status === "succeeded")).length;
  const failedTargets = plan.reduce((sum, file) => sum + file.targets.filter((target) => target.status === "failed").length, 0);
  const succeededTargets = plan.reduce((sum, file) => sum + file.targets.filter((target) => target.status === "succeeded").length, 0);
  const pendingTargets = plan.reduce((sum, file) => sum + file.targets.filter((target) => target.status === "pending").length, 0);
  // 判定必须和渲染层那条一模一样（`src/App.tsx` 收尾处）：
  //   succeeded = 一个都没失败；partial_failed = 有失败但至少成功过一项；否则 failed。
  // 之前这里按"整个文件的目标全成功"算 doneFiles，结果 3 个目标里成功 2 个也会被判成
  // failed（被单测当场抓住）。
  const failedTotal = failedTargets + (task.planFailures || 0);
  // 还有没轮到的目标 → 保持 running，让「继续」能接着做完；否则给出终态。
  const status: TaskStatus = pendingTargets
    ? "running"
    : !failedTotal
      ? "succeeded"
      : succeededTargets ? "partial_failed" : "failed";

  return {
    ...task,
    status,
    // 终态一律 100（与渲染层一致：循环已经跑完了，进度条不该停在半路）；
    // 还没跑完时按"整份完成的文件数"给百分比。
    progress: pendingTargets ? (total ? Math.round((doneFiles / total) * 100) : 0) : 100,
    errorCount: failedTotal,
    plan,
    updatedAt: new Date().toISOString(),
  };
}
