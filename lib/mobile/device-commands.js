'use strict';

/**
 * 设备级命令目录副本：手机首页还没有会话号时，也要能看到「+」里的指令。
 *
 * 宿主的 `commands.list` 只按会话取（返回「全局命令 + 该会话注册的命令」合并结果），
 * 一台电脑上一条会话都没有时没有入手点。手机在首页亲手输「/」偏偏就是在「还没建会话」
 * 的时候，所以插件的 `/commands` 在没带会话号时回这份**最近一次问到的**目录：
 *
 *  - 每次替某条会话问到非空目录就顺手存一份 —— 对话页开一次菜单就会更新它；
 *  - 电脑上命令注册表真变了（`commands/change`）就作废，见 `catalog-signal.js`；
 *  - 超过一天没更新过也不再当真（变更信号没到、或宿主不认那条事件时不至于一直用旧的）。
 *
 * 空目录不存：宿主把「取失败」和「这台电脑真没有命令」都回成空表，存下来等于一次抖动
 * 让菜单空一整天（与 App 侧 `command-catalog-cache` 同一条口径）。
 * 2026-12-30：另记「宿主是否提供过命令注册表」；见过 DSH 命令后，首页空副本也不再拿 Codex 目录兜底。
 */

const TTL_MS = 24 * 60 * 60 * 1000;

/** @type {{ items: object[], savedAt: number } | null} */
let copy = null;
/** 宿主命令注册表是否真的可用过（区分 DSH 宿主与只有 core/Codex 后端）。 */
let hostRegistry = false;

/** 存一份刚问到的目录；空表 / 非数组不存（见文件头）。 */
function remember(items) {
  if (!Array.isArray(items) || items.length === 0) return false;
  copy = { items, savedAt: Date.now() };
  return true;
}

/** 读这份副本；没存过、或已经不新鲜时回 null。 */
function read(now = Date.now()) {
  if (!copy) return null;
  const age = now - copy.savedAt;
  if (!(age >= 0 && age < TTL_MS)) {
    copy = null;
    return null;
  }
  return copy.items;
}

/** 作废（命令注册表变了）。 */
function forget() {
  copy = null;
}

/** 记一次宿主命令注册表查询成功；只用于判后端类型，目录变更不作废这个事实。 */
function noteHostRegistry() {
  hostRegistry = true;
}

/** 是否确认过宿主有命令注册表。 */
function hasHostRegistry() {
  return hostRegistry;
}

/** 不带会话号时的响应体：有副本给副本，没有就空表（App 据此只画「添加」组，不报错）。 */
function payload() {
  return { ok: true, items: read() || [], device: true };
}

/** 诊断用：现在存着几条、什么时候存的。 */
function snapshot() {
  return copy ? { count: copy.items.length, savedAt: copy.savedAt } : null;
}

module.exports = { remember, read, forget, noteHostRegistry, hasHostRegistry, payload, snapshot, TTL_MS };
