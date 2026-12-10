// Cross-platform Capacitor Android APK builder (works on Windows gradlew.bat and macOS/Linux ./gradlew).
import { spawnSync } from "node:child_process";
import path from "node:path";

const task = process.argv[2] === "release" ? "assembleRelease" : "assembleDebug";
const isWin = process.platform === "win32";
const root = path.resolve(import.meta.dirname, "..");

const sync = spawnSync(isWin ? "pnpm.cmd" : "pnpm", ["exec", "cap", "sync", "android"], { cwd: root, stdio: "inherit", shell: isWin });
if (sync.status !== 0) process.exit(sync.status ?? 1);

const androidDir = path.join(root, "android");
const gradle = spawnSync(isWin ? "gradlew.bat" : "./gradlew", [task], { cwd: androidDir, stdio: "inherit", shell: isWin });
process.exit(gradle.status ?? 1);
