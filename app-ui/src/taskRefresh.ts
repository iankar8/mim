import { createRefresher } from './refresh.ts';
import type { Task } from './types';

export function createTaskRefresher(options: {
  load: (signal: AbortSignal, onRateLimit: () => void) => Promise<Task[] | undefined>;
  apply: (tasks: Task[]) => void;
}) {
  let issued = 0;
  const runs = new Map<string, { through: number; defer: Task['defer'] }>();
  const lists = createRefresher<{ read: number; tasks: Task[] }>({
    preserveSlowReads: true,
    async load(signal, onRateLimit) {
      const read = ++issued;
      const tasks = await options.load(signal, onRateLimit);
      return tasks && { read, tasks };
    },
    apply({ read, tasks }) {
      // Only an accepted list started after Run now settled can report a
      // new deferral. Earlier lists still carry useful updates to other fields.
      for (const [id, run] of runs) if (read > run.through) runs.delete(id);
      options.apply(runs.size ? tasks.map(task => {
        const run = runs.get(task.id);
        return run && run.defer !== task.defer ? { ...task, defer: run.defer } : task;
      }) : tasks);
    },
  });

  return {
    ...lists,
    beginRun(id: string) {
      const existing = runs.get(id);
      if (existing && !existing.defer) return;
      const run = { through: Infinity, defer: undefined as Task['defer'] };
      runs.set(id, run);
      return (sent: boolean) => {
        run.through = issued;
        run.defer = sent ? undefined : 'idle';
      };
    },
    close() {
      runs.clear();
      lists.close();
    },
  };
}
