// 指纹任务的落盘快照。
//
// 为什么需要它：桥接服务是一个常驻的独立进程，但它可能被宿主重启带走、被
// 系统回收或被别的手工操作杀掉。任务状态如果只留在内存里，进程一死进度
// 就没了——IR 侧读不到进度，只能把这次测试判成「中断，不会自动重试」。
// 快照让服务重启后能按同一个 token 重建任务；因为重建时 step.id 不变，
// DIC 在断线期间补发回来的旧结果仍然能被接受，测试可以接着往下走。
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const FP_JOB_SNAPSHOT = ".ir-fp-job.json";

// 落盘必须是原子的：先写临时文件再改名。写到一半断电只会留下临时文件，
// 正式文件仍然是上一次完整的状态，不会读出一个半截的任务。
export function createFpJobStore(file) {
  return {
    save(value) {
      try {
        if (value === null || value === undefined) {
          // 任务已经有终态了：删掉快照，下次启动不必复活一个结束的测试。
          try { unlinkSync(file); } catch {}
          return;
        }
        mkdirSync(dirname(file), { recursive: true });
        const tmp = file + "." + process.pid + ".tmp";
        writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
        renameSync(tmp, file);
      } catch {
        // 落盘失败不能影响正在跑的测试：快照只是恢复用的加速手段。
      }
    },
    load() {
      try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
    },
  };
}
