/**
 * 把本机 HanaAgent 随包提供的 SDK 取到 `sdk/`，让 `npm install` 能解析这两个 `file:` 依赖。
 *
 * 为什么要这一步：`@hana/app-sdk` 与 `@hana/plugin-sdk` **不在 npm 上**（`npm view` 是 404），
 * 它们由 HanaAgent 发行版以 `.tgz` 的形式放在
 * `<HANA_HOME>/skills/hana-app-creator/assets/sdk/`。而 `package.json` 里的依赖路径
 * 必须与机器无关——写绝对路径会把作者的用户名写进公开仓库，写 `./sdk/…` 又要求那个目录
 * 已经存在。两条都只对一半人成立。
 *
 * 所以分工在这里：二进制不入库（`.gitignore` 排掉 `sdk/`），由每个用户从**自己装好的
 * HanaAgent** 里取——用这个插件的人本来就有 HanaAgent。`preinstall` 会在装依赖之前跑，
 * 失败时给出可照做的提示，而不是一个 `ENOENT: .../sdk/hana-app-sdk.tgz`。
 *
 * 用法：
 *   npm install          # 自动：preinstall 会先跑这个脚本
 *   node fetch-hana-sdk.mjs   # 手动：只补 sdk/，不装任何东西
 *   HANA_HOME=/custom/.hanako npm install   # 指定 HanaAgent 根目录
 *
 * 脚本做两件事：
 *   1. 把两个 `.tgz` 拷到 `sdk/`，让 `package.json` 的 `file:` 依赖能被 `npm install` 解析；
 *   2. 把 `hana-app-sdk.tgz` 里的 `package/dist/*` **平铺**解到 `sdk/`，供 `index.js` 以
 *      `./sdk/app-contract/server-client.js` 直接引用。
 *
 * 第 2 步是发布包不依赖 node_modules 的前提：这样 `node_modules/` 就退化成纯构建缓存，
 * 打包时可以整块剔除（发布体积从 108 MB 降到约 23 MB）。解出的结构与官方脚手架
 * `create_hana_app.py` 的 `copy_app_sdk()` 一致。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 仓库根 = 本文件所在目录（package.json 也在这里）。 */
const ROOT = dirname(fileURLToPath(import.meta.url));
/** 依赖声明里写的就是这个目录。 */
const DEST = join(ROOT, "sdk");

/** 两个必需文件，与 `package.json` 的 `file:` 依赖一一对应。 */
const FILES = ["hana-app-sdk.tgz", "hana-plugin-sdk-0.0.0.tgz"];

/** `index.js` 引用的那一个文件。存在即视为 SDK 已展开。 */
const ENTRY = join("app-contract", "server-client.js");

/**
 * 从 `.tgz` 里取出 `package/dist/` 下的文件，平铺写进 `sdk/`。
 *
 * 自己解 tar 而不调外部 `tar`：这个脚本是 `preinstall`，在别人的机器上跑，
 * 多一个外部命令就多一条失败路径，而失败的表现是"装不上"且报错指向用户看不懂的东西。
 * tar 格式只用到三处定长字段，这里够用；遇到 GNU longname（typeflag `L`）跟着读，
 * 遇到前缀拆分（prefix 字段）也拼回去——SDK 里没有超长路径，但拼错会静默少文件。
 *
 * 只取 `package/dist/` 前缀，其余（`package.json` 等）不落盘：平铺后目录名就是
 * `dist/`，留着 `package.json` 反而会让人以为这里是 npm 包。
 */
/**
 * 归档条目路径是否可安全拼到 `dest/` 下：按 `/`、`\` 切段，拒绝空段、`.`、`..`、
 * 绝对路径段、含冒号的段与 Windows 会抹掉的尾点/尾空格段。只看整段，
 * 所以 `a..b.js` 这类含双点的合法文件名不受影响。路径字段不做 trim，避免
 * 尾空格/尾点被掩盖后写到一个实际不同的名字上。
 */
function isSafeArchivePath(p) {
  if (!p) return false;
  if (p.startsWith("/") || p.startsWith("\\")) return false;
  if (/[.: ]$/.test(p)) return false;
  const segments = p.split(/[\\/]/);
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return false;
    if (seg.includes(":")) return false;
    if (seg.endsWith(".") || seg.endsWith(" ")) return false;
  }
  return true;
}

/** 解析后仍须位于 `dest` 目录之内（防 `..` 与盘符绕过）。 */
function isInsideDest(dest, target) {
  const root = resolve(dest);
  const full = resolve(root, target);
  return full === root || full.startsWith(root + sep);
}

/**
 * 严格解析 tar 的 size 字段：去掉 NUL 与两端空格后必须是非空八进制数字，
 * 且换算结果为非负安全整数。负数、非八进制、溢出、空字段都直接抛错，
 * 避免 size 坏掉时 offset 不前进或数据被悄悄截断。
 */
function parseEntrySize(raw) {
  const text = raw.replace(/\0.*$/, "").trim();
  if (!text || !/^[0-7]+$/.test(text)) {
    throw new Error(`[fetch-hana-sdk] tar size 字段非法：${JSON.stringify(raw)}`);
  }
  const size = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`[fetch-hana-sdk] tar size 超出安全整数范围：${text}`);
  }
  return size;
}

export function unpackSdkDist(tgzPath, dest) {
  const buf = gunzipSync(readFileSync(tgzPath));
  const BLOCK = 512;
  let offset = 0;
  let pendingLongName = null;
  let written = 0;

  // 路径字段只去 NUL，不 trim：尾巴上的空格/点必须原样参与安全校验。
  const rawField = (start, len) =>
    buf.subarray(offset + start, offset + start + len).toString("utf8").replace(/\0.*$/, "");

  while (offset + BLOCK <= buf.length) {
    // 连续两个空块是文件结束标记。
    if (buf.subarray(offset, offset + BLOCK).every((b) => b === 0)) break;

    const size = parseEntrySize(buf.subarray(offset + 124, offset + 136).toString("utf8"));
    const type = String.fromCharCode(buf[offset + 156] || 0x30);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) {
      throw new Error(
        `[fetch-hana-sdk] tar 条目数据被截断：声明 ${size} 字节，仅剩 ${buf.length - dataStart} 字节`,
      );
    }

    if (type === "L") {
      // GNU long name：文件名存在数据块里，作用在下一个条目上。
      pendingLongName = buf.subarray(dataStart, dataEnd).toString("utf8").replace(/\0.*$/, "");
    } else if (type === "0" || type === "\0") {
      const shortName = rawField(0, 100);
      const prefixField = rawField(345, 155);
      // USTAR：prefix 在前、name 在后，中间用 `/` 连接；GNU longname 已是完整路径。
      const name = pendingLongName || (prefixField ? `${prefixField}/${shortName}` : shortName);
      pendingLongName = null;
      const prefix = "package/dist/";
      if (name.startsWith(prefix)) {
        const rel = name.slice(prefix.length);
        // 不信任归档内容：原始路径与剥离前缀后的路径都要过段检查，
        // 写入前再 resolve 确认仍落在 dest 之内，否则会落到 sdk/ 之外。
        if (isSafeArchivePath(name) && isSafeArchivePath(rel) && isInsideDest(dest, rel)) {
          const target = join(dest, rel);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, buf.subarray(dataStart, dataEnd));
          written++;
        }
      }
    } else if (type !== "5") {
      pendingLongName = null;
    }

    // size 记录的是数据块长度，向上取整到 512 的倍数才是下一条记录的位置。
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
  }
  return written;
}

/**
 * 本机 HanaAgent 根目录。
 *
 * `HANA_HOME` 优先，其次是默认的 `~/.hanako`。不猜别的位置：猜错的表现是"装不上"，
 * 而那句报错会指向一个用户根本没听过的路径。
 */
function hanaHome() {
  const fromEnv = (process.env.HANA_HOME || "").trim();
  return fromEnv || join(homedir(), ".hanako");
}

/** 发行版放置 SDK tgz 的目录（由 hana-app-creator 这个内置 skill 携带）。 */
function sdkSource(home) {
  return join(home, "skills", "hana-app-creator", "assets", "sdk");
}

function main() {
  const home = hanaHome();
  const source = sdkSource(home);

  // `.tgz` 齐了 **且** SDK 已展开，就算完成。`index.js` 要的是展开后的那份，
  // npm 要的是 `.tgz`，两者分开判，否则会出现“依赖能装但 App 起不来”的中间态。
  const tgzPresent = FILES.filter((name) => existsSync(join(DEST, name)));
  const entryPresent = existsSync(join(DEST, ENTRY));
  if (tgzPresent.length === FILES.length && entryPresent) {
    console.log(
      `[fetch-hana-sdk] sdk/ 已齐（tgz ${tgzPresent.length}/${FILES.length}，已展开），跳过。`,
    );
    return 0;
  }

  const missing = FILES.filter((name) => !existsSync(join(DEST, name)));
  if (!existsSync(source)) {
    console.error(
      `[fetch-hana-sdk] 找不到 SDK 目录：${source}\n` +
        "  没有装 HanaAgent，或它装在别处。可用 HANA_HOME 指向它，例如：\n" +
        "    HANA_HOME=/path/to/.hanako npm install\n" +
        "  也可以手动把这两个文件拷进去（版本必须与你的 HanaAgent 对应）：\n" +
        FILES.map((n) => `    ${n}`).join("\n") +
        "\n  然后重新运行 npm install。",
    );
    return 1;
  }

  const absentUpstream = missing.filter((name) => !existsSync(join(source, name)));
  if (absentUpstream.length) {
    console.error(
      `[fetch-hana-sdk] ${source} 里缺少：${absentUpstream.join("、")}\n` +
        "  这个目录由内置 skill hana-app-creator 携带，版本可能比你的 HanaAgent 旧；" +
        "更新 HanaAgent 后重试。",
    );
    return 1;
  }

  mkdirSync(DEST, { recursive: true });
  for (const name of missing) {
    const to = join(DEST, name);
    copyFileSync(join(source, name), to);
    console.log(
      `[fetch-hana-sdk] ${name} ← ${join(source, name)}（${(
        statSync(to).size /
        1024
      ).toFixed(1)} KB）`,
    );
  }

  // 平铺展开：让 `index.js` 的 `./sdk/app-contract/server-client.js` 有东西可引。
  const unpacked = unpackSdkDist(join(DEST, FILES[0]), DEST);
  if (!existsSync(join(DEST, ENTRY))) {
    console.error(
      `[fetch-hana-sdk] 解包完成但缺少 sdk/${ENTRY}，index.js 会解析失败。\n` +
        "  装的 SDK 版本可能与本插件不匹配，更新 HanaAgent 后重试。",
    );
    return 1;
  }
  console.log(
    `[fetch-hana-sdk] 已展开 ${unpacked} 个文件到 sdk/（package/dist/ 平铺，index.js 直接引用）。`,
  );

  console.log(
    `[fetch-hana-sdk] 取自 ${home}；这两个文件不进版本库（见 .gitignore），但会进发布包。`,
  );
  return 0;
}

// 只有直接执行才跑 main；被测试 import 时不碰本机 sdk/ 与 HANA_HOME。
const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  process.exitCode = main();

  // 让 `node fetch-hana-sdk.mjs` 单独可执行时也拿到非零退出码。
  if (process.exitCode !== 0) process.exit(process.exitCode);
}
