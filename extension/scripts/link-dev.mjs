/**
 * 开发用：把 pi 自带的 @earendil-works/pi-tui 链接到本目录的 node_modules，
 * 这样 node --test 能正确解析 render.ts / footer.ts 的运行时 import。
 *
 * 只影响本机开发，不参与发布；node_modules 已在 .gitignore 里。
 */

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extensionDir = resolve(here, "..");

/** 找到 @earendil-works/pi-tui 的实际目录：先看本地，再看全局 node_modules */
function findPiTui() {
  const candidates = [join(extensionDir, "node_modules/@earendil-works/pi-tui")];
  try {
    const root = execSync("npm root -g", { encoding: "utf8" }).trim();
    candidates.push(join(root, "@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui"));
  } catch {
    // 没有 npm 时忽略
  }
  for (const path of candidates) {
    if (existsSync(join(path, "package.json"))) return path;
  }
  return null;
}

const target = findPiTui();
if (!target) {
  console.error("找不到 @earendil-works/pi-tui；请先安装 pi（npm i -g @earendil-works/pi-coding-agent）");
  process.exit(1);
}

const linkDir = join(extensionDir, "node_modules/@earendil-works");
mkdirSync(linkDir, { recursive: true });
const link = join(linkDir, "pi-tui");
if (existsSync(link)) rmSync(link, { recursive: true, force: true });
symlinkSync(target, link, "dir");
console.log(`已链接 ${link} -> ${target}`);
