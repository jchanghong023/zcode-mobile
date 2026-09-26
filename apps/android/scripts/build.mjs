#!/usr/bin/env node
// apps/android 构建管线：web 生产构建 → cap sync →（可选）gradle assembleDebug。
// 规格见 docs/requirements/ANDROID.md（仓库根目录）；产物由 packages/web 构建后同步进 Android 工程。
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const webDistDir = resolve(repoRoot, "packages", "web", "dist");
const androidProjectDir = resolve(here, "..", "android");
const assetsPublicDir = resolve(androidProjectDir, "app", "src", "main", "assets", "public");
const apkArgs = process.argv.includes("--apk");
const syncOnly = process.argv.includes("--sync-only");
// --skip-web-build：跳过 vite 构建，直接使用现有 packages/web/dist（需已存在）。
const skipWebBuild = process.argv.includes("--skip-web-build");
// --release：assembleRelease 代替 assembleDebug（签名复用 debug keystore，见 app/build.gradle）。
const releaseArgs = process.argv.includes("--release");

// 暂存目录统一放 node_modules/.cache（天然不入库）。webDir 传相对路径（相对 apps/android
// 解析），避免把机器绝对路径写进同步到 assets 的 capacitor.config.json。
const cacheDir = resolve(repoRoot, "node_modules", ".cache");
const stagedWebDir = join(cacheDir, "zcode-android-web-dist");
const stagedWebDirForConfig = "../../node_modules/.cache/zcode-android-web-dist";
const webBuildStampFile = join(cacheDir, "zcode-web-build-stamp.json");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    ...options,
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function assertWebDist() {
  if (!existsSync(resolve(webDistDir, "index.html"))) {
    console.error("[apps/android] missing packages/web/dist/index.html — run the web build first");
    process.exit(1);
  }
}

/**
 * 剥离同步进 APK 资产里的 sourcemap（*.map）：生产构建 sourcemap:"hidden" 仍会产出
 * .map 文件（实测 80MB+/2200+ 个），浏览器不会加载它们（产物无 sourceMappingURL 注释），
 * 打进 APK 纯属体积浪费。主流程已通过暂存目录让 .map 不进入 cap sync 拷贝，
 * 这里只是防御性兜底（如手工按默认 webDir 跑过 cap sync），不碰 packages/web/dist 原件。
 */
function stripSourceMaps(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      stripSourceMaps(path);
    } else if (entry.name.endsWith(".map")) {
      rmSync(path);
    }
  }
}

// gradlew 启动器自身需要 JVM：优先 JAVA_HOME，其次读取用户级
// ~/.gradle/gradle.properties 的 org.gradle.java.home（机器侧配置，不入库）。
function resolveJavaHome() {
  if (process.env.JAVA_HOME) {
    return process.env.JAVA_HOME;
  }
  try {
    const gradleProperties = readFileSync(
      resolve(homedir(), ".gradle", "gradle.properties"),
      "utf8",
    );
    const matched = gradleProperties.match(/^org\.gradle\.java\.home\s*=\s*(.+)$/m);
    if (matched) {
      return matched[1].trim();
    }
  } catch {
    // 无用户级 gradle.properties 时按未配置处理。
  }
  return undefined;
}

function walkFiles(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(path, out);
    } else {
      out.push(path);
    }
  }
}

/**
 * web 构建输入指纹：各包 src 源码 + 构建相关配置（package.json / vite / tsconfig /
 * pnpm-workspace / web 的 index.html 与 .env*）的（相对路径 + mtime + 大小）哈希。
 * 刻意偏宽：漏掉任何输入会造成"改了代码但 dist 未重建"的脏包，宁可多构建一次。
 */
function webInputsFingerprint() {
  const files = [];
  const packagesDir = resolve(repoRoot, "packages");
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = join(packagesDir, entry.name);
    const srcDir = join(pkgDir, "src");
    if (existsSync(srcDir)) {
      walkFiles(srcDir, files);
    }
    for (const name of readdirSync(pkgDir)) {
      const isWebRootInput =
        entry.name === "web" && (name === "index.html" || name.startsWith(".env"));
      if (
        name === "package.json" ||
        name.startsWith("vite.config.") ||
        name.startsWith("tsconfig") ||
        isWebRootInput
      ) {
        files.push(join(pkgDir, name));
      }
    }
  }
  for (const name of readdirSync(repoRoot)) {
    if (name === "package.json" || name === "pnpm-workspace.yaml" || name.startsWith("tsconfig")) {
      files.push(join(repoRoot, name));
    }
  }
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    const stat = statSync(file);
    hash.update(relative(repoRoot, file));
    hash.update(`\0${stat.mtimeMs}\0${stat.size}\n`);
  }
  return hash.digest("hex");
}

function canReuseWebDist(fingerprint) {
  try {
    const stamp = JSON.parse(readFileSync(webBuildStampFile, "utf8"));
    return stamp.fingerprint === fingerprint && existsSync(resolve(webDistDir, "index.html"));
  } catch {
    return false;
  }
}

function writeWebBuildStamp(fingerprint) {
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(webBuildStampFile, JSON.stringify({ fingerprint }, null, 2));
  } catch {
    // stamp 写失败只影响下次短路判断（下次会多构建一次），不影响本次构建正确性。
  }
}

// ---------- web 构建（--skip-web-build 或输入指纹一致时短路） ----------
// 指纹必须在构建前计算（构建可能更新 dist 之外的中间产物）。
const webInputFingerprint = webInputsFingerprint();
if (skipWebBuild) {
  console.log("[apps/android] --skip-web-build：跳过 web 构建，使用现有 packages/web/dist");
  if (!existsSync(resolve(webDistDir, "index.html"))) {
    console.error(
      "[apps/android] --skip-web-build 需要 packages/web/dist/index.html 已存在 — 请先构建 web",
    );
    process.exit(1);
  }
} else if (canReuseWebDist(webInputFingerprint)) {
  console.log(
    "[apps/android] web 输入未变化，复用 packages/web/dist（强制重建可删除 node_modules/.cache/zcode-web-build-stamp.json）",
  );
} else {
  // 显式 production：防止未跟踪的 .env.local 里 ZCODE_ENV=test 把测试端点注入进浏览器包。
  run("pnpm", ["--filter", "@zcode/web", "build"], {
    cwd: repoRoot,
    env: { ...process.env, ZCODE_ENV: "production" },
  });
  writeWebBuildStamp(webInputFingerprint);
}
assertWebDist();

// ---------- cap sync（sourcemap 剥离前移到拷贝之前） ----------
// 先生成"不含 *.map 的产物视图"（node_modules/.cache 暂存），再让 capacitor.config.ts
// 通过 ZCODE_ANDROID_WEB_DIR 指向它：cap sync 的 webDir 拷贝因此从不搬运 80MB+ 的
// sourcemap（旧流程是先整包拷进 assets/public 再逐个删除）。packages/web/dist 原件
// 保持完整，满足 ANDROID.md"原件保留供符号排错"的要求。
rmSync(stagedWebDir, { recursive: true, force: true });
cpSync(webDistDir, stagedWebDir, {
  recursive: true,
  filter: (source) => !source.endsWith(".map"),
});
run("pnpm", ["exec", "cap", "sync", "android"], {
  cwd: resolve(here, ".."),
  env: { ...process.env, ZCODE_ANDROID_WEB_DIR: stagedWebDirForConfig },
});
stripSourceMaps(assetsPublicDir);

if (syncOnly) {
  process.exit(0);
}

if (apkArgs) {
  const javaHome = resolveJavaHome();
  if (!javaHome) {
    console.error(
      "[apps/android] 未找到 JDK：请设置 JAVA_HOME 或在 ~/.gradle/gradle.properties 配置 org.gradle.java.home（JDK 21）",
    );
    process.exit(1);
  }
  const gradlew = process.platform === "win32" ? "gradlew.bat" : "./gradlew";
  run(gradlew, [releaseArgs ? "assembleRelease" : "assembleDebug"], {
    cwd: androidProjectDir,
    env: { ...process.env, JAVA_HOME: javaHome },
  });
  const apkVariant = releaseArgs ? "release/app-release.apk" : "debug/app-debug.apk";
  console.log(`[apps/android] APK: android/app/build/outputs/apk/${apkVariant}`);
}
