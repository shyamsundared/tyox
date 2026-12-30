import type { TaskInfo } from "../types";

// the checklist of a request that was split into tasks. each task is built, checked and saved
// on its own, so a finished task shows the version it saved
export function TaskList({ tasks }: { tasks: TaskInfo[] }) {
  const done = tasks.filter((task) => task.status === "done").length;
  const stopped = tasks.some((task) => task.status === "failed");

  return (
    <section aria-label="Plan" className="w-full max-w-[85%] self-start rounded-2xl border border-line bg-offwhite p-4">
      <div className="flex items-center justify-between text-sm">
        <h3 className="font-semibold text-ink">Plan</h3>
        <span className={stopped ? "text-red-600" : "text-muted"}>
          {stopped ? "Stopped" : `${done} of ${tasks.length} done`}
        </span>
      </div>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-line" aria-hidden>
        <div
          className={`h-full rounded-full transition-[width] duration-500 ${stopped ? "bg-red-500" : "bg-green-600"}`}
          style={{ width: `${(done / Math.max(tasks.length, 1)) * 100}%` }}
        />
      </div>

      <ol className="mt-3 flex flex-col gap-2">
        {tasks.map((task) => (
          <li key={task.id} className="flex items-center gap-2.5 text-sm">
            <StatusIcon status={task.status} />
            <span className={
              task.status === "skipped" ? "text-muted line-through"
              : task.status === "pending" ? "text-muted"
              : task.status === "failed" ? "text-red-700"
              : "text-ink"
            }>
              {task.title}
            </span>
            {task.status === "running" && <span className="text-xs text-muted">working on it</span>}
            {task.version && (
              <span className="ml-auto shrink-0 rounded bg-green-50 px-1.5 py-0.5 font-mono text-xs text-green-700" title="Saved version">
                {task.version}
              </span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

function StatusIcon({ status }: { status: TaskInfo["status"] }) {
  const label = { pending: "Not started", running: "In progress", done: "Done", failed: "Failed", skipped: "Skipped" }[status];
  if (status === "running") {
    return <span role="img" aria-label={label} className="size-4 shrink-0 animate-spin rounded-full border-2 border-line border-t-ink" />;
  }
  if (status === "done") {
    return (
      <span role="img" aria-label={label} className="grid size-4 shrink-0 place-items-center rounded-full bg-green-600 text-white">
        <svg viewBox="0 0 12 12" className="size-2.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6.2 5 8.5l4.5-5" /></svg>
      </span>
    );
  }
  if (status === "failed") {
    return <span role="img" aria-label={label} className="grid size-4 shrink-0 place-items-center rounded-full bg-red-600 text-[10px] font-bold text-white">!</span>;
  }
  if (status === "skipped") {
    return <span role="img" aria-label={label} className="size-4 shrink-0 rounded-full border-2 border-dashed border-line" />;
  }
  return <span role="img" aria-label={label} className="size-4 shrink-0 rounded-full border-2 border-line" />;
}
